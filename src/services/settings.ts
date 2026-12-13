import { db } from '../db/index.js';

export interface StoreSettings {
  store_name: string;
  delivery_fee: string;
  free_shipping_threshold: string;
  whatsapp_number: string;
  instagram_url: string;
  default_low_stock_threshold: number;
  pos_cash_difference_threshold: string;
  pos_return_days: number;
  governorates: { name: string; areas: string[] }[];
  /** Delivery fee per governorate (KWD). Missing = delivery_fee. */
  governorate_fees: Record<string, string>;
  /** Delivery fee per area (KWD), keyed by the area's Arabic name. Wins over the governorate fee. */
  area_fees: Record<string, string>;
  /** Display-only conversion for GCC visitors: units of each currency per 1 KWD. Orders are charged in KWD. */
  currency_rates: Record<string, number>;
}

export const defaultSettings: StoreSettings = {
  store_name: 'دار وجد',
  delivery_fee: '1.000',
  free_shipping_threshold: '15.000',
  whatsapp_number: '',
  instagram_url: '',
  default_low_stock_threshold: 5,
  pos_cash_difference_threshold: '1.000',
  pos_return_days: 14,
  governorates: [
    { name: 'العاصمة', areas: [] },
    { name: 'حولي', areas: [] },
    { name: 'الفروانية', areas: [] },
    { name: 'الأحمدي', areas: [] },
    { name: 'الجهراء', areas: [] },
    { name: 'مبارك الكبير', areas: [] },
  ],
  governorate_fees: {},
  area_fees: {},
  currency_rates: { SAR: 12.2, AED: 11.95, QAR: 11.85, BHD: 1.225, OMR: 1.255 },
};

/**
 * mysql2 already decodes JSON columns, so a string setting (e.g. "1.000" or a URL) arrives as a plain string.
 * Only strings that still look like JSON text (object, array or quoted string) are parsed again.
 */
function parseValue(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{"]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export async function getSettings(): Promise<StoreSettings> {
  const rows = await db('settings').select('key', 'value');
  const out: Record<string, unknown> = { ...defaultSettings };
  for (const r of rows) out[r.key] = parseValue(r.value);
  return out as unknown as StoreSettings;
}

export async function saveSettings(patch: Partial<StoreSettings>) {
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in defaultSettings)) continue;
    await db('settings')
      .insert({ key, value: JSON.stringify(value), updated_at: db.fn.now() })
      .onConflict('key')
      .merge();
  }
  return getSettings();
}

/** Delivery fee in KWD for an address: the area's own fee, else its governorate's, else the default fee. */
export function deliveryFeeFor(s: StoreSettings, address?: { governorate?: string | null; area?: string | null } | null): string {
  const area = address?.area?.trim();
  const gov = address?.governorate?.trim();
  const areaFee = area ? s.area_fees?.[area] : undefined;
  if (areaFee !== undefined && areaFee !== null && String(areaFee) !== '') return String(areaFee);
  const govFee = gov ? s.governorate_fees?.[gov] : undefined;
  if (govFee !== undefined && govFee !== null && String(govFee) !== '') return String(govFee);
  return s.delivery_fee;
}
