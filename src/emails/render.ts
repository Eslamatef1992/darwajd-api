import { config } from '../config.js';
import type { Lang } from '../lib/lang.js';

/**
 * Bilingual emails. Every email holds the full message in both Arabic and English:
 * the customer's language comes first, the other language follows below a divider.
 * HTML is built here (no templates to upload to Mailgun), with inline styles for mail clients.
 */
export type EmailKind =
  | 'welcome'
  | 'password-reset'
  | 'order-paid'
  | 'payment-failed'
  | 'order-processing'
  | 'order-shipped'
  | 'order-delivered'
  | 'order-cancelled'
  | 'order-refunded'
  | 'back-in-stock'
  | 'review-reward';

export interface EmailItem {
  title: string;
  title_en?: string | null;
  quantity: number;
  line_total?: string | number;
}

export interface EmailCoupon {
  code: string;
  type: 'percent' | 'fixed';
  value: string | number;
  min_order?: string | number | null;
  tiers?: { min_order: string | number; value: string | number }[] | null;
  ends_at?: string | Date | null;
}

export type EmailVars = {
  /** Welcome email: the new-customer coupon. */
  coupon?: EmailCoupon | null;
  name?: string | null;
  order_number?: string;
  amount?: string | number;
  payment_method?: string | null;
  address?: Record<string, unknown> | null;
  items?: EmailItem[];
  subtotal?: string | number;
  discount?: string | number;
  delivery_fee?: string | number;
  total?: string | number;
  book_title?: string;
  book_title_en?: string | null;
  author_name?: string | null;
  author_name_en?: string | null;
  cover_url?: string | null;
  note?: string | null;
  [key: string]: unknown;
};

const C = { navy: '#111a2b', blue: '#37558b', cream: '#ffe7ab', paper: '#f9f7f3', line: '#e8e2d6', ink: '#1a1714', muted: '#6f675c', red: '#8f2a1f' };

const esc = (v: unknown) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const money = (v: unknown, lang: Lang) => {
  const n = Number(v ?? 0).toFixed(3);
  return lang === 'ar' ? `⁧${n} د.ك⁩` : `KWD ${n}`;
};

const methodNames: Record<string, [string, string]> = {
  knet: ['كي نت', 'KNET'],
  cc: ['بطاقة ائتمان', 'Credit card'],
  'apple-pay': ['Apple Pay', 'Apple Pay'],
  'google-pay': ['Google Pay', 'Google Pay'],
  'samsung-pay': ['Samsung Pay', 'Samsung Pay'],
};
export const methodName = (m: string | null | undefined, lang: Lang) => (m ? (methodNames[m]?.[lang === 'ar' ? 0 : 1] ?? m) : '');

export function addressLine(a: Record<string, unknown> | null | undefined, lang: Lang): string {
  if (!a) return '';
  const ar = lang === 'ar';
  return [
    a.governorate,
    a.area,
    a.block && `${ar ? 'قطعة' : 'Block'} ${a.block}`,
    a.street && `${ar ? 'شارع' : 'Street'} ${a.street}`,
    a.avenue && `${ar ? 'جادة' : 'Avenue'} ${a.avenue}`,
    a.house && `${ar ? 'منزل' : 'House'} ${a.house}`,
  ]
    .filter(Boolean)
    .join(ar ? '، ' : ', ');
}

interface Copy {
  subject: string;
  heading: string;
  body: string[];
  button?: { label: string; url: string };
  note?: string;
  showItems?: boolean;
  showTotals?: boolean;
  showAddress?: boolean;
  /** A coupon code shown in a dashed box. */
  code?: string;
}

const off = (c: Pick<EmailCoupon, 'type'>, v: string | number, lang: Lang) => (c.type === 'percent' ? `${Number(v)}%` : money(v, lang));

