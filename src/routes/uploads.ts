import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { badRequest } from '../lib/errors.js';
import { requireRole } from '../middleware/auth.js';

fs.mkdirSync(config.uploadDir, { recursive: true });

const types: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

const upload = multer({
  storage: multer.diskStorage({
    destination: config.uploadDir,
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${types[file.mimetype]}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (types[file.mimetype]) cb(null, true);
    else cb(badRequest('invalid_file_type', 'Only JPG, PNG or WebP images are allowed'));
  },
});

export const uploadsRouter = Router();

uploadsRouter.post('/images', requireRole('editor'), upload.single('file'), (req, res) => {
  if (!req.file) throw badRequest('no_file', 'No file uploaded');
  res.status(201).json({ url: `${config.apiPublicUrl}/uploads/${path.basename(req.file.filename)}` });
});
