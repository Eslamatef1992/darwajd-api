import type { Trx } from '../db/index.js';
import { badRequest, notFound } from '../lib/errors.js';

export type StockReason =
  | 'adjustment' | 'restock' | 'damaged' | 'web_order' | 'order_cancel' | 'pos_sale' | 'pos_void' | 'pos_return';

/**
 * Change a book's stock inside a transaction and record the movement.
 * The row is locked (FOR UPDATE) so concurrent web and POS sales cannot oversell.
 * allowNegative is used for offline POS sales that already happened physically.
 */
export async function moveStock(
  trx: Trx,
  opts: { bookId: number; change: number; reason: StockReason; note?: string | null; orderId?: number | null; adminUserId?: number | null; allowNegative?: boolean },
): Promise<{ stockAfter: number; wentNegative: boolean; wasZero: boolean }> {
  const book = await trx('books').where({ id: opts.bookId }).forUpdate().first('id', 'stock', 'title_ar');
  if (!book) throw notFound('Book');
  const stockAfter = book.stock + opts.change;
  if (stockAfter < 0 && !opts.allowNegative) {
    throw badRequest('insufficient_stock', `Not enough stock for "${book.title_ar}"`, {
      bookId: book.id,
      available: book.stock,
    });
  }
  await trx('books').where({ id: book.id }).update({ stock: stockAfter, updated_at: trx.fn.now() });
  await trx('stock_movements').insert({
    book_id: book.id,
    change: opts.change,
    stock_after: stockAfter,
    reason: opts.reason,
    note: opts.note ?? null,
    order_id: opts.orderId ?? null,
    admin_user_id: opts.adminUserId ?? null,
  });
  return { stockAfter, wentNegative: stockAfter < 0, wasZero: book.stock <= 0 };
}
