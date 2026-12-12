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

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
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
              (SELECT JSON_AGG(COALESCE(NULLIF(TRIM(u.name), ''), u.email))
               FROM users u
               WHERE u.id = ANY(t.assignees)) AS assignee_names
       FROM tasks t
       WHERE t.board_id = $1 AND t.parent_id IS NULL
       ORDER BY t.updated_at DESC NULLS LAST, t.created_at DESC
       LIMIT 35`,
      [boardId],
    ),
    pool.query(
      `SELECT COALESCE(NULLIF(TRIM(u.name), ''), u.email) AS display_name,
              bm.permission, bm.is_board_owner
       FROM board_members bm
       JOIN users u ON u.id = bm.user_id
       WHERE bm.board_id = $1
       ORDER BY bm.is_board_owner DESC, bm.added_at ASC
       LIMIT 20`,
      [boardId],
    ),
  ]);

  return {
    board: boardRes.rows[0] || null,
    tasks: tasksRes.rows || [],
    members: membersRes.rows || [],
  };
}

function formatBoardContext({ snapshot, clientContext = {}, language = 'vi' }) {
  const isVi = language !== 'en';
  const statusMap = STATUS_LABELS[isVi ? 'vi' : 'en'];
  const priorityMap = PRIORITY_LABELS[isVi ? 'vi' : 'en'];
  const lines = [];

  const board = snapshot?.board;
  lines.push(isVi ? '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]' : '[CURRENT PEERTASK BOARD CONTEXT]');

  if (board) {
    if (board.workspace_name) {
      lines.push(`- Workspace: ${clip(board.workspace_name, 80)}`);
    }
    lines.push(`- ${isVi ? 'Tên bảng' : 'Board'}: "${clip(board.name, 100)}"`);
    if (board.description && String(board.description).trim()) {
      lines.push(`- ${isVi ? 'Mô tả bảng' : 'Description'}: ${clip(board.description, 200)}`);
    }
  }

  const members = Array.isArray(snapshot?.members) ? snapshot.members : [];
  if (members.length > 0) {
    const memberSummary = members
      .slice(0, 12)
      .map(m => `${clip(m.display_name, 40)}${m.is_board_owner ? (isVi ? ' (Chủ bảng)' : ' (Owner)') : ''}`)
      .join(', ');
    lines.push(`- ${isVi ? 'Thành viên bảng' : 'Board members'} (${members.length}): ${memberSummary}`);
  }

  const onlineMembers = Array.isArray(clientContext?.online_members)
    ? clientContext.online_members.map(n => clip(n, 40)).filter(Boolean).slice(0, 10)
    : [];
  if (onlineMembers.length > 0) {
    lines.push(`- ${isVi ? 'Đang họp/online' : 'Online in room'} (${onlineMembers.length}): ${onlineMembers.join(', ')}`);
  }

  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const counts = { todo: 0, doing: 0, review: 0, done: 0 };
  for (const t of tasks) {
    const key = counts[t.status] !== undefined ? t.status : 'todo';
    counts[key] += 1;
  }

  if (tasks.length === 0) {
    lines.push(
      isVi
        ? '- Công việc (Kanban): Hiện chưa có task nào trên cả 4 cột (Cần làm: 0, Đang làm: 0, Review: 0, Đã hoàn thành: 0).'
        : '- Tasks (Kanban): 0 tasks across all 4 columns (To Do: 0, In Progress: 0, Review: 0, Done: 0).',
    );
  } else {
    lines.push(
      isVi
        ? `- Tổng quan Kanban (${tasks.length} task): Cần làm: ${counts.todo} | Đang làm: ${counts.doing} | Review: ${counts.review} | Đã hoàn thành: ${counts.done}`
        : `- Kanban summary (${tasks.length} tasks): To Do: ${counts.todo} | In Progress: ${counts.doing} | Review: ${counts.review} | Done: ${counts.done}`,
    );
    lines.push(isVi ? '- Danh sách task:' : '- Task list:');
    for (const t of tasks.slice(0, 20)) {
      const st = statusMap[t.status] || t.status || 'todo';
      const pr = priorityMap[t.priority] || t.priority || 'medium';
      const assignees = Array.isArray(t.assignee_names) ? t.assignee_names.filter(Boolean).slice(0, 3).join(', ') : '';
      const due = formatDate(t.deadline);
      const meta = [
        assignees ? `${isVi ? 'Phụ trách' : 'Owner'}: ${clip(assignees, 60)}` : '',
        due ? `${isVi ? 'Hạn' : 'Due'}: ${due}` : '',
      ].filter(Boolean).join(', ');
      const desc = t.description ? ` — ${clip(t.description, 90)}` : '';
      lines.push(`  • [${st} | ${pr}] ${clip(t.title, 90)}${meta ? ` (${meta})` : ''}${desc}`);
    }
    if (tasks.length > 20) {
      lines.push(isVi ? `  • ...và ${tasks.length - 20} task khác.` : `  • ...and ${tasks.length - 20} more tasks.`);
    }
  }

  const notes = Array.isArray(clientContext?.discussion_notes)
    ? clientContext.discussion_notes.slice(-10)
    : [];
  const formattedNotes = notes
    .map(n => {
      const author = clip(n?.authorName || n?.author || '', 30);
      const text = clip(n?.text || '', 140);
      if (!text) return '';
      return author ? `  • ${author}: ${text}` : `  • ${text}`;
    })
    .filter(Boolean);
  if (formattedNotes.length > 0) {
    lines.push(isVi ? '- Ghi chú thảo luận cuộc họp:' : '- Meeting discussion notes:');
    lines.push(...formattedNotes);
  }

  if (clientContext?.current_plan && typeof clientContext.current_plan === 'object') {
    const summary = clip(clientContext.current_plan.summary, 220);
    if (summary) {
      lines.push(`${isVi ? '- Tóm tắt kế hoạch họp gần nhất' : '- Latest meeting plan summary'}: ${summary}`);
    }
  }

  return lines.join('\n');
}

async function loadBoardContextText({ boardId, clientContext, language = 'vi' }) {
  try {
    const snapshot = await fetchBoardSnapshot(boardId);
    return formatBoardContext({ snapshot, clientContext, language });
  } catch {
    return formatBoardContext({ snapshot: null, clientContext, language });
  }
}

module.exports = { fetchBoardSnapshot, formatBoardContext, loadBoardContextText };