/** Welcome-gift lines: the discount (or its spend tiers), minimum order and end date. */
function couponLines(c: EmailCoupon, lang: Lang, forWhat: 'first' | 'next' = 'first'): string[] {
  const ar = lang === 'ar';
  const lines: string[] = [];
  const gift = forWhat === 'first' ? (ar ? 'هديتك للطلب الأول' : 'A gift for your first order') : (ar ? 'هديتك لطلبك القادم' : 'A gift for your next order');
  if (c.tiers?.length) {
    lines.push(ar ? `${gift}: كود خصم يزيد كلما زادت قيمة طلبك:` : `${gift}: a discount that grows with your order:`);
    lines.push(c.tiers.map((t) => (ar ? `خصم ${off(c, t.value, lang)} عند طلب من ${money(t.min_order, lang)}` : `${off(c, t.value, lang)} off from ${money(t.min_order, lang)}`)).join(ar ? ' · ' : ' · '));
  } else {
    const min = Number(c.min_order ?? 0) > 0 ? (ar ? ` عند طلب من ${money(c.min_order, lang)}` : ` on orders from ${money(c.min_order, lang)}`) : '';
    lines.push(ar ? `${gift}: خصم ${off(c, c.value, lang)}${min}. استخدم الكود عند الدفع وأنت مسجّل الدخول.` : `${gift}: ${off(c, c.value, lang)} off${min}. Use the code at checkout while signed in.`);
  }
  if (c.tiers?.length) lines.push(ar ? 'استخدم الكود عند الدفع وأنت مسجّل الدخول.' : 'Use the code at checkout while signed in.');
  if (c.ends_at) {
    const d = new Date(c.ends_at).toISOString().slice(0, 10);
    lines.push(ar ? `صالح حتى \u2066${d}\u2069.` : `Valid until ${d}.`);
  }
  return lines;
}

