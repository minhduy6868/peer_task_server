const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');

const expectedToken = process.env.MEETING_AI_TOKEN;
const defaultModel = process.env.MEETING_AI_MODEL;
const allowedModels = new Set(
  (process.env.MEETING_AI_ALLOWED_MODELS || defaultModel || '')
    .split(',')
    .map(m => m.trim())
    .filter(Boolean),
);
if (defaultModel) allowedModels.add(defaultModel);
const ollamaUrl = process.env.OLLAMA_URL || 'http://ollama:11434';
const port = Number(process.env.PORT || 8080);

if (!expectedToken || !defaultModel) {
  throw new Error('MEETING_AI_TOKEN and MEETING_AI_MODEL are required');
}

function authorized(header) {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(expectedToken).digest();
  return timingSafeEqual(supplied, expected);
}

function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req.headers.authorization)) {
    return reply(res, 401, { error: 'Unauthorized' });
  }
  if (req.method === 'GET' && req.url === '/health') {
    return reply(res, 200, { status: 'ok', models: [...allowedModels] });
  }
  if (req.method !== 'POST' || req.url !== '/api/chat') {
    return reply(res, 404, { error: 'Not found' });
  }

  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 262144) {
        return reply(res, 413, { error: 'Request too large' });
      }
      chunks.push(chunk);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const isStream = payload.stream === true;
    const validStream = typeof payload.stream === 'boolean';
    const messages = payload.messages;
    if (
      !allowedModels.has(payload.model) ||
      !validStream ||
      !Array.isArray(messages) ||
      messages.length < 2 ||
      messages.length > 25 ||
      messages[0]?.role !== 'system' ||
      messages.slice(1).some(item => !['system', 'user', 'assistant'].includes(item?.role)) ||
      messages[messages.length - 1]?.role !== 'user' ||
      messages.some(item => typeof item?.content !== 'string' || !item.content.trim()) ||
      (payload.format !== undefined && (!payload.format || typeof payload.format !== 'object'))
    ) {
      return reply(res, 400, { error: 'Invalid request' });
    }

    const forwardPayload = {
      ...payload,
      keep_alive: payload.keep_alive ?? -1,
    };

    const upstream = await fetch(new URL('/api/chat', ollamaUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(forwardPayload),
      signal: AbortSignal.timeout(115000),
    });

    if (!isStream || !upstream.ok || !upstream.body) {
      const body = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      return res.end(body);
    }

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch {
    if (!res.headersSent) reply(res, 503, { error: 'AI unavailable' });
    else res.end();
  }
});

server.listen(port, '0.0.0.0');
