import type { Knex } from 'knex';

const money = (t: Knex.CreateTableBuilder, name: string) => t.decimal(name, 10, 3).notNullable().defaultTo(0);

export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('admin_users', (t) => {
    t.increments('id');
    t.string('name', 120).notNullable();
    t.string('email', 190).notNullable().unique();
    t.string('password_hash', 120).notNullable();
    t.enu('role', ['admin', 'editor', 'sales']).notNullable().defaultTo('editor');
    t.boolean('is_active').notNullable().defaultTo(true);
    t.dateTime('last_login_at').nullable();
    t.timestamps(true, true);
  });

  await knex.schema.createTable('password_resets', (t) => {
    t.increments('id');
    t.integer('admin_user_id').unsigned().notNullable().references('admin_users.id').onDelete('CASCADE');
    t.string('token_hash', 64).notNullable().unique();
    t.dateTime('expires_at').notNullable();
    t.dateTime('used_at').nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('customers', (t) => {
    t.increments('id');
    t.string('name', 120).nullable();
    t.string('email', 190).nullable().index();
    t.string('phone', 20).nullable().index();
    t.boolean('is_guest').notNullable().defaultTo(true);
    t.string('password_hash', 120).nullable();
    t.timestamps(true, true);
  });

  await knex.schema.createTable('addresses', (t) => {
    t.increments('id');
    t.integer('customer_id').unsigned().notNullable().references('customers.id').onDelete('CASCADE');
    t.string('label', 60).nullable();
    t.string('governorate', 60).notNullable();
    t.string('area', 80).notNullable();
    t.string('block', 20).notNullable();
    t.string('street', 120).notNullable();
    t.string('avenue', 60).nullable();
    t.string('house', 40).notNullable();
    t.string('floor', 20).nullable();
    t.string('flat', 20).nullable();
    t.string('notes', 255).nullable();
    t.boolean('is_default').notNullable().defaultTo(false);
    t.timestamps(true, true);
  });

  await knex.schema.createTable('authors', (t) => {
    t.increments('id');
    t.string('name_ar', 160).notNullable();
    t.string('name_en', 160).nullable();
    t.string('slug', 190).notNullable().unique();
    t.text('bio').nullable();
    t.string('photo_url', 255).nullable();
    t.timestamps(true, true);
  });

  await knex.schema.createTable('categories', (t) => {
    t.increments('id');
    t.string('name_ar', 120).notNullable();
    t.string('name_en', 120).nullable();
    t.string('slug', 190).notNullable().unique();
    // One of the 4 shelf colour tokens: novels, poetry, self_development, english
    t.string('shelf_color', 30).notNullable().defaultTo('novels');
    t.string('banner_url', 255).nullable();
    t.integer('sort_order').notNullable().defaultTo(0);
    t.timestamps(true, true);
  });

  await knex.schema.createTable('books', (t) => {
    t.increments('id');
    t.string('title_ar', 255).notNullable();
    t.string('title_en', 255).nullable();
    t.string('slug', 190).notNullable().unique();
    t.integer('author_id').unsigned().nullable().references('authors.id').onDelete('SET NULL');
    t.integer('category_id').unsigned().nullable().references('categories.id').onDelete('SET NULL');
    t.string('isbn', 20).nullable().unique();
    money(t, 'price');
    t.decimal('sale_price', 10, 3).nullable();
    t.integer('stock').notNullable().defaultTo(0);
    t.integer('low_stock_threshold').notNullable().defaultTo(5);
    t.string('cover_url', 255).nullable();
    t.string('format', 40).nullable();
    t.integer('pages').nullable();
    t.text('description').nullable();
    t.enu('status', ['draft', 'published']).notNullable().defaultTo('draft');
    t.timestamps(true, true);
    t.index(['status']);
  });

  await knex.schema.createTable('stock_movements', (t) => {
    t.increments('id');
    t.integer('book_id').unsigned().notNullable().references('books.id').onDelete('CASCADE');
    t.integer('change').notNullable();
    t.integer('stock_after').notNullable();
    t.enu('reason', ['adjustment', 'restock', 'damaged', 'web_order', 'order_cancel', 'pos_sale', 'pos_void', 'pos_return']).notNullable();
    t.string('note', 255).nullable();
    t.integer('order_id').unsigned().nullable();
    t.integer('admin_user_id').unsigned().nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.index(['book_id', 'created_at']);
  });

  await knex.schema.createTable('coupons', (t) => {
    t.increments('id');
    t.string('code', 40).notNullable().unique();
    t.enu('type', ['percent', 'fixed']).notNullable();
    money(t, 'value');
    money(t, 'min_order');
    t.integer('usage_limit').nullable();
    t.integer('used_count').notNullable().defaultTo(0);
    t.dateTime('starts_at').nullable();
    t.dateTime('ends_at').nullable();
    t.boolean('is_active').notNullable().defaultTo(true);
    t.timestamps(true, true);
  });

  await knex.schema.createTable('pos_sessions', (t) => {
    t.increments('id');
    t.integer('admin_user_id').unsigned().notNullable().references('admin_users.id');
    t.string('location', 160).notNullable();
    money(t, 'opening_float');
    t.enu('status', ['open', 'closed']).notNullable().defaultTo('open');
    t.dateTime('opened_at').notNullable();
    t.dateTime('closed_at').nullable();
    t.decimal('expected_cash', 10, 3).nullable();
    t.decimal('counted_cash', 10, 3).nullable();
    t.decimal('card_total', 10, 3).nullable();
    t.decimal('difference', 10, 3).nullable();
    t.string('notes', 500).nullable();
    t.index(['admin_user_id', 'status']);
  });

  await knex.schema.createTable('orders', (t) => {
    t.increments('id');
    t.string('number', 20).nullable().unique();
    t.string('invoice_number', 20).nullable().unique();
    t.enu('channel', ['web', 'pos']).notNullable().defaultTo('web');
    t.integer('customer_id').unsigned().nullable().references('customers.id').onDelete('SET NULL');
    t.string('customer_name', 120).nullable();
    t.string('customer_phone', 20).nullable();
    t.string('customer_email', 190).nullable();
    t.json('shipping_address').nullable();
    t.enu('status', ['pending_payment', 'payment_failed', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded']).notNullable().defaultTo('pending_payment');
    t.enu('payment_status', ['pending', 'paid', 'failed', 'refunded', 'partially_refunded']).notNullable().defaultTo('pending');
    t.string('payment_method', 30).nullable();
    money(t, 'subtotal');
    money(t, 'discount');
    money(t, 'delivery_fee');
    money(t, 'total');
    money(t, 'refunded_total');
    t.string('coupon_code', 40).nullable();
    t.string('notes', 500).nullable();
    t.integer('pos_session_id').unsigned().nullable().references('pos_sessions.id');
    // Idempotency key generated by the POS device, so a sale synced twice is stored once.
    t.string('pos_client_id', 64).nullable().unique();
    t.boolean('stock_conflict').notNullable().defaultTo(false);
    t.integer('created_by_admin_id').unsigned().nullable();
    t.timestamps(true, true);
    t.index(['status', 'created_at']);
    t.index(['channel', 'created_at']);
  });

  await knex.schema.createTable('order_items', (t) => {
    t.increments('id');
    t.integer('order_id').unsigned().notNullable().references('orders.id').onDelete('CASCADE');
    t.integer('book_id').unsigned().nullable().references('books.id').onDelete('SET NULL');
    t.string('title', 255).notNullable();
    money(t, 'unit_price');
    t.integer('quantity').notNullable();
    money(t, 'line_discount');
    money(t, 'line_total');
    t.integer('returned_quantity').notNullable().defaultTo(0);
  });

  await knex.schema.createTable('order_events', (t) => {
    t.increments('id');
    t.integer('order_id').unsigned().notNullable().references('orders.id').onDelete('CASCADE');
    t.string('type', 40).notNullable();
    t.string('from_status', 30).nullable();
    t.string('to_status', 30).nullable();
    t.string('note', 500).nullable();
    t.integer('admin_user_id').unsigned().nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('payments', (t) => {
    t.increments('id');
    t.integer('order_id').unsigned().notNullable().references('orders.id').onDelete('CASCADE');
    t.enu('provider', ['upayments', 'cash', 'card_terminal']).notNullable();
    t.string('method', 30).nullable();
    money(t, 'amount');
    t.decimal('cash_given', 10, 3).nullable();
    t.enu('status', ['pending', 'captured', 'failed', 'refunded']).notNullable().defaultTo('pending');
    t.string('track_id', 80).nullable().index();
    t.string('payment_id', 80).nullable();
    t.string('reference', 120).nullable();
    t.string('refund_order_id', 80).nullable();
    t.json('raw').nullable();
    t.timestamps(true, true);
  });

  await knex.schema.createTable('refunds', (t) => {
    t.increments('id');
    t.integer('order_id').unsigned().notNullable().references('orders.id').onDelete('CASCADE');
    t.enu('method', ['upayments', 'cash', 'card_terminal']).notNullable();
    money(t, 'amount');
    t.string('reason', 255).nullable();
    t.enu('status', ['pending', 'done', 'failed']).notNullable().defaultTo('done');
    t.string('provider_ref', 120).nullable();
    t.json('raw').nullable();
    t.integer('pos_session_id').unsigned().nullable();
    t.integer('admin_user_id').unsigned().nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('settings', (t) => {
    t.string('key', 80).primary();
    t.json('value').notNullable();
    t.timestamp('updated_at').defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  for (const table of [
    'settings', 'refunds', 'payments', 'order_events', 'order_items', 'orders', 'pos_sessions',
    'coupons', 'stock_movements', 'books', 'categories', 'authors', 'addresses', 'customers',
    'password_resets', 'admin_users',
  ]) {
    await knex.schema.dropTableIfExists(table);
  }
}
