const express = require('express');
const { createHash } = require('node:crypto');
const { sendError } = require('../middleware/errorHandler');
const { AppError, asyncHandler } = require('../middleware/errorHandler');
const { authenticateToken } = require('../middleware/auth');
const { requireBoardView } = require('../middleware/permissions');
const { createMeetingPlan, chatMeetingAssistant, streamMeetingAssistant } = require('../services/meeting_planner');
const { loadBoardContext, loadBoardContextText } = require('../services/meeting_context');
const { checkAiRateLimit, cacheGet, cacheSet } = require('../services/redis_cache');
const router = express.Router();

function buildAiCacheKey({ boardId, language, research, contextText, messages }) {
  const digest = createHash('sha256')
    .update(JSON.stringify({ boardId, language, research: Boolean(research), contextText, messages }))
    .digest('hex')
    .slice(0, 32);
  return `ai:chat:${boardId}:${digest}`;
}

async function enforceAiRateLimit(req, res, next) {
  const limit = await checkAiRateLimit(req.user?.id, { maxPerMinute: 20 });
  res.setHeader('X-RateLimit-Remaining', String(limit.remaining));
  if (!limit.allowed) {
    return next(new AppError('Too many AI requests. Please wait a minute.', 429, 'RATE_LIMITED'));
  }
  next();
}

// Ollama URL (local)
const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434';

// A transcript can be sent repeatedly as a meeting progresses. Results are
// suggestions only; creating tasks still goes through the existing task API.
function validateBoardInput(req, res, next) {
  const { board_id: boardId, language = 'vi' } = req.body || {};
  if (typeof boardId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(boardId) ||
      !['vi', 'en'].includes(language)) {
    return next(new AppError('Invalid board_id or language', 400, 'VALIDATION_ERROR'));
  }
  req.body.boardId = boardId;
  next();
}

function validateChatMessages(req) {
  const { messages, research = false } = req.body;
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 20 ||
      typeof research !== 'boolean' ||
      messages[messages.length - 1]?.role !== 'user' ||
      messages.some(item => !item || !['user', 'assistant'].includes(item.role) ||
        typeof item.content !== 'string' || !item.content.trim() || item.content.length > 10000) ||
      messages.reduce((length, item) => length + item.content.length, 0) > 12000) {
    throw new AppError('Invalid chat messages', 400, 'VALIDATION_ERROR');
  }
}

router.post('/meeting-plan', authenticateToken, enforceAiRateLimit, validateBoardInput, requireBoardView, asyncHandler(async (req, res) => {
  const { transcript, idea, language = 'vi', context: clientContext } = req.body;
  const source = typeof idea === 'string' && idea.trim() ? 'idea' : 'transcript';
  const text = source === 'idea' ? idea : transcript;
  if ((idea !== undefined && transcript !== undefined) ||
      typeof text !== 'string' || !text.trim() || text.length > 12000) {
    throw new AppError('Provide idea or transcript (max 12000 characters)', 400, 'VALIDATION_ERROR');
  }
  const boardContext = await loadBoardContextText({
    boardId: req.body.boardId,
    clientContext,
    language,
  });
  const plan = await createMeetingPlan({ text: text.trim(), source, language, boardContext });
  res.json(plan);
}));

router.post('/assistant/chat', authenticateToken, enforceAiRateLimit, validateBoardInput, requireBoardView, asyncHandler(async (req, res) => {
  const { messages, language = 'vi', research = false, context: clientContext } = req.body;
  validateChatMessages(req);
  const cleanedMessages = messages.map(item => ({ role: item.role, content: item.content.trim() }));
  const latestQuery = cleanedMessages[cleanedMessages.length - 1]?.content || '';
  const ctx = await loadBoardContext({
    boardId: req.body.boardId,
    clientContext,
    query: latestQuery,
    currentUser: req.user || null,
    language,
  });
  const cacheKey = buildAiCacheKey({
    boardId: req.body.boardId,
    language,
    research,
    contextText: ctx.text,
    messages: cleanedMessages,
  });
  const cached = await cacheGet(cacheKey);
  if (cached) {
    res.setHeader('X-AI-Cache', 'HIT');
    return res.json(cached);
  }
  const result = await chatMeetingAssistant({
    messages: cleanedMessages,
    language,
    ...(research ? { research: true } : {}),
    boardContext: ctx.text,
    targetMember: ctx.targetMember,
    evidence: ctx.evidence,
  });
  await cacheSet(cacheKey, result, 300);
  res.setHeader('X-AI-Cache', 'MISS');
  res.json(result);
}));

