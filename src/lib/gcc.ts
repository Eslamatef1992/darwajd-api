import { toFils } from './money.js';

/** GCC countries the POS can sell in. Amounts are kept in thousandths of the currency ("fils"). */
export const gccCountries = {
  KW: { currency: 'KWD', col: null, decimals: 3 },
  SA: { currency: 'SAR', col: 'price_sar', decimals: 2 },
  AE: { currency: 'AED', col: 'price_aed', decimals: 2 },
  QA: { currency: 'QAR', col: 'price_qar', decimals: 2 },
  BH: { currency: 'BHD', col: 'price_bhd', decimals: 3 },
  OM: { currency: 'OMR', col: 'price_omr', decimals: 3 },
} as const;

export type GccCountry = keyof typeof gccCountries;
export const gccCodes = Object.keys(gccCountries) as [GccCountry, ...GccCountry[]];

/** Round thousandths to the currency's smallest coin (2-decimal currencies: nearest 10). */
export function roundForCurrency(fils: number, country: GccCountry): number {
  const step = 10 ** (3 - gccCountries[country].decimals);
  return Math.round(fils / step) * step;
}

type PricedBook = { price: string; sale_price: string | null; [col: string]: unknown };

/**
 * Selling price of one copy in the country's currency, in thousandths. Same rule as the website:
 * the admin's own price for that country (and its sale price) when set, else the KWD price converted at the rate.
 */
export function countryUnitFils(b: PricedBook, country: GccCountry, rate: number): number {
  const kwdSale = toFils(b.sale_price);
  const kwdEffective = kwdSale > 0 && kwdSale < toFils(b.price) ? kwdSale : toFils(b.price);
  const c = gccCountries[country];
  if (!c.col) return kwdEffective;
  const own = toFils(b[c.col] as string | null);
  if (own > 0) {
    const ownSale = toFils(b[`sale_${c.col}`] as string | null);
    return ownSale > 0 && ownSale < own ? ownSale : own;
  }
  return roundForCurrency(Math.round(kwdEffective * rate), country);
}
