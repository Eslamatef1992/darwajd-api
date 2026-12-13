import { config } from '../config.js';
import { db } from '../db/index.js';
import { asLang } from '../lib/lang.js';
import { sendEmail, type EmailKind, type EmailVars } from './mailgun.js';

/**
 * Emails about one website order, in the language the order was placed in.
 * Never throws: an email problem must not undo a payment or a status change.
 */
export async function sendOrderEmail(orderId: number, kind: EmailKind, extra: EmailVars = {}) {
  try {
    const o = await db('orders').where({ id: orderId }).first();
    if (!o?.customer_email || o.channel !== 'web') return;
    const items = await db('order_items as i').leftJoin('books as b', 'b.id', 'i.book_id').where('i.order_id', orderId).select('i.title', 'b.title_en', 'i.quantity', 'i.line_total');
    const address = typeof o.shipping_address === 'string' ? JSON.parse(o.shipping_address) : o.shipping_address;
    const web = config.webUrl.replace(/\/$/, '');
    await sendEmail(
      o.customer_email,
      kind,
      {
        name: o.customer_name,
        order_number: o.number,
        amount: o.total,
        payment_method: o.payment_method ?? o.payment_source,
        address,
        items,
        subtotal: o.subtotal,
        discount: o.discount,
        delivery_fee: o.delivery_fee,
        total: o.total,
        order_url: o.customer_id && (await db('customers').where({ id: o.customer_id, is_guest: false }).first('id'))
          ? `${web}/account/orders/${o.number}`
          : `${web}/checkout/result?order=${o.number}${o.access_token ? `&token=${o.access_token}` : ''}`,
        ...extra,
      },
      asLang(o.lang),
    );
  } catch {
    /* sendEmail logs its own failures */
  }
}
