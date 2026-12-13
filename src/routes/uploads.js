const express = require('express');
const crypto = require('crypto');
const pool = require('../db/pool');
const { authenticateToken } = require('../middleware/auth');
const { AppError, asyncHandler } = require('../middleware/errorHandler');

const router = express.Router();

const FOLDERS = new Set(['avatars', 'task-attachments']);
const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let tableReadyPromise = null;
function ensureUploadsTable() {
  if (!tableReadyPromise) {
    tableReadyPromise = pool.query(`
      CREATE TABLE IF NOT EXISTS uploaded_files (
        id UUID PRIMARY KEY,
        folder TEXT NOT NULL,
        file_name TEXT,
        mime_type TEXT NOT NULL,
        data BYTEA NOT NULL,
        created_by UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `).catch((err) => {
      tableReadyPromise = null;
      throw err;
    });
  }
  return tableReadyPromise;
}

function detectMimeType(buffer, fileName, declaredMime) {
  if (buffer.length >= 4) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif';
    if (
      buffer.length >= 12 &&
      buffer.slice(0, 4).toString('ascii') === 'RIFF' &&
      buffer.slice(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
  }
  const normalized = String(declaredMime || '').toLowerCase().trim();
  if (ALLOWED_MIME_TYPES.has(normalized)) {
    return normalized === 'image/jpg' ? 'image/jpeg' : normalized;
  }
  const lowerName = String(fileName || '').toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.gif')) return 'image/gif';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  return null;
}

// Public read endpoint for uploaded images (avatars & task attachments).
router.get('/files/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!UUID_RE.test(id)) {
    throw new AppError('Invalid file id', 400, 'VALIDATION_ERROR');
  }

  await ensureUploadsTable();
  const result = await pool.query(
    'SELECT mime_type, data FROM uploaded_files WHERE id = $1',
    [id]
  );

  if (result.rows.length === 0) {
    throw new AppError('File not found', 404, 'FILE_NOT_FOUND');
  }

  const { mime_type: mimeType, data } = result.rows[0];
  res.set({
    'Content-Type': mimeType,
    'Content-Length': String(data.length),
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Access-Control-Allow-Origin': '*',
  });
  res.send(data);
}));

// Direct authenticated image upload stored in PostgreSQL (no external Cloudinary creds required).
router.post(
  '/image',
  authenticateToken,
  express.json({ limit: '8mb' }),
  asyncHandler(async (req, res) => {
    const folder = req.body?.folder ?? 'task-attachments';
    if (!FOLDERS.has(folder)) {
      throw new AppError('Invalid upload folder', 400, 'VALIDATION_ERROR');
    }

    const rawBase64 = typeof req.body?.dataBase64 === 'string'
      ? req.body.dataBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '').trim()
      : '';
    if (!rawBase64) {
      throw new AppError('Image data is required', 400, 'VALIDATION_ERROR');
    }

    const buffer = Buffer.from(rawBase64, 'base64');
    if (buffer.length === 0) {
      throw new AppError('Invalid image data', 400, 'VALIDATION_ERROR');
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new AppError('Image exceeds 5MB limit', 413, 'FILE_TOO_LARGE');
    }

    const fileName = typeof req.body?.fileName === 'string'
      ? req.body.fileName.slice(0, 180)
      : 'upload.jpg';
    const mimeType = detectMimeType(buffer, fileName, req.body?.mimeType);
    if (!mimeType) {
      throw new AppError('Unsupported image format (use JPG, PNG, WebP, or GIF)', 400, 'VALIDATION_ERROR');
    }

    await ensureUploadsTable();
    const id = crypto.randomUUID();
    await pool.query(
      `INSERT INTO uploaded_files (id, folder, file_name, mime_type, data, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, folder, fileName, mimeType, buffer, req.user?.id || null]
    );

    const host = req.get('x-forwarded-host') || req.get('host') || 'api.peertask.24now.space';
    const forwardedProto = (req.get('x-forwarded-proto') || '').split(',')[0].trim();
    const proto = forwardedProto || (host.includes('localhost') || host.startsWith('127.') ? req.protocol : 'https');
    const url = `${proto}://${host}/uploads/files/${id}`;

    res.status(201).json({
      id,
      url,
      mimeType,
      size: buffer.length,
    });
  })
);

// Signs a direct browser/app upload so the Cloudinary API secret never leaves the server.
router.post(
  '/signature',
  authenticateToken,
  express.json({ limit: '256kb' }),
  asyncHandler(async (req, res) => {
    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = process.env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
      throw new AppError('Uploads are not configured', 503, 'UPLOADS_DISABLED');
    }

    const folder = req.body?.folder ?? 'task-attachments';
    if (!FOLDERS.has(folder)) {
      throw new AppError('Invalid upload folder', 400, 'VALIDATION_ERROR');
    }

    const timestamp = Math.floor(Date.now() / 1000);
    const fullFolder = `peertask/${folder}`;
    const signature = crypto
      .createHash('sha1')
      .update(`folder=${fullFolder}&timestamp=${timestamp}${CLOUDINARY_API_SECRET}`)
      .digest('hex');

    res.json({
      cloudName: CLOUDINARY_CLOUD_NAME,
      apiKey: CLOUDINARY_API_KEY,
      folder: fullFolder,
      timestamp,
      signature,
    });
  })
);

module.exports = router;
