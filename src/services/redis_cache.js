const Redis = require('ioredis');

let client = null;
let connected = false;

function initRedis() {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  if (client) return client;

  client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy(times) {
      return Math.min(times * 200, 3000);
    },
  });

  client.on('ready', () => {
    connected = true;
    console.log('✅ Redis connected');
  });
  client.on('error', (err) => {
    connected = false;
    console.warn('⚠️ Redis error (falling back gracefully):', err.message);
  });
  client.on('close', () => {
    connected = false;
  });

  return client;
}

function getRedisClient() {
  if (!client && process.env.REDIS_URL) {
    initRedis();
  }
  return client;
}

function getRedisStatus() {
  if (!process.env.REDIS_URL) return 'disabled';
  return connected ? 'connected' : 'connecting';
}

async function cacheGet(key) {
  const redis = getRedisClient();
  if (!redis || !connected) return null;
  try {
    const raw = await redis.get(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function cacheSet(key, value, ttlSeconds = 45) {
  const redis = getRedisClient();
  if (!redis || !connected) return;
  try {
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch {
    // Cache write failures must never break API responses.
  }
}

async function cacheDel(keys) {
  const redis = getRedisClient();
  if (!redis || !connected) return;
  const list = Array.isArray(keys) ? keys.filter(Boolean) : [keys].filter(Boolean);
  if (list.length === 0) return;
  try {
    await redis.del(...list);
  } catch {
    // Ignore cache invalidation errors.
  }
}

async function cacheDelPrefix(prefix) {
  const redis = getRedisClient();
  if (!redis || !connected) return;
  try {
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
      cursor = next;
      if (keys.length > 0) {
        await redis.del(...keys);
      }
    } while (cursor !== '0');
  } catch {
    // Ignore scan/del errors.
  }
}

async function checkAiRateLimit(userId, { maxPerMinute = 20 } = {}) {
  const redis = getRedisClient();
  if (!redis || !connected || !userId) {
    return { allowed: true, remaining: maxPerMinute };
  }
  const key = `ratelimit:ai:${userId}`;
  try {
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, 60);
    }
    return {
      allowed: count <= maxPerMinute,
      remaining: Math.max(0, maxPerMinute - count),
      count,
    };
  } catch {
    return { allowed: true, remaining: maxPerMinute };
  }
}

async function setupSocketIoRedisAdapter(io) {
  const url = process.env.REDIS_URL;
  if (!url) return false;
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    const pubClient = new Redis(url, { maxRetriesPerRequest: 2 });
    const subClient = pubClient.duplicate();
    pubClient.on('error', (err) => console.warn('⚠️ Redis pubClient error:', err.message));
    subClient.on('error', (err) => console.warn('⚠️ Redis subClient error:', err.message));
    io.adapter(createAdapter(pubClient, subClient));
    console.log('✅ Socket.IO Redis Adapter enabled');
    return true;
  } catch (err) {
    console.warn('⚠️ Socket.IO Redis Adapter unavailable:', err.message);
    return false;
  }
}

module.exports = {
  initRedis,
  getRedisClient,
  getRedisStatus,
  cacheGet,
  cacheSet,
  cacheDel,
  cacheDelPrefix,
  checkAiRateLimit,
  setupSocketIoRedisAdapter,
};
