# Dar Wajd API

Node.js + Express + MySQL backend for the Dar Wajd bookstore. This first version serves the **admin panel** and the **POS for book fairs**, and holds the **Tap Payments** and **Mailgun** integrations that the website will share.

- Node 20+, Express 5, TypeScript, Knex (migrations and queries), MySQL 8
- Money is KWD with 3 decimals: stored as `DECIMAL(10,3)`, calculated in integer fils (`src/lib/money.ts`)
- Times are stored in UTC; Kuwait is UTC+3 (the dashboard groups by Kuwait day)

## Run it locally

```bash
docker compose up -d          # MySQL 8.4 on :3306 (root / root)
cp .env.example .env          # then set DB_USER=root, DB_PASSWORD=root, SEED_ADMIN_PASSWORD
npm install
npm run migrate               # create tables
npm run seed                  # first admin user + the 4 shelves
npm run dev                   # http://localhost:4000/api/health
```

Tests need the same MySQL server. They create and wipe a separate `darwajd_test` database:

```bash
npm test
```

## Roles

| Role | Can use |
| --- | --- |
| `admin` | Everything, including settings, staff accounts, refunds, deleting records, voiding POS sales |
| `editor` | Dashboard, orders, customers, payments, coupons, books, authors, shelves, inventory |
| `sales` | POS only (sessions, selling, returns) and read-only book lookup |

## API overview

All admin routes are under `/api/admin` and need `Authorization: Bearer <token>` from `POST /api/auth/login`.

| Area | Routes |
| --- | --- |
| Auth | `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/forgot-password`, `POST /api/auth/reset-password`, `POST /api/auth/change-password` |
| Dashboard | `GET /dashboard` (today vs yesterday, web vs POS, orders by status, low stock, top sellers, 30-day sales) |
| Orders | `GET /orders` (filters: status, channel, payment method, dates, search), `GET /orders/counts`, `GET /orders/export.csv`, `GET /orders/:id`, `POST /orders/:id/status`, `POST /orders/:id/notes`, `POST /orders/:id/refund` |
| Payments | `GET /api/payments`, `POST /api/payments/:id/recheck`, `POST /api/payments/tap/webhook` (public) |
| Catalogue | `/books` (CRUD, `by-isbn/:isbn` for barcode scans), `/books/:id/stock` (adjust), `/books/:id/stock-movements`, `/authors`, `/categories` |
| Customers | `GET /customers`, `GET /customers/:id` |
| Coupons | `/coupons` CRUD with state (active, scheduled, expired, used up) |
| Settings | `GET/PUT /settings`, `GET /settings/integrations`, `POST /settings/integrations/mailgun/test` |
| Staff | `/users` CRUD (the last active admin cannot be removed or demoted) |
| Uploads | `POST /uploads/images` (JPG/PNG/WebP up to 5 MB, served from `/uploads`) |
| POS | `GET /pos/session/current`, `POST /pos/sessions`, `GET /pos/sessions/:id/summary`, `POST /pos/sessions/:id/close`, `POST /pos/sales`, `GET /pos/sales`, `GET /pos/sales/:id`, `GET /pos/sales/lookup/:number`, `POST /pos/sales/:id/void`, `POST /pos/sales/:id/return`, `GET /pos/customers?phone=` |

### Website (storefront) routes

Public routes are under `/api/store`. Customer accounts use their own tokens from `/api/store/auth/login` (signed with a different key, so they never work on the admin API).

| Area | Routes |
| --- | --- |
| Catalogue | `GET /settings`, `GET /home`, `GET /categories`, `GET /categories/:slug/authors`, `GET /books` (search, category, author(s), offers, in_stock, sort: newest, bestsellers, price_asc, price_desc, title, rating), `GET /books/:slug`, `GET/POST /books/:slug/reviews`, `POST /books/:slug/notify-me`, `GET /authors`, `GET /authors/:slug`, `POST /authors/:slug/follow`, `GET /search/suggest` |
| Cart and checkout | `POST /cart/quote` (database prices, stock, coupon, delivery), `POST /checkout` (creates the order, reserves stock, returns the Tap `payment_url` and a guest `access_token`), `GET /orders/:number?token=&tap_id=` (result page; re-checks the charge with Tap), `POST /orders/:number/pay` (retry) |
| Customer auth | `POST /auth/register`, `POST /auth/login`, `GET/PUT /auth/me`, `POST /auth/change-password`, `POST /auth/forgot-password`, `POST /auth/reset-password` |
| Account | `GET /account/orders` (tabs current, completed, cancelled), `GET /account/orders/:number`, `POST /account/orders/:number/cancel` (unpaid only), `/account/addresses` CRUD, `/account/favourites`, `/account/follows`, `/account/reviews` |
| Contact | `POST /contact` (request, publish, other; emails `MAIL_STAFF_TO`) |

Admin additions: `GET/PATCH /api/admin/reviews`, `GET/PATCH /api/admin/contact-messages`, `GET /api/admin/back-in-stock`.

Errors always look like `{ "error": { "code": "insufficient_stock", "message": "...", "details": ... } }`.

## How the POS works

