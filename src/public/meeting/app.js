const $ = id => document.getElementById(id);
const state = { accessToken: sessionStorage.getItem('peertaskMeetingAccess'), refreshToken: sessionStorage.getItem('peertaskMeetingRefresh'), mode: 'idea', messages: [], plan: null };
let statusTimer;
let recognition;

function status(message, error = false, persistent = false) {
  clearTimeout(statusTimer);
  $('status').textContent = message;
  $('status').classList.toggle('error', error);
  if (message && !persistent) statusTimer = setTimeout(() => { $('status').textContent = ''; }, 5500);
}

function saveSession(data) {
  state.accessToken = data.accessToken;
  if (data.refreshToken) state.refreshToken = data.refreshToken;
  sessionStorage.setItem('peertaskMeetingAccess', state.accessToken);
  if (state.refreshToken) sessionStorage.setItem('peertaskMeetingRefresh', state.refreshToken);
}

function clearSession() {
  state.accessToken = null;
  state.refreshToken = null;
  sessionStorage.removeItem('peertaskMeetingAccess');
  sessionStorage.removeItem('peertaskMeetingRefresh');
  $('login-panel').hidden = false;
  $('workspace-panel').hidden = true;
  $('logout').hidden = true;
  $('password').value = '';
}

async function api(path, options = {}, retry = true) {
  const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {}), ...options.headers };
  let response = await fetch(path, { ...options, headers });
  if (response.status === 401 && retry && state.refreshToken && path !== '/auth/login') {
    const refreshed = await fetch('/token/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: state.refreshToken }) });
    if (refreshed.ok) {
      saveSession(await refreshed.json());
      return api(path, options, false);
    }
    clearSession();
    throw new Error('Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || 'Yêu cầu không thành công. Hãy thử lại.');
  return data;
}

async function loadBoards() {
  const workspaces = await api('/workspaces');
  const groups = await Promise.all(workspaces.map(async workspace => ({
    workspace,
    boards: await api(`/boards/workspace/${encodeURIComponent(workspace.id)}`),
  })));
  const select = $('board');
  select.replaceChildren();
  for (const { workspace, boards } of groups) {
    if (!boards.length) continue;
    const group = document.createElement('optgroup');
    group.label = workspace.name || 'Không gian làm việc';
    for (const board of boards) {
      const option = document.createElement('option');
      option.value = board.id;
      option.textContent = board.name || 'Bảng chưa đặt tên';
      group.append(option);
    }
    select.append(group);
  }
  if (!select.options.length) {
    const option = document.createElement('option');
    option.textContent = 'Chưa có bảng nào';
    option.value = '';
    select.append(option);
    $('make-plan').disabled = true;
    $('chat-input').disabled = true;
    status('Bạn cần có quyền xem ít nhất một bảng PeerTask để dùng phòng họp.', true);
  } else {
    $('make-plan').disabled = false;
    $('chat-input').disabled = false;
  }
}

async function showWorkspace(name = '') {
  $('login-panel').hidden = true;
  $('workspace-panel').hidden = false;
  $('logout').hidden = false;
  $('account-name').textContent = name;
  await loadBoards();
}

function mode(value) {
  state.mode = value;
  $('mode-idea').classList.toggle('active', value === 'idea');
  $('mode-transcript').classList.toggle('active', value === 'transcript');
  $('mode-idea').setAttribute('aria-pressed', String(value === 'idea'));
  $('mode-transcript').setAttribute('aria-pressed', String(value === 'transcript'));
  $('content-label').textContent = value === 'idea' ? 'Ý tưởng của bạn' : 'Nội dung cuộc họp';
  $('content').placeholder = value === 'idea' ? 'Ví dụ: Tạo ứng dụng giúp nhóm sinh viên phân chia công việc và theo dõi tiến độ…' : 'Ghi các ý kiến, quyết định và người phụ trách. Bạn có thể thêm nội dung trong lúc họp rồi lập lại kế hoạch.';
  const supported = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  $('mic').disabled = value !== 'transcript' || !supported;
  $('mic-note').textContent = value === 'idea' ? 'Chọn “Nội dung họp” để ghi lời nói.' : supported ? 'Trình duyệt sẽ chuyển lời nói thành văn bản.' : 'Trình duyệt này chưa hỗ trợ ghi lời nói.';
}

function addText(parent, tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function renderPlan(plan) {
  state.plan = plan;
  $('plan-empty').hidden = true;
  $('plan-result').hidden = false;
  $('summary').textContent = plan.summary || 'Chưa có nội dung tóm tắt.';
  $('decisions').replaceChildren();
  for (const decision of plan.decisions || []) addText($('decisions'), 'li', decision);
  if (!plan.decisions?.length) addText($('decisions'), 'li', 'Chưa có quyết định rõ ràng.');
  $('action-items').replaceChildren();
  for (const item of plan.action_items || []) {
    const card = document.createElement('article');
    card.className = 'action-item';
    addText(card, 'strong', item.title);
    if (item.description) addText(card, 'p', item.description);
    const parts = [item.owner ? `Phụ trách: ${item.owner}` : 'Chưa có người phụ trách', item.due_date ? `Hạn: ${item.due_date}` : 'Chưa có hạn', `Ưu tiên: ${item.priority}`];
    addText(card, 'span', parts.join(' · '), 'action-meta');
    $('action-items').append(card);
  }
  if (!plan.action_items?.length) addText($('action-items'), 'p', 'Chưa có việc cần làm được nêu rõ.');
}

function renderChat() {
  const log = $('chat-log');
  log.replaceChildren();
  if (!state.messages.length) addText(log, 'p', 'Bạn có thể hỏi: “Nên bắt đầu từ việc nào?”', 'chat-intro');
  for (const message of state.messages) addText(log, 'div', message.content, `message ${message.role}`);
  log.scrollTop = log.scrollHeight;
}

function startSpeech() {
  if (recognition) { recognition.stop(); return; }
  const Engine = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Engine) return;
  recognition = new Engine();
  recognition.lang = 'vi-VN';
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.onresult = event => {
    let interim = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const text = event.results[i][0].transcript.trim();
      if (event.results[i].isFinal && text) $('content').value = ($('content').value.trim() + '\n' + text).trim();
      else interim += text;
    }
    $('mic-note').textContent = interim || 'Đang nghe. Chọn “Dừng ghi” khi xong.';
  };
  recognition.onerror = event => status(event.error === 'not-allowed' ? 'Trình duyệt chưa được cấp quyền dùng micro.' : 'Không ghi được lời nói. Hãy nhập nội dung bằng bàn phím.', true);
  recognition.onend = () => { recognition = null; $('mic').textContent = '🎙 Ghi lời nói'; $('mic-note').textContent = 'Đã dừng ghi lời nói.'; };
  recognition.start();
  $('mic').textContent = '■ Dừng ghi';
  $('mic-note').textContent = 'Đang nghe. Chọn “Dừng ghi” khi xong.';
}

$('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  status('Đang đăng nhập…', false, true);
  try {
    const result = await api('/auth/login', { method: 'POST', body: JSON.stringify({ email: $('email').value.trim(), password: $('password').value }) }, false);
    saveSession(result);
    $('password').value = '';
    await showWorkspace(result.user?.name || '');
    status('Đã đăng nhập. Hãy chọn bảng và nhập nội dung.');
  } catch (error) { status(error.message, true); }
  finally { button.disabled = false; }
});

