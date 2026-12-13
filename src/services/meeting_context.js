const pool = require('../db/pool');

const STATUS_LABELS = {
  vi: { todo: 'Cần làm', doing: 'Đang làm', review: 'Review/Kiểm thử', done: 'Đã hoàn thành' },
  en: { todo: 'To Do', doing: 'In Progress', review: 'Review', done: 'Done' },
};

const PRIORITY_LABELS = {
  vi: { low: 'Thấp', medium: 'Trung bình', high: 'Cao', urgent: 'Khẩn cấp' },
  en: { low: 'Low', medium: 'Medium', high: 'High', urgent: 'Urgent' },
};

function clip(value, max) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function cleanDescription(value, max = 140) {
  const stripped = String(value || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^\s*-\s*\[[ xX]\]\s*/gm, '• ')
    .replace(/\s+/g, ' ')
    .trim();
  return clip(stripped, max);
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function isTaskOverdue(task, todayIso) {
  if (!task || task.status === 'done') return false;
  const due = formatDate(task.deadline);
  return Boolean(due && due < todayIso);
}

async function fetchBoardSnapshot(boardId) {
  const [boardRes, tasksRes, membersRes] = await Promise.all([
    pool.query(
      `SELECT b.id, b.name, b.description, w.name AS workspace_name
       FROM boards b
       LEFT JOIN workspaces w ON w.id = b.workspace_id
       WHERE b.id = $1
       LIMIT 1`,
      [boardId],
    ),
    pool.query(
      `SELECT t.id, t.title, t.description, t.status, t.priority, t.deadline,
              t.parent_id, t.labels, t.estimated_hours,
              u_creator.name AS creator_name,
              (SELECT JSON_AGG(JSON_BUILD_OBJECT(
                'id', u.id,
                'name', COALESCE(NULLIF(TRIM(u.name), ''), u.email),
                'email', u.email
              ))
               FROM users u
               WHERE u.id = ANY(t.assignees)) AS assignee_list
       FROM tasks t
       LEFT JOIN users u_creator ON u_creator.id = t.created_by
       WHERE t.board_id = $1
       ORDER BY t.updated_at DESC NULLS LAST, t.created_at DESC
       LIMIT 50`,
      [boardId],
    ),
    pool.query(
      `SELECT u.id, COALESCE(NULLIF(TRIM(u.name), ''), u.email) AS display_name,
              u.email, bm.permission, bm.is_board_owner
       FROM board_members bm
       JOIN users u ON u.id = bm.user_id
       WHERE bm.board_id = $1
       ORDER BY bm.is_board_owner DESC, bm.added_at ASC
       LIMIT 25`,
      [boardId],
    ),
  ]);

  return {
    board: boardRes.rows[0] || null,
    tasks: tasksRes.rows || [],
    members: membersRes.rows || [],
  };
}

function detectTargetMember({ query, members, currentUser }) {
  const normQuery = normalizeText(query);
  if (!normQuery) return null;

  if (currentUser && /\b(toi|minh|cua toi|cua minh|my tasks|assigned to me)\b/.test(normQuery)) {
    const self = members.find(m => m.id === currentUser.id);
    if (self) return self;
    if (currentUser.name || currentUser.email) {
      return {
        id: currentUser.id,
        display_name: currentUser.name || currentUser.email,
        email: currentUser.email || '',
      };
    }
  }

  for (const m of members) {
    const full = normalizeText(m.display_name);
    const emailPrefix = normalizeText((m.email || '').split('@')[0]);
    const tokens = full.split(/\s+/).filter(t => t.length >= 2);
    if (full && normQuery.includes(full)) return m;
    if (emailPrefix && emailPrefix.length >= 3 && normQuery.includes(emailPrefix)) return m;
    for (const tok of tokens) {
      const re = new RegExp(`(^|[^a-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`);
      if (re.test(normQuery)) return m;
    }
  }
  return null;
}

function detectTaskFilters(query) {
  const q = normalizeText(query);
  const excludeDone =
    /(hoan thanh roi thi thoi|bo hoan thanh|khong tinh hoan thanh|chua xong|chua hoan thanh|exclude done|not done|open tasks)/.test(q);
  const wantTodo = /\b(can lam|todo|to do)\b/.test(q);
  const wantDoing = /\b(dang lam|in progress|doing)\b/.test(q);
  const wantReview = /\b(review|kiem thu)\b/.test(q);
  const wantDone = !excludeDone && /\b(da hoan thanh|hoan thanh|done|completed)\b/.test(q);
  const wantOverdue = /\b(bi tre|tre han|qua han|cham tien do|overdue|late)\b/.test(q);

  const hasExplicitFilter = excludeDone || wantTodo || wantDoing || wantReview || wantDone || wantOverdue;
  return { excludeDone, wantTodo, wantDoing, wantReview, wantDone, wantOverdue, hasExplicitFilter };
}

function filterTasksByIntent(tasks, filters, todayIso) {
  if (!filters.hasExplicitFilter) return tasks;

  return tasks.filter(task => {
    if (filters.excludeDone && task.status === 'done') return false;

    const statusMatchers = [];
    if (filters.wantTodo) statusMatchers.push(task.status === 'todo');
    if (filters.wantDoing) statusMatchers.push(task.status === 'doing');
    if (filters.wantReview) statusMatchers.push(task.status === 'review');
    if (filters.wantDone) statusMatchers.push(task.status === 'done');
    if (filters.wantOverdue) statusMatchers.push(isTaskOverdue(task, todayIso));

    if (statusMatchers.length === 0) {
      // Only excludeDone was set
      return task.status !== 'done';
    }
    return statusMatchers.some(Boolean);
  });
}

function taskMatchesMember(task, member) {
  if (!member) return false;
  const assignees = Array.isArray(task.assignee_list) ? task.assignee_list : [];
  const targetNorm = normalizeText(member.display_name);
  return assignees.some(a => {
    if (!a) return false;
    if (member.id && a.id === member.id) return true;
    return targetNorm && normalizeText(a.name) === targetNorm;
  });
}

function formatTaskLine(task, { isVi, statusMap, priorityMap, todayIso }) {
  const st = statusMap[task.status] || task.status || 'todo';
  const pr = priorityMap[task.priority] || task.priority || 'medium';
  const assignees = Array.isArray(task.assignee_list)
    ? task.assignee_list.map(a => a?.name).filter(Boolean).slice(0, 4).join(', ')
    : '';
  const due = formatDate(task.deadline);
  const overdue = isTaskOverdue(task, todayIso);
  const desc = cleanDescription(task.description, 120);
  const parts = [
    `${isVi ? 'Tên' : 'Title'}: ${clip(task.title, 90)}`,
    `${isVi ? 'Trạng thái' : 'Status'}: ${st}`,
    `${isVi ? 'Ưu tiên' : 'Priority'}: ${pr}`,
    `${isVi ? 'Phụ trách' : 'Owner'}: ${assignees ? clip(assignees, 60) : (isVi ? 'Chưa phân công' : 'Unassigned')}`,
  ];
  if (due) {
    parts.push(`${isVi ? 'Hạn' : 'Due'}: ${due}${overdue ? (isVi ? ' (QUÁ HẠN)' : ' (OVERDUE)') : ''}`);
  }
  if (desc) {
    parts.push(`${isVi ? 'Chi tiết' : 'Notes'}: ${desc}`);
  }
  return `  - ${parts.join(' | ')}`;
}

function buildEvidence({ snapshot, filteredTasks, clientContext, todayIso, language = 'vi' }) {
  const isVi = language !== 'en';
  const statusMap = STATUS_LABELS[isVi ? 'vi' : 'en'];
  const evidence = [];
  const board = snapshot?.board;
  const allRootTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks.filter(t => !t.parent_id) : [];

  if (board) {
    evidence.push({
      type: 'board',
      label: isVi ? `Bảng: ${clip(board.name, 70)}` : `Board: ${clip(board.name, 70)}`,
      detail: isVi
        ? `${allRootTasks.length} task · ${(snapshot?.members || []).length} thành viên`
        : `${allRootTasks.length} tasks · ${(snapshot?.members || []).length} members`,
    });
  }

  for (const t of filteredTasks.slice(0, 5)) {
    const st = statusMap[t.status] || t.status || 'todo';
    const assignees = Array.isArray(t.assignee_list)
      ? t.assignee_list.map(a => a?.name).filter(Boolean).join(', ')
      : '';
    const due = formatDate(t.deadline);
    const overdue = isTaskOverdue(t, todayIso);
    evidence.push({
      type: 'task',
      label: clip(t.title, 65),
      detail: [
        st,
        assignees || null,
        due ? `${isVi ? 'Hạn' : 'Due'} ${due}${overdue ? (isVi ? ' · Trễ hạn' : ' · Overdue') : ''}` : null,
      ].filter(Boolean).join(' · '),
    });
  }

  const notes = Array.isArray(clientContext?.discussion_notes)
    ? clientContext.discussion_notes.slice(-2)
    : [];
  for (const n of notes) {
    const txt = clip(n?.text || '', 70);
    if (!txt) continue;
    evidence.push({
      type: 'note',
      label: n?.authorName ? `${clip(n.authorName, 30)}: ${txt}` : txt,
      detail: isVi ? 'Ghi chú thảo luận' : 'Discussion note',
    });
  }

  return evidence.slice(0, 6);
}

function formatBoardContext({ snapshot, clientContext = {}, query = '', currentUser = null, language = 'vi' }) {
  const isVi = language !== 'en';
  const statusMap = STATUS_LABELS[isVi ? 'vi' : 'en'];
  const priorityMap = PRIORITY_LABELS[isVi ? 'vi' : 'en'];
  const todayIso = new Date().toISOString().slice(0, 10);
  const lines = [];

  const board = snapshot?.board;
  const allTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const rootTasks = allTasks.filter(t => !t.parent_id);
  const members = Array.isArray(snapshot?.members) ? snapshot.members : [];
  const targetMember = detectTargetMember({ query, members, currentUser });
  const filters = detectTaskFilters(query);

  let scopedTasks = targetMember
    ? rootTasks.filter(t => taskMatchesMember(t, targetMember))
    : rootTasks;
  scopedTasks = filterTasksByIntent(scopedTasks, filters, todayIso);

  lines.push(isVi ? '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]' : '[CURRENT PEERTASK BOARD CONTEXT]');
  lines.push(`- ${isVi ? 'Ngày hôm nay' : 'Today'}: ${todayIso}`);

  if (board) {
    if (board.workspace_name) {
      lines.push(`- Workspace: ${clip(board.workspace_name, 80)}`);
    }
    lines.push(`- ${isVi ? 'Tên bảng' : 'Board'}: "${clip(board.name, 100)}"`);
    if (board.description && String(board.description).trim()) {
      lines.push(`- ${isVi ? 'Mô tả bảng' : 'Description'}: ${cleanDescription(board.description, 180)}`);
    }
  }

  if (members.length > 0) {
    const memberSummary = members
      .slice(0, 12)
      .map(m => `${clip(m.display_name, 40)}${m.is_board_owner ? (isVi ? ' (Chủ bảng)' : ' (Owner)') : ''}`)
      .join(', ');
    lines.push(`- ${isVi ? 'Thành viên bảng' : 'Board members'} (${members.length}): ${memberSummary}`);
  }

  const counts = { todo: 0, doing: 0, review: 0, done: 0 };
  let overdueCount = 0;
  for (const t of rootTasks) {
    const key = counts[t.status] !== undefined ? t.status : 'todo';
    counts[key] += 1;
    if (isTaskOverdue(t, todayIso)) overdueCount += 1;
  }

  if (rootTasks.length === 0) {
    lines.push(
      isVi
        ? '- Công việc (Kanban): Hiện có 0 task trên cả 4 cột (Cần làm: 0, Đang làm: 0, Review: 0, Đã hoàn thành: 0).'
        : '- Tasks (Kanban): 0 tasks across all 4 columns (To Do: 0, In Progress: 0, Review: 0, Done: 0).',
    );
  } else {
    lines.push(
      isVi
        ? `- Tổng quan Kanban (${rootTasks.length} task, ${overdueCount} quá hạn): Cần làm: ${counts.todo} | Đang làm: ${counts.doing} | Review: ${counts.review} | Đã hoàn thành: ${counts.done}`
        : `- Kanban summary (${rootTasks.length} tasks, ${overdueCount} overdue): To Do: ${counts.todo} | In Progress: ${counts.doing} | Review: ${counts.review} | Done: ${counts.done}`,
    );

    const filterLabel = [
      targetMember ? `${isVi ? 'Thành viên' : 'Member'}: ${targetMember.display_name}` : '',
      filters.excludeDone ? (isVi ? 'Đã loại bỏ task hoàn thành' : 'Completed tasks excluded') : '',
      filters.wantOverdue ? (isVi ? 'Bao gồm task quá hạn' : 'Includes overdue tasks') : '',
      filters.wantTodo ? (isVi ? 'Cần làm' : 'To Do') : '',
      filters.wantDoing ? (isVi ? 'Đang làm' : 'In Progress') : '',
      filters.wantReview ? 'Review' : '',
    ].filter(Boolean).join(', ');

    lines.push(
      isVi
        ? `- Danh sách task phù hợp câu hỏi (${scopedTasks.length} task${filterLabel ? ` — ${filterLabel}` : ''}):`
        : `- Matching tasks (${scopedTasks.length} tasks${filterLabel ? ` — ${filterLabel}` : ''}):`,
    );

    if (scopedTasks.length === 0) {
      lines.push(
        isVi
          ? '  - Không có task nào khớp điều kiện đang hỏi.'
          : '  - No tasks match the requested criteria.',
      );
    } else {
      for (const t of scopedTasks.slice(0, 15)) {
        lines.push(formatTaskLine(t, { isVi, statusMap, priorityMap, todayIso }));
      }
      if (scopedTasks.length > 15) {
        lines.push(isVi ? `  - ...và ${scopedTasks.length - 15} task khác.` : `  - ...and ${scopedTasks.length - 15} more tasks.`);
      }
    }
  }

  const notes = Array.isArray(clientContext?.discussion_notes)
    ? clientContext.discussion_notes.slice(-6)
    : [];
  const formattedNotes = notes
    .map(n => {
      const author = clip(n?.authorName || n?.author || '', 30);
      const text = clip(n?.text || '', 120);
      if (!text) return '';
      return author ? `  - ${author}: ${text}` : `  - ${text}`;
    })
    .filter(Boolean);
  if (formattedNotes.length > 0) {
    lines.push(isVi ? '- Ghi chú thảo luận trên bảng:' : '- Board discussion notes:');
    lines.push(...formattedNotes);
  }

  return {
    text: lines.join('\n'),
    targetMember,
    filters,
    evidence: buildEvidence({ snapshot, filteredTasks: scopedTasks, clientContext, todayIso, language }),
  };
}

async function loadBoardContext({ boardId, clientContext, query = '', currentUser = null, language = 'vi' }) {
  try {
    const snapshot = await fetchBoardSnapshot(boardId);
    return formatBoardContext({ snapshot, clientContext, query, currentUser, language });
  } catch {
    return formatBoardContext({ snapshot: null, clientContext, query, currentUser, language });
  }
}

async function loadBoardContextText(params) {
  const ctx = await loadBoardContext(params);
  return ctx.text;
}

module.exports = {
  fetchBoardSnapshot,
  formatBoardContext,
  loadBoardContext,
  loadBoardContextText,
  detectTargetMember,
  detectTaskFilters,
  cleanDescription,
};
