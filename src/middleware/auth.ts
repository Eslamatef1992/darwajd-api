import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { HttpError, forbidden } from '../lib/errors.js';

export type Role = 'admin' | 'editor' | 'sales';

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: Role;
  /** GCC country this person sells in at the POS (null = chooses per session). */
  pos_country?: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(user: AuthUser): string {
  return jwt.sign({ sub: String(user.id), role: user.role }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn as jwt.SignOptions['expiresIn'],
  });
}

/** Verifies the bearer token and loads the admin user, rejecting disabled accounts. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return next(new HttpError(401, 'unauthenticated', 'Login required'));
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    const user = await db('admin_users')
      .where({ id: Number(payload.sub), is_active: true })
      .first('id', 'name', 'email', 'role', 'pos_country');
    if (!user) return next(new HttpError(401, 'unauthenticated', 'Account not found or disabled'));
    req.user = user;
    next();
  } catch {
    next(new HttpError(401, 'unauthenticated', 'Session expired, please log in again'));
  }
}

/**
 * Role access:
 *  admin  - everything
 *  editor - catalogue, orders, customers, coupons, dashboard
 *  sales  - POS only (plus read-only book lookup)
 */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, 'unauthenticated', 'Login required'));
    if (req.user.role !== 'admin' && !roles.includes(req.user.role)) return next(forbidden());
    next();
  };
}
