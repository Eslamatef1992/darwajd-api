import type { Knex } from 'knex';

/**
 * Home banners managed in the admin (the hero no longer follows the newest book),
 * Best selling / New arrival / Offers toggles on books, and per-country book prices.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('banners', (t) => {
    t.increments('id');
    t.enum('placement', ['hero', 'quote']).notNullable().defaultTo('hero');
    t.integer('book_id').unsigned().nullable().references('books.id').onDelete('SET NULL');
    t.string('eyebrow_ar', 120).nullable();
    t.string('eyebrow_en', 120).nullable();
    t.string('title_ar', 255).nullable(); // empty = the book's title
    t.string('title_en', 255).nullable();
    t.text('text_ar').nullable(); // empty = first line of the book's description
    t.text('text_en').nullable();
    t.string('image_url', 255).nullable(); // custom image when there is no book
    t.string('button_ar', 60).nullable();
    t.string('button_en', 60).nullable();
    t.string('link_url', 255).nullable();
    t.integer('sort_order').notNullable().defaultTo(0);
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamps(true, true);
  });
  await knex.schema.alterTable('books', (t) => {
    t.boolean('is_bestseller').notNullable().defaultTo(false);
    t.boolean('is_new_arrival').notNullable().defaultTo(false);
    t.boolean('is_offer').notNullable().defaultTo(false);
    // Price in each GCC currency; empty = converted from KWD with the currency rates.
    t.decimal('price_sar', 10, 3).nullable();
    t.decimal('price_aed', 10, 3).nullable();
    t.decimal('price_qar', 10, 3).nullable();
    t.decimal('price_bhd', 10, 3).nullable();
    t.decimal('price_omr', 10, 3).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('books', (t) => {
    t.dropColumn('is_bestseller'); t.dropColumn('is_new_arrival'); t.dropColumn('is_offer');
    t.dropColumn('price_sar'); t.dropColumn('price_aed'); t.dropColumn('price_qar'); t.dropColumn('price_bhd'); t.dropColumn('price_omr');
  });
  await knex.schema.dropTable('banners');
}
