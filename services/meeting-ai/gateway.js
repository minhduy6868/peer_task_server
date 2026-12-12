const http = require('node:http');
const { createHash, timingSafeEqual } = require('node:crypto');

const expectedToken = process.env.MEETING_AI_TOKEN;
const model = process.env.MEETING_AI_MODEL;
const ollamaUrl = process.env.OLLAMA_URL || 'http://ollama:11434';
const port = Number(process.env.PORT || 8080);

if (!expectedToken || !model) {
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
    if (payload.model !== model || payload.stream !== false ||
        !Array.isArray(payload.messages) || payload.messages.length < 2 || payload.messages.length > 21 ||
        payload.messages[0]?.role !== 'system' ||
        payload.messages.slice(1).some(item => !['user', 'assistant'].includes(item?.role)) ||
        payload.messages[payload.messages.length - 1]?.role !== 'user' ||
        payload.messages.some(item => typeof item?.content !== 'string' || !item.content.trim()) ||
        (payload.format !== undefined && (!payload.format || typeof payload.format !== 'object'))) {
      return reply(res, 400, { error: 'Invalid request' });
    }
    const upstream = await fetch(new URL('/api/chat', ollamaUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(115000),
    });
    const body = await upstream.text();
    res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
    res.end(body);
  } catch {
    if (!res.headersSent) reply(res, 503, { error: 'AI unavailable' });
  }
});

server.listen(port, '0.0.0.0');
