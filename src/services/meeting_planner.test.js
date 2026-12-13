const { createMeetingPlan, chatMeetingAssistant } = require('./meeting_planner');

const plan = {
  summary: 'Chốt bản thử nghiệm',
  decisions: ['Thử với nhóm nhỏ'],
  action_items: [{
    title: 'Chuẩn bị bản thử nghiệm',
    description: 'Hoàn thành luồng chính',
    owner: '',
    due_date: '',
    priority: 'medium',
  }],
};

beforeEach(() => {
  process.env.MEETING_AI_URL = 'http://10.50.1.10:8080';
  process.env.MEETING_AI_TOKEN = 'test-token';
  process.env.MEETING_AI_MODEL = 'test-model';
  global.fetch = jest.fn();
});

afterEach(() => {
  delete process.env.MEETING_AI_URL;
  delete process.env.MEETING_AI_TOKEN;
  delete process.env.MEETING_AI_MODEL;
  delete global.fetch;
});

test('sends the transcript to the dedicated gateway and accepts a structured plan', async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({ message: { content: JSON.stringify(plan) } }),
  });

  await expect(createMeetingPlan({ text: 'Họp thử nghiệm', source: 'transcript' })).resolves.toEqual(plan);
  const [url, options] = global.fetch.mock.calls[0];
  expect(String(url)).toBe('http://10.50.1.10:8080/api/chat');
  expect(options.headers.Authorization).toBe('Bearer test-token');
  const payload = JSON.parse(options.body);
  expect(payload.model).toBe('test-model');
  expect(payload.messages[1].content).toBe('Họp thử nghiệm');
  expect(payload.format.required).toEqual(['summary', 'decisions', 'action_items']);
  expect(payload.options).toEqual({ num_ctx: 3072, num_predict: 420, temperature: 0.2, repeat_penalty: 1.18 });
});

test('rejects an invalid model response', async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({ message: { content: '{"summary":"ok"}' } }),
  });
  await expect(createMeetingPlan({ text: 'Meeting', source: 'transcript' })).rejects.toMatchObject({
    statusCode: 502,
    code: 'AI_BAD_RESPONSE',
  });
});

test('reports a gateway outage without exposing transcript or token', async () => {
  global.fetch.mockRejectedValue(new Error('network failure'));
  await expect(createMeetingPlan({ text: 'Private meeting', source: 'transcript' })).rejects.toMatchObject({
    statusCode: 503,
    code: 'AI_UNAVAILABLE',
  });
});

test('chat uses the same private gateway and returns a reply', async () => {
  global.fetch.mockResolvedValue({
    ok: true,
    json: async () => ({ message: { content: 'Bắt đầu bằng bản demo nhỏ.' } }),
  });
  const messages = [{ role: 'user', content: 'Tóm tắt các task trên bảng này giúp tôi' }];
  await expect(chatMeetingAssistant({ messages })).resolves.toEqual({ reply: 'Bắt đầu bằng bản demo nhỏ.' });
  const payload = JSON.parse(global.fetch.mock.calls[0][1].body);
  expect(payload.messages[1]).toEqual(messages[0]);
  expect(payload.format).toBeUndefined();
  expect(payload.options).toEqual({ num_ctx: 2048, num_predict: 320, temperature: 0.35, repeat_penalty: 1.18 });
});

test('research passes verified source links to the model and returns them separately', async () => {
  global.fetch
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ query: { search: [{
        pageid: 522597,
        title: 'Quản lý dự án',
        snippet: 'Các <span class="searchmatch">công việc</span> có kế hoạch &amp; nguồn lực.',
      }] } }),
    })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ message: { content: 'Có thể chia việc theo mốc [1].' } }),
    });

  const result = await chatMeetingAssistant({
    messages: [{ role: 'user', content: 'Tìm nguồn về quản lý dự án' }],
    research: true,
  });
  expect(result.sources).toEqual([{
    title: 'Quản lý dự án',
    url: 'https://vi.wikipedia.org/?curid=522597',
    extract: 'Các công việc có kế hoạch & nguồn lực.',
  }]);
  expect(String(global.fetch.mock.calls[0][0])).toContain('vi.wikipedia.org/w/api.php');
  expect(global.fetch.mock.calls[0][1].headers['User-Agent']).toContain('PeerTaskMeetingAssistant');
  const payload = JSON.parse(global.fetch.mock.calls[1][1].body);
  expect(payload.messages[1].content).toContain('https://vi.wikipedia.org/?curid=522597');
});

test('research failure does not invent source links', async () => {
  global.fetch
    .mockRejectedValueOnce(new Error('Source index down'))
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ message: { content: 'Tôi chưa xác minh được nguồn.' } }),
    });
  const result = await chatMeetingAssistant({
    messages: [{ role: 'user', content: 'Nguồn ở đâu?' }],
    research: true,
  });
  expect(result.sources).toEqual([]);
});
