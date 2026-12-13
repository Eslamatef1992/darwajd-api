/**
 * KWD has 3 decimals (1 KWD = 1000 fils). All arithmetic is done in integer fils
 * so totals never drift; MySQL stores DECIMAL(10,3).
 */
export type Fils = number;

export function toFils(value: string | number | null | undefined): Fils {
  if (value === null || value === undefined || value === '') return 0;
  const s = typeof value === 'number' ? value.toFixed(3) : String(value).trim();
  const neg = s.startsWith('-');
  const [whole, frac = ''] = s.replace('-', '').split('.');
  const fils = Number(whole) * 1000 + Number((frac + '000').slice(0, 3));
  if (!Number.isFinite(fils)) throw new Error(`Invalid money value: ${value}`);
  return neg ? -fils : fils;
}

export function fromFils(fils: Fils): string {
  const neg = fils < 0;
  const abs = Math.abs(Math.round(fils));
  const s = `${Math.floor(abs / 1000)}.${String(abs % 1000).padStart(3, '0')}`;
  return neg ? `-${s}` : s;
}

/** Percentage of an amount, rounded to the nearest fils. */
export function percentOf(fils: Fils, percent: number): Fils {
  return Math.round((fils * percent) / 100);
}
