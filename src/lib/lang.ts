import type { Request } from 'express';

export type Lang = 'ar' | 'en';

/** The site language the visitor is using: the website sends X-Lang on every request. */
export function reqLang(req: Request): Lang {
  const h = String(req.headers['x-lang'] ?? '').toLowerCase();
  if (h === 'en' || h === 'ar') return h;
  return String(req.headers['accept-language'] ?? '').toLowerCase().startsWith('en') ? 'en' : 'ar';
}

export const asLang = (v: unknown): Lang => (v === 'en' ? 'en' : 'ar');
