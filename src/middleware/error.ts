import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { HttpError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export function notFoundHandler(_req: Request, res: Response) {
  res.status(404).json({ error: { code: 'not_found', message: 'Route not found' } });
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: { code: 'upload_error', message: err.message } });
  }
  const e = err as { code?: string; message?: string; type?: string };
  if (e?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'bad_json', message: 'Request body is not valid JSON' } });
  }
  if (e?.code === 'ER_DUP_ENTRY') {
    return res.status(409).json({ error: { code: 'duplicate', message: 'A record with this value already exists' } });
  }
  if (e?.code === 'ER_ROW_IS_REFERENCED_2') {
    return res.status(409).json({ error: { code: 'in_use', message: 'This record is used elsewhere and cannot be deleted' } });
  }
  logger.error({ err, path: req.path }, 'Unhandled error');
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong' } });
}
