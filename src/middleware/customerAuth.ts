import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { db } from '../db/index.js';
import { HttpError } from '../lib/errors.js';

export interface AuthCustomer {
  id: number;
  name: string | null;
  email: string;
  phone: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      customer?: AuthCustomer;
    }
  }
}

/**
 * Customer tokens are signed with a different key from staff tokens, so a customer token
 * can never be accepted by the admin API (both use numeric ids in `sub`).
 */
const customerSecret = () => `${config.jwtSecret}:customer`;
const AUDIENCE = 'darwajd-customer';

export function signCustomerToken(id: number): string {
  return jwt.sign({ sub: String(id) }, customerSecret(), { audience: AUDIENCE, expiresIn: '30d' });
}

async function load(req: Request): Promise<AuthCustomer | null> {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  try {
    const payload = jwt.verify(token, customerSecret(), { audience: AUDIENCE }) as jwt.JwtPayload;
    const c = await db('customers').where({ id: Number(payload.sub), is_guest: false }).first('id', 'name', 'email', 'phone');
    return c ?? null;
  } catch {
    return null;
  }
}

export async function requireCustomer(req: Request, _res: Response, next: NextFunction) {
  const c = await load(req);
  if (!c) return next(new HttpError(401, 'unauthenticated', 'Please log in'));
  req.customer = c;
  next();
}

/** Loads the customer when a valid token is sent; guests continue without one. */
export async function optionalCustomer(req: Request, _res: Response, next: NextFunction) {
  const c = await load(req);
  if (c) req.customer = c;
  next();
}