router.post('/assistant/chat/stream', authenticateToken, enforceAiRateLimit, validateBoardInput, requireBoardView, asyncHandler(async (req, res) => {
  const { messages, language = 'vi', research = false, context: clientContext } = req.body;
  validateChatMessages(req);
  const cleanedMessages = messages.map(item => ({ role: item.role, content: item.content.trim() }));
  const latestQuery = cleanedMessages[cleanedMessages.length - 1]?.content || '';
  const ctx = await loadBoardContext({
    boardId: req.body.boardId,
    clientContext,
    query: latestQuery,
    currentUser: req.user || null,
    language,
  });

  const cacheKey = buildAiCacheKey({
    boardId: req.body.boardId,
    language,
    research,
    contextText: ctx.text,
    messages: cleanedMessages,
  });
  const cached = await cacheGet(cacheKey);

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('X-AI-Cache', cached ? 'HIT' : 'MISS');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendEvent = (payload) => {
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  if (cached) {
    if (Array.isArray(cached.evidence) && cached.evidence.length > 0) {
      sendEvent({ type: 'evidence', evidence: cached.evidence });
    }
    if (Array.isArray(cached.sources) && cached.sources.length > 0) {
      sendEvent({ type: 'sources', sources: cached.sources });
    }
    if (cached.reply) {
      sendEvent({ type: 'delta', content: cached.reply });
    }
    sendEvent({ type: 'done', ...cached });
    return res.end();
  }

  try {
    const result = await streamMeetingAssistant({
      messages: cleanedMessages,
      language,
      ...(research ? { research: true } : {}),
      boardContext: ctx.text,
      targetMember: ctx.targetMember,
      evidence: ctx.evidence,
      onEvidence: (evidence) => sendEvent({ type: 'evidence', evidence }),
      onSources: (sources) => sendEvent({ type: 'sources', sources }),
      onDelta: (delta) => sendEvent({ type: 'delta', content: delta }),
    });
    await cacheSet(cacheKey, result, 300);
    sendEvent({ type: 'done', ...result });
    res.end();
  } catch (err) {
    sendEvent({
      type: 'error',
      message: err?.message || 'Meeting AI is unavailable',
      code: err?.code || 'AI_UNAVAILABLE',
    });
    res.end();
  }
}));

/**
 * AI Proxy Routes
 * Forward requests to local Ollama server
 * This allows mobile apps to access Ollama through the main server
 */

// Health check for Ollama
router.get('/health', async (req, res) => {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`);
    if (response.ok) {
      const data = await response.json();
      res.json({ 
        status: 'ok', 
        ollama: OLLAMA_URL,
        models: data.models?.map(m => m.name) || []
      });
    } else {
      return sendError(res, 503, 'Ollama not responding', 'SERVER_ERROR');
    }
  } catch (error) {
    return sendError(res, 503, 'Cannot connect to Ollama', 'SERVER_ERROR');
  }
});

// Get available models
router.get('/tags', async (req, res) => {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/tags`);
    const data = await response.json();
    res.json(data);
  } catch (error) {
    return sendError(res, 503, 'Cannot connect to Ollama', 'SERVER_ERROR');
  }
});

// Generate (non-streaming)
router.post('/generate', async (req, res) => {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req.body, stream: false })
    });
    const data = await response.json();
    res.json(data);
  } catch (error) {
    return sendError(res, 503, 'Cannot connect to Ollama', 'SERVER_ERROR');
  }
});

// Generate (streaming)
router.post('/generate/stream', async (req, res) => {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req.body, stream: true })
    });

    if (!response.ok) {
      return sendError(res, response.status, 'Ollama error', 'SERVER_ERROR');
    }

    // Set headers for streaming
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Stream response
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(decoder.decode(value, { stream: true }));
    }
    res.end();
  } catch (error) {
    console.error('Ollama stream error:', error);
    return sendError(res, 503, 'Cannot connect to Ollama', 'SERVER_ERROR');
  }
});

// Chat endpoint
router.post('/chat', async (req, res) => {
  try {
    const response = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...req.body, stream: false })
    });
    const data = await response.json();
    res.json(data);
  } catch (error) {
    return sendError(res, 503, 'Cannot connect to Ollama', 'SERVER_ERROR');
  }
});

module.exports = router;