$('logout').addEventListener('click', async () => {
  const refreshToken = state.refreshToken;
  clearSession();
  state.messages = [];
  state.plan = null;
  renderChat();
  if (refreshToken) fetch('/token/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken }) }).catch(() => {});
  status('Đã đăng xuất.');
});

$('board').addEventListener('change', () => { state.messages = []; state.plan = null; renderChat(); $('plan-empty').hidden = false; $('plan-result').hidden = true; });
$('mode-idea').addEventListener('click', () => mode('idea'));
$('mode-transcript').addEventListener('click', () => mode('transcript'));
$('mic').addEventListener('click', startSpeech);

$('make-plan').addEventListener('click', async () => {
  const text = $('content').value.trim();
  if (!text) { status('Hãy nhập ý tưởng hoặc nội dung cuộc họp.', true); $('content').focus(); return; }
  if (!$('board').value) { status('Hãy chọn bảng làm việc.', true); return; }
  const button = $('make-plan');
  button.disabled = true;
  button.textContent = 'AI đang lập kế hoạch…';
  status('AI đang đọc nội dung. Việc này có thể mất khoảng một phút.', false, true);
  try {
    const plan = await api('/ai/meeting-plan', { method: 'POST', body: JSON.stringify({ board_id: $('board').value, [state.mode]: text, language: 'vi' }) });
    renderPlan(plan);
    status('Kế hoạch đã sẵn sàng. Hãy xem lại trước khi dùng.');
  } catch (error) { status(error.message, true); }
  finally { button.disabled = false; button.textContent = 'Lập kế hoạch'; }
});

$('copy-plan').addEventListener('click', async () => {
  const plan = state.plan;
  if (!plan) return;
  const text = [plan.summary, '', 'Quyết định', ...(plan.decisions.length ? plan.decisions.map(x => `• ${x}`) : ['• Chưa có']), '', 'Việc cần làm', ...plan.action_items.map(x => `• ${x.title}\n  ${x.description}\n  Phụ trách: ${x.owner || 'Chưa rõ'} · Hạn: ${x.due_date || 'Chưa rõ'} · Ưu tiên: ${x.priority}`)].join('\n');
  try { await navigator.clipboard.writeText(text); status('Đã sao chép kế hoạch.'); }
  catch { status('Không sao chép được. Hãy kiểm tra quyền clipboard của trình duyệt.', true); }
});

$('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const content = $('chat-input').value.trim();
  if (!content || !$('board').value) return;
  state.messages.push({ role: 'user', content });
  state.messages = state.messages.slice(-19);
  renderChat();
  $('chat-input').value = '';
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  status('AI đang trả lời…', false, true);
  try {
    const result = await api('/ai/assistant/chat', { method: 'POST', body: JSON.stringify({ board_id: $('board').value, messages: state.messages, language: 'vi' }) });
    state.messages.push({ role: 'assistant', content: result.reply });
    renderChat();
    status('');
  } catch (error) {
    state.messages.pop();
    $('chat-input').value = content;
    renderChat();
    status(error.message, true);
  } finally { button.disabled = false; }
});

$('clear-chat').addEventListener('click', () => { state.messages = []; renderChat(); status('Đã xóa cuộc trò chuyện trong trình duyệt.'); });

mode('idea');
if (state.accessToken) {
  showWorkspace().catch(error => { clearSession(); status(error.message, true); });
}