/** The words of each email, per language. Values are escaped where they are put into HTML. */
function copy(kind: EmailKind, v: EmailVars, lang: Lang, urls: Record<string, string>): Copy {
  const ar = lang === 'ar';
  const n = v.order_number ?? '';
  const name = v.name?.trim() || (ar ? 'قارئنا العزيز' : 'there');
  const hi = ar ? `أهلاً ${name}،` : `Hi ${name},`;
  const track = urls.order_url ? { label: ar ? 'تتبّع طلبك' : 'Track your order', url: urls.order_url } : undefined;
  switch (kind) {
    case 'welcome':
      return {
        subject: ar ? 'أهلاً بك في دار وجد' : 'Welcome to Dar Wajd',
        heading: ar ? 'أهلاً بك في دار وجد' : 'Welcome to Dar Wajd',
        body: [
          hi,
          ar
            ? 'سعداء بانضمامك إلينا. من حسابك تتابع طلباتك، وتحفظ عناوينك، وتصلك أخبار إصداراتنا الجديدة أولاً بأول.'
            : "We're glad you joined us. From your account you can track your orders, save your addresses and hear about our new releases first.",
        ],
        ...(v.coupon ? { body: [hi, ar ? 'سعداء بانضمامك إلينا. من حسابك تتابع طلباتك، وتحفظ عناوينك، وتصلك أخبار إصداراتنا الجديدة أولاً بأول.' : "We're glad you joined us. From your account you can track your orders, save your addresses and hear about our new releases first.", ...couponLines(v.coupon, lang)], code: v.coupon.code } : {}),
        button: { label: ar ? 'تصفّح الكتب' : 'Browse books', url: urls.books_url },
      };
    case 'review-reward': {
      const book = ar ? v.book_title : v.book_title_en || v.book_title;
      return {
        subject: ar ? 'شكراً على رأيك، وهذه هديتك' : 'Thanks for your review, here is a gift',
        heading: ar ? 'شكراً على رأيك' : 'Thanks for your review',
        body: [
          hi,
          ar ? `شكراً لأنك شاركت رأيك${book ? ` في «${book}»` : ''}. آراء القرّاء تساعد غيرهم على اختيار كتابهم القادم.` : `Thank you for sharing your thoughts${book ? ` on "${book}"` : ''}. Readers' reviews help others choose their next book.`,
          ...(v.coupon ? couponLines(v.coupon, lang, 'next') : []),
        ],
        code: v.coupon?.code,
        button: { label: ar ? 'تصفّح الكتب' : 'Browse books', url: urls.books_url },
      };
    }
    case 'password-reset':
      return {
        subject: ar ? 'إعادة تعيين كلمة المرور' : 'Reset your password',
        heading: ar ? 'إعادة تعيين كلمة المرور' : 'Reset your password',
        body: [
          hi,
          ar
            ? 'وصلنا طلب لإعادة تعيين كلمة المرور لحسابك. اضغط الزر لاختيار كلمة مرور جديدة. الرابط صالح لمدة ساعة واحدة.'
            : 'We received a request to reset the password for your account. Use the button to choose a new one. The link works for one hour.',
        ],
        button: { label: ar ? 'تعيين كلمة مرور جديدة' : 'Set a new password', url: urls.reset_url },
        note: ar ? 'إذا لم تطلب ذلك فتجاهل هذه الرسالة، ولن يتغيّر شيء في حسابك.' : "If you didn't ask for this, ignore this email and nothing will change.",
      };
    case 'order-paid':
      return {
        subject: ar ? `تم تأكيد طلبك ${n}` : `Order ${n} confirmed`,
        heading: ar ? 'شكراً لطلبك!' : 'Thank you for your order!',
        body: [
          hi,
          ar
            ? `استلمنا الدفع (${methodName(v.payment_method, lang)}) وطلبك ${n} قيد التجهيز الآن. سنرسل لك رسالة عند خروجه للتوصيل.`
            : `We received your payment (${methodName(v.payment_method, lang)}) and order ${n} is being prepared. We'll email you when it's out for delivery.`,
        ],
        showItems: true,
        showTotals: true,
        showAddress: true,
        button: track,
      };
    case 'payment-failed':
      return {
        subject: ar ? `لم تكتمل عملية الدفع للطلب ${n}` : `Payment for order ${n} didn't go through`,
        heading: ar ? 'لم تكتمل عملية الدفع' : "Your payment didn't go through",
        body: [
          hi,
          ar
            ? `لم تكتمل عملية الدفع${v.payment_method ? ` عبر ${methodName(v.payment_method, lang)}` : ''} بمبلغ ${money(v.amount, lang)} للطلب ${n}، ولم يُخصم أي مبلغ من حسابك.`
            : `Your${v.payment_method ? ` ${methodName(v.payment_method, lang)}` : ''} payment of ${money(v.amount, lang)} for order ${n} was not completed, and you were not charged.`,
          ar ? 'يمكنك إعادة المحاولة من الزر أدناه، أو اختيار وسيلة دفع أخرى.' : 'You can try again with the button below, or choose another payment method.',
        ],
        button: urls.retry_url ? { label: ar ? 'إعادة المحاولة' : 'Try again', url: urls.retry_url } : undefined,
      };
    case 'order-processing':
      return {
        subject: ar ? `نجهّز طلبك ${n}` : `We're preparing order ${n}`,
        heading: ar ? 'نجهّز طلبك الآن' : "We're preparing your order",
        body: [hi, ar ? `بدأنا تجهيز طلبك ${n}، وسنرسل لك رسالة عند خروجه للتوصيل.` : `We've started preparing order ${n}. We'll email you when it's out for delivery.`],
        showItems: true,
        button: track,
      };
    case 'order-shipped':
      return {
        subject: ar ? `طلبك ${n} في الطريق` : `Order ${n} is on its way`,
        heading: ar ? 'طلبك في الطريق إليك' : 'Your order is on its way',
        body: [
          hi,
          ar ? `خرج طلبك ${n} للتوصيل، ويصلك خلال ١-٢ يوم عمل.` : `Order ${n} is out for delivery and should reach you within 1-2 working days.`,
        ],
        showItems: true,
        showAddress: true,
        button: track,
      };
    case 'order-delivered':
      return {
        subject: ar ? `تم توصيل طلبك ${n}` : `Order ${n} delivered`,
        heading: ar ? 'وصل طلبك، قراءة ممتعة!' : 'Delivered. Happy reading!',
        body: [
          hi,
          ar ? `تم توصيل طلبك ${n}. نتمنى أن تستمتع بكتبك.` : `Order ${n} has been delivered. We hope you enjoy your books.`,
          ar
            ? 'اكتب رأيك في كتاب اشتريته، وأول مراجعة لك تمنحك خصم 5% على طلبك القادم.'
            : 'Review a book you bought: your first review earns you 5% off your next order.',
        ],
        button: track && { ...track, label: ar ? 'اكتب رأيك' : 'Write a review' },
      };
    case 'order-cancelled':
      return {
        subject: ar ? `تم إلغاء طلبك ${n}` : `Order ${n} cancelled`,
        heading: ar ? 'تم إلغاء طلبك' : 'Your order was cancelled',
        body: [
          hi,
          ar
            ? `تم إلغاء طلبك ${n}. إذا كنت قد دفعت، فسيُعاد المبلغ إلى وسيلة الدفع نفسها وسنرسل لك رسالة بذلك.`
            : `Order ${n} has been cancelled. If you already paid, the money goes back to the same payment method and we'll email you when it's refunded.`,
          ...(v.note ? [ar ? `ملاحظة: ${v.note}` : `Note: ${v.note}`] : []),
        ],
        button: track && { ...track, label: ar ? 'تفاصيل الطلب' : 'Order details' },
      };
    case 'order-refunded':
      return {
        subject: ar ? `استرداد مبلغ للطلب ${n}` : `Refund for order ${n}`,
        heading: ar ? 'أعدنا المبلغ إليك' : "We've refunded you",
        body: [
          hi,
          ar
            ? `أعدنا ${money(v.amount, lang)} من طلبك ${n} إلى وسيلة الدفع التي استخدمتها. قد يستغرق ظهور المبلغ في حسابك من ٣ إلى ١٠ أيام عمل حسب البنك.`
            : `We refunded ${money(v.amount, lang)} from order ${n} to the payment method you used. It can take 3 to 10 working days to show, depending on your bank.`,
        ],
        button: track && { ...track, label: ar ? 'تفاصيل الطلب' : 'Order details' },
      };
    case 'back-in-stock': {
      const title = ar ? v.book_title : v.book_title_en || v.book_title;
      const author = ar ? v.author_name : v.author_name_en || v.author_name;
      return {
        subject: ar ? `عاد إلى الرف: ${title}` : `Back on the shelf: ${title}`,
        heading: ar ? 'عاد الكتاب إلى الرف' : "It's back on the shelf",
        body: [
          ar
            ? `«${title}»${author ? ` لـ${author}` : ''} متوفر الآن من جديد. الكميات محدودة، فاطلبه قبل أن ينفد.`
            : `"${title}"${author ? ` by ${author}` : ''} is available again. Copies are limited, so order before it sells out.`,
        ],
        button: { label: ar ? 'اطلب الكتاب' : 'Get the book', url: urls.book_url },
        note: ar ? 'وصلتك هذه الرسالة لأنك طلبت إشعارك عند توفر الكتاب.' : 'You got this email because you asked to be told when this book was available.',
      };
    }
  }
}