- A POS sale is an order with `channel = 'pos'`, numbered `P-1xxxx`, with an `INV-1xxxx` invoice. Stock is shared with the website, so a book sold at a fair is gone online too.
- A cashier opens a session (fair name + opening cash float), sells, then closes with the counted cash. Expected cash = float + cash sales − cash refunds. The close result flags a difference larger than the `pos_cash_difference_threshold` setting.
- Card payments go through a separate K-Net terminal; the POS records the terminal reference. Split cash + card is supported.
- **Offline sales**: the POS device gives every sale a `client_id`. Re-sending the same sale returns the stored one (no duplicates). Sales sent with `offline: true` keep the price the cashier saw and are recorded even if stock went below zero; those orders get `stock_conflict = 1` for review.
- Returns refund what the customer paid for those copies (after line and order discounts), put the books back in stock, and count against the cashier's open session. Voiding a whole sale is admin-only and only while its session is open.

## Tap Payments

`src/services/tap.ts` wraps Tap API v2: `POST /v2/charges`, `GET /v2/charges/{id}`, `POST /v2/refunds`.

- Keys are entered by an admin in **Admin > Settings > Payments** (test `sk_test_…` and live `sk_live_…`, plus the mode).
  They are checked with Tap, stored AES-256-GCM encrypted in `integration_secrets` (key derived from `JWT_SECRET`), and never returned to the browser (only a masked hint).
  `TAP_SECRET_KEY` in `.env` is an optional fallback. If `JWT_SECRET` changes, the keys must be entered again.
- Checkout calls `startOnlinePayment(orderId, choice)`: KNET → `src_kw.knet`, card → `src_card`, Apple Pay / Google Pay → `src_all` (Tap's page shows the wallets enabled on the account).
- Tap returns the customer to `${WEB_URL}/checkout/result?order=…&tap_id=chg_…` and POSTs the charge to `${API_PUBLIC_URL}/api/payments/tap/webhook`.
  Neither is trusted: the charge is fetched again from Tap, and applying it twice changes nothing.
- Refunds (full or partial) go through `POST /v2/refunds` from the admin order page.

## Mailgun

`src/services/mailgun.ts` sends bilingual HTML emails built in `src/emails/render.ts` (no templates to upload).
Every email holds the whole message in Arabic and English: the recipient's language first, the other below.
The language is the one the customer uses on the website (`customers.lang`, `orders.lang`, sent by the site as `X-Lang`).
When `MAILGUN_API_KEY` is empty, emails are logged instead of sent (dev and tests).

| Email | Sent when |
| --- | --- |
| `welcome` | A customer signs up |
| `password-reset` | Customer or staff forgot password (link valid 1 hour) |
| `order-paid` | Tap confirms payment (order confirmation with items and totals) |
| `payment-failed` | Tap reports a failed or declined payment |
| `order-processing`, `order-shipped`, `order-delivered`, `order-cancelled`, `order-refunded` | Staff change a web order's status |
| `order-refunded` | A refund (full or partial) goes through Tap |
| `back-in-stock` | Stock goes from 0 to above 0 and someone asked to be notified |

Send samples to a real inbox: `npm run mail:test -- you@example.com [ar|en] [kind]`.

## Deploying

Not deployed yet. Domains (all A records to 187.124.162.239):

| Domain | Serves |
| --- | --- |
| `back.darwajd.com` | This API (Node on port 4000 behind nginx) |
| `admin.darwajd.com` | Admin panel and POS (static build of darwajd-admin) |
| `www.darwajd.com` | Website |

Production settings are in `.env.production.example`: CORS allows `www`, the apex and `admin`; Tap returns customers to `https://www.darwajd.com/checkout/result` and posts to `https://back.darwajd.com/api/payments/tap/webhook` (both sent with each charge); Mailgun reset links point to `https://admin.darwajd.com/reset-password`.

**The server already runs another website. Nothing here may change it.** Before deploying:

- Look at what is there first: `ls /etc/nginx/sites-enabled/ /etc/nginx/conf.d/`, `sudo nginx -T | grep server_name`, `sudo ss -ltnp` (ports in use), `pm2 ls` / `systemctl list-units --type=service`, and `mysql -e "show databases"`.
- Add **new** files only (for example `/etc/nginx/sites-available/back.darwajd.com`, symlinked into `sites-enabled`). Never edit or replace the existing site's file or the `default` server block, and don't add `default_server` to ours.
- Pick a free port for the API. If 4000 is taken, set `PORT` in `.env` and the `proxy_pass` port to the same free number.
- Use a new MySQL database and user (`darwajd`) with rights on that database only. Don't touch the existing site's databases or the root password.
- Run `sudo nginx -t` before `sudo systemctl reload nginx` (reload, not restart). Run certbot only for our names (`-d back.darwajd.com`), so the existing site's certificates stay as they are.
- Use a separate system user and folder (for example `/srv/darwajd`), and a separately named pm2 process (`darwajd-api`).

Steps on the server: install Node 22 and MySQL 8, create the `darwajd` database and user, copy `.env.production.example` to `.env` and fill in the secrets, run `npm ci && npm run build && npm run migrate && npm run seed`, then keep it running with `pm2 start npm --name darwajd-api -- start` (or a systemd unit). nginx for the API, with HTTPS from Let's Encrypt (`certbot --nginx -d back.darwajd.com`):

```nginx
server {
  server_name back.darwajd.com;
  client_max_body_size 6m;   # cover uploads are up to 5 MB
  location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

Keep `UPLOAD_DIR` on persistent storage and include it, with the database, in backups.
