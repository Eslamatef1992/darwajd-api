import type { Knex } from 'knex';

/** Tables used by the customer website: accounts, reviews, favourites, follows, notify-me and contact. */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('orders', (t) => {
    // Lets a guest see their own order result and retry payment without an account.
    t.string('access_token', 64).nullable();
    t.string('payment_source', 30).nullable();
  });

  await knex.schema.createTable('customer_password_resets', (t) => {
    t.increments('id');
    t.integer('customer_id').unsigned().notNullable().references('customers.id').onDelete('CASCADE');
    t.string('token_hash', 64).notNullable().unique();
    t.dateTime('expires_at').notNullable();
    t.dateTime('used_at').nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
  });

  await knex.schema.createTable('reviews', (t) => {
    t.increments('id');
    t.integer('book_id').unsigned().notNullable().references('books.id').onDelete('CASCADE');
    t.integer('customer_id').unsigned().nullable().references('customers.id').onDelete('SET NULL');
    t.string('name', 120).notNullable();
    t.tinyint('rating').unsigned().notNullable();
    t.text('body').nullable();
    t.enu('status', ['approved', 'hidden']).notNullable().defaultTo('approved');
    t.timestamps(true, true);
    t.index(['book_id', 'status']);
  });

  await knex.schema.createTable('favourites', (t) => {
    t.increments('id');
    t.integer('customer_id').unsigned().notNullable().references('customers.id').onDelete('CASCADE');
    t.integer('book_id').unsigned().notNullable().references('books.id').onDelete('CASCADE');
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.unique(['customer_id', 'book_id']);
  });

  await knex.schema.createTable('author_follows', (t) => {
    t.increments('id');
    t.integer('author_id').unsigned().notNullable().references('authors.id').onDelete('CASCADE');
    t.integer('customer_id').unsigned().nullable().references('customers.id').onDelete('CASCADE');
    t.string('email', 190).notNullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.unique(['author_id', 'email']);
  });

  await knex.schema.createTable('back_in_stock_requests', (t) => {
    t.increments('id');
    t.integer('book_id').unsigned().notNullable().references('books.id').onDelete('CASCADE');
    t.string('email', 190).notNullable();
    t.dateTime('notified_at').nullable();
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.index(['book_id', 'notified_at']);
  });

  await knex.schema.createTable('contact_messages', (t) => {
    t.increments('id');
    t.enu('type', ['request', 'publish', 'other']).notNullable();
    t.string('name', 120).notNullable();
    t.string('email', 190).nullable();
    t.string('phone', 20).nullable();
    t.string('subject', 200).nullable();
    t.text('message').notNullable();
    t.enu('status', ['new', 'handled']).notNullable().defaultTo('new');
    t.timestamp('created_at').defaultTo(knex.fn.now());
    t.index(['status', 'created_at']);
  });
}

export async function down(knex: Knex): Promise<void> {
  for (const table of ['contact_messages', 'back_in_stock_requests', 'author_follows', 'favourites', 'reviews', 'customer_password_resets']) {
    await knex.schema.dropTableIfExists(table);
  }
  await knex.schema.alterTable('orders', (t) => {
    t.dropColumn('access_token');
    t.dropColumn('payment_source');
  });
}