function section(c: Copy, v: EmailVars, lang: Lang): string {
  const ar = lang === 'ar';
  const dir = ar ? 'rtl' : 'ltr';
  const align = ar ? 'right' : 'left';
  const font = ar ? "Tahoma, 'Segoe UI', Arial, sans-serif" : "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const p = (t: string) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.8;color:${C.ink};">${esc(t)}</p>`;
  let html = `<div dir="${dir}" lang="${lang}" style="text-align:${align};font-family:${font};">`;
  html += `<h1 style="margin:0 0 18px;font-size:24px;line-height:1.4;color:${C.navy};font-weight:700;">${esc(c.heading)}</h1>`;
  html += c.body.map(p).join('');
  if (c.code) {
    html += `<div style="margin:4px 0 18px;padding:14px;border:2px dashed ${C.blue};border-radius:12px;background:${C.paper};text-align:center;font-family:'Courier New',monospace;font-size:24px;font-weight:700;letter-spacing:3px;color:${C.navy};" dir="ltr">${esc(c.code)}</div>`;
  }

  if (c.showItems && v.items?.length) {
    html += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:8px 0 16px;border-top:1px solid ${C.line};">`;
    for (const i of v.items) {
      const t = ar ? i.title : i.title_en || i.title;
      html += `<tr><td style="padding:10px 0;border-bottom:1px solid ${C.line};font-size:14px;color:${C.ink};text-align:${align};">${esc(t)} <span style="color:${C.muted};">× ${esc(i.quantity)}</span></td>`;
      html += `<td style="padding:10px 0;border-bottom:1px solid ${C.line};font-size:14px;color:${C.ink};text-align:${ar ? 'left' : 'right'};white-space:nowrap;">${i.line_total != null ? esc(money(i.line_total, lang)) : ''}</td></tr>`;
    }
    if (c.showTotals) {
      const row = (label: string, val: unknown, bold = false) =>
        `<tr><td style="padding:6px 0;font-size:14px;color:${bold ? C.ink : C.muted};${bold ? 'font-weight:700;' : ''}text-align:${align};">${esc(label)}</td><td style="padding:6px 0;font-size:${bold ? 16 : 14}px;color:${C.ink};${bold ? 'font-weight:700;' : ''}text-align:${ar ? 'left' : 'right'};white-space:nowrap;">${esc(money(val, lang))}</td></tr>`;
      html += row(ar ? 'المجموع الفرعي' : 'Subtotal', v.subtotal);
      if (Number(v.discount ?? 0) > 0) html += row(ar ? 'الخصم' : 'Discount', -Number(v.discount));
      html += row(ar ? 'التوصيل' : 'Delivery', v.delivery_fee);
      html += row(ar ? 'الإجمالي' : 'Total', v.total, true);
    }
    html += `</table>`;
  }
  if (c.showAddress && v.address) {
    html += `<p style="margin:0 0 16px;font-size:14px;line-height:1.7;color:${C.muted};"><b style="color:${C.ink};">${ar ? 'عنوان التوصيل:' : 'Delivery address:'}</b> ${esc(addressLine(v.address, lang))}</p>`;
  }
  if (c.button?.url) {
    html += `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 18px;${ar ? 'margin-left:auto;' : ''}"><tr><td style="border-radius:999px;background:${C.blue};">`;
    html += `<a href="${esc(c.button.url)}" style="display:inline-block;padding:13px 30px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;font-family:${font};">${esc(c.button.label)}</a></td></tr></table>`;
  }
  if (c.note) html += `<p style="margin:0;font-size:12px;line-height:1.7;color:${C.muted};">${esc(c.note)}</p>`;
  return html + '</div>';
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderEmail(kind: EmailKind, vars: EmailVars, lang: Lang): RenderedEmail {
  const urls = { books_url: `${config.webUrl.replace(/\/$/, '')}/books`, ...vars } as unknown as Record<string, string>;
  const other: Lang = lang === 'ar' ? 'en' : 'ar';
  const first = copy(kind, vars, lang, urls);
  const second = copy(kind, vars, other, urls);
  const web = config.webUrl.replace(/\/$/, '');
  const logo = config.mailgun.logoUrl || `${web}/logo-wajd.png`;
  const wa = config.mailgun.supportWhatsapp.replace(/[^0-9]/g, '');
  const footerAr = `دار وجد للنشر والتوزيع · الكويت${wa.length > 4 ? ` · <a href="https://wa.me/${wa}" style="color:${C.cream};">واتساب</a>` : ''}`;
  const footerEn = `Dar Wajd Publishing &amp; Distribution · Kuwait${wa.length > 4 ? ` · <a href="https://wa.me/${wa}" style="color:${C.cream};">WhatsApp</a>` : ''}`;

  const html = `<!DOCTYPE html>
<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(first.subject)}</title></head>
<body style="margin:0;padding:0;background:${C.paper};">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(first.heading)} · ${esc(second.heading)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.paper};"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid ${C.line};">
<tr><td align="center" style="background:${C.navy};padding:22px;"><a href="${esc(web)}"><img src="${esc(logo)}" width="58" alt="Dar Wajd · دار وجد" style="display:block;border:0;width:58px;height:auto;"></a></td></tr>
<tr><td style="padding:32px 28px 8px;">${section(first, vars, lang)}</td></tr>
<tr><td style="padding:0 28px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="border-top:1px dashed ${C.line};font-size:0;line-height:0;padding-top:20px;">&nbsp;</td></tr></table></td></tr>
<tr><td style="padding:4px 28px 24px;">${section(second, vars, other)}</td></tr>
<tr><td align="center" style="background:${C.navy};padding:18px 20px;font-family:Tahoma,Arial,sans-serif;font-size:12px;line-height:1.8;color:#c9c3b6;">
<div dir="rtl">${footerAr}</div><div dir="ltr">${footerEn}</div>
<div><a href="${esc(web)}" style="color:${C.cream};text-decoration:none;">${esc(web.replace(/^https?:\/\//, ''))}</a></div>
</td></tr></table></td></tr></table></body></html>`;

  const textOf = (c: Copy) => [c.heading, '', ...c.body, ...(c.code ? ['', c.code] : []), ...(c.button?.url ? ['', `${c.button.label}: ${c.button.url}`] : []), ...(c.note ? ['', c.note] : [])].join('\n');
  return {
    subject: `${first.subject} | ${second.subject}`,
    html,
    text: `${textOf(first)}\n\n— — —\n\n${textOf(second)}\n\n${web}`,
  };
}
