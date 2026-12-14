import crypto from 'node:crypto';
import { config } from '../config.js';

/** AES-256-GCM for secrets stored in the database. The key comes from JWT_SECRET, which lives only in .env. */
const key = () => crypto.createHash('sha256').update(`${config.jwtSecret}:integration-secrets`).digest();

export function seal(plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

/** Returns null when the value cannot be opened (e.g. JWT_SECRET changed): the key must then be entered again. */
export function open(sealed: string): string | null {
  try {
    const [v, iv, tag, data] = sealed.split('.');
    if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
