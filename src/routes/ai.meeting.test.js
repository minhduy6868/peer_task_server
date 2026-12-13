const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../middleware/permissions', () => ({
  requireBoardView: (req, res, next) => {
    if (req.body.boardId !== '00000000-0000-0000-0000-000000000001') {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN' } });
    }
    next();
  },
}));
jest.mock('../services/meeting_planner', () => ({
  createMeetingPlan: jest.fn(async () => ({ summary: 'ok', decisions: [], action_items: [] })),
  chatMeetingAssistant: jest.fn(async () => ({ reply: 'Bắt đầu với bản demo.' })),
  streamMeetingAssistant: jest.fn(async ({ onDelta }) => {
    if (onDelta) onDelta('Bắt đầu với bản demo.');
    return { reply: 'Bắt đầu với bản demo.' };
  }),
}));
jest.mock('../services/meeting_context', () => ({
  loadBoardContextText: jest.fn(async () => '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"'),
  loadBoardContext: jest.fn(async () => ({
    text: '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"',
    targetMember: null,
    evidence: [],
  })),
}));

const aiRoutes = require('./ai');
const { errorHandler } = require('../middleware/errorHandler');
const { createMeetingPlan, chatMeetingAssistant } = require('../services/meeting_planner');

let server;
let baseUrl;
let token;

beforeAll(async () => {
  process.env.JWT_SECRET = 'meeting-route-test-secret';
  token = jwt.sign({ id: 'user-1' }, process.env.JWT_SECRET);
  const app = express();
  app.use(express.json());
  app.use('/ai', aiRoutes);
  app.use(errorHandler);
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  delete process.env.JWT_SECRET;
});

beforeEach(() => {
  createMeetingPlan.mockClear();
  chatMeetingAssistant.mockClear();
});

async function post(body, bearer = token, path = '/ai/meeting-plan') {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test('requires JWT before sending meeting content to AI', async () => {
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000001', transcript: 'Private' }, null);
  expect(response.status).toBe(401);
  expect(createMeetingPlan).not.toHaveBeenCalled();
});

test('requires board access before sending meeting content to AI', async () => {
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000002', transcript: 'Private' });
  expect(response.status).toBe(403);
  expect(createMeetingPlan).not.toHaveBeenCalled();
});

test('passes an authorized transcript to the meeting planner', async () => {
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000001', transcript: '  Họp  ', language: 'vi' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ summary: 'ok', decisions: [], action_items: [] });
  expect(createMeetingPlan).toHaveBeenCalledWith({
    text: 'Họp',
    source: 'transcript',
    language: 'vi',
    boardContext: '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"',
  });
});

test('accepts a user idea for a proposed plan', async () => {
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000001', idea: 'Ứng dụng quản lý nhóm' });
  expect(response.status).toBe(200);
  expect(createMeetingPlan).toHaveBeenCalledWith({
    text: 'Ứng dụng quản lý nhóm',
    source: 'idea',
    language: 'vi',
    boardContext: '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"',
  });
});

test('chat needs board access and sends validated messages', async () => {
  const messages = [{ role: 'user', content: '  Bắt đầu thế nào?  ' }];
  const denied = await post({ board_id: '00000000-0000-0000-0000-000000000002', messages }, token, '/ai/assistant/chat');
  expect(denied.status).toBe(403);
  expect(chatMeetingAssistant).not.toHaveBeenCalled();
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000001', messages }, token, '/ai/assistant/chat');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reply: 'Bắt đầu với bản demo.' });
  expect(chatMeetingAssistant).toHaveBeenCalledWith({
    messages: [{ role: 'user', content: 'Bắt đầu thế nào?' }],
    language: 'vi',
    boardContext: '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"',
    targetMember: null,
    evidence: [],
  });
});

test('research is available only after board authorization', async () => {
  const messages = [{ role: 'user', content: 'Tìm nguồn quản lý dự án' }];
  const denied = await post({ board_id: '00000000-0000-0000-0000-000000000002', messages, research: true }, token, '/ai/assistant/chat');
  expect(denied.status).toBe(403);
  expect(chatMeetingAssistant).not.toHaveBeenCalled();
  const response = await post({ board_id: '00000000-0000-0000-0000-000000000001', messages, research: true }, token, '/ai/assistant/chat');
  expect(response.status).toBe(200);
  expect(chatMeetingAssistant).toHaveBeenCalledWith({
    messages,
    language: 'vi',
    research: true,
    boardContext: '[NGỮ CẢNH BẢNG PEERTASK HIỆN TẠI]\n- Tên bảng: "Demo"',
    targetMember: null,
    evidence: [],
  });
});
