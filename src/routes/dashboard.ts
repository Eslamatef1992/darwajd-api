import { Router } from 'express';
import { db } from '../db/index.js';
import { fromFils, toFils } from '../lib/money.js';
import { requireRole } from '../middleware/auth.js';

export const dashboardRouter = Router();

const PAID = ['paid', 'processing', 'shipped', 'delivered'];

/** Kuwait is UTC+3 all year (no DST); "today" is the Kuwait calendar day. */
function kuwaitDayStartUtc(daysAgo = 0): Date {
  const now = new Date(Date.now() + 3 * 3600 * 1000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo));
  return new Date(d.getTime() - 3 * 3600 * 1000);
}

dashboardRouter.get('/', requireRole('editor'), async (_req, res) => {
  const today = kuwaitDayStartUtc(0);
  const yesterday = kuwaitDayStartUtc(1);
  const days30 = kuwaitDayStartUtc(29);

  const sumSales = (from: Date, to?: Date) => {
    const q = db('orders').whereIn('status', PAID).where('created_at', '>=', from);
    if (to) q.where('created_at', '<', to);
    // POS sales abroad are in their own currency: totals are converted to KWD (total / fx_rate).
    return q.select('channel').select(db.raw('round(sum(total / fx_rate), 3) as total')).count({ n: '*' }).groupBy('channel');
  };

  const [todayRows, yesterdayRows, byStatus, lowStock, topSellers, recent, daily] = await Promise.all([
    sumSales(today),
    sumSales(yesterday, today),
    db('orders').where('channel', 'web').select('status').count({ n: '*' }).groupBy('status'),
    db('books').whereRaw('stock <= low_stock_threshold').where('status', 'published').orderBy('stock').limit(8)
      .select('id', 'title_ar', 'stock', 'low_stock_threshold', 'cover_url'),
    db('order_items as i').join('orders as o', 'o.id', 'i.order_id').whereIn('o.status', PAID).where('o.created_at', '>=', days30)
      .select('i.book_id', 'i.title').sum({ quantity: 'i.quantity' }).select(db.raw('round(sum(i.line_total / o.fx_rate), 3) as revenue')).groupBy('i.book_id', 'i.title')
      .orderBy('quantity', 'desc').limit(5),
    db('orders').orderBy('id', 'desc').limit(8).select('id', 'number', 'channel', 'status', 'total', 'currency', 'customer_name', 'created_at'),
    db('orders').whereIn('status', PAID).where('created_at', '>=', days30)
      .select(db.raw("date(convert_tz(created_at, '+00:00', '+03:00')) as day")).select(db.raw('round(sum(total / fx_rate), 3) as total')).groupByRaw('day').orderBy('day'),
  ]);

  const split = (rows: { channel: string; total: string; n: number }[]) => {
    const web = rows.find((r) => r.channel === 'web');
    const pos = rows.find((r) => r.channel === 'pos');
    const w = toFils(web?.total), p = toFils(pos?.total);
    return { total: fromFils(w + p), web: fromFils(w), pos: fromFils(p), orders: Number(web?.n ?? 0) + Number(pos?.n ?? 0) };
  };

  res.json({
    today: split(todayRows as never),
    yesterday: split(yesterdayRows as never),
    orders_by_status: Object.fromEntries((byStatus as { status: string; n: number }[]).map((r) => [r.status, Number(r.n)])),
    low_stock: lowStock,
    top_sellers: topSellers.map((t) => ({ ...t, quantity: Number(t.quantity), revenue: fromFils(toFils((t as { revenue?: string }).revenue)) })),
    recent_orders: recent,
    daily_sales: (daily as unknown as { day: string | Date; total: string }[]).map((d) => ({
      day: typeof d.day === 'string' ? d.day : d.day.toISOString().slice(0, 10),
      total: fromFils(toFils(d.total)),
    })),
  });
});
