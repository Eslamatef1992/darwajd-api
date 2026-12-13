import type { Knex } from 'knex';

/** Author page (upcoming book, timeline year), follow preferences, review helpful votes and the publish-a-book form. */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('authors', (t) => {
    t.text('bio_en').nullable();
    t.string('upcoming_title_ar', 255).nullable();
    t.string('upcoming_title_en', 255).nullable();
    t.string('upcoming_note', 60).nullable(); // e.g. "مارس 2027"
    t.string('upcoming_cover_url', 255).nullable();
  });
  await knex.schema.alterTable('books', (t) => {
    t.smallint('published_year').nullable(); // author timeline; falls back to the year it was added
  });
  await knex.schema.alterTable('author_follows', (t) => {
    t.boolean('wants_new').notNullable().defaultTo(true);
    t.boolean('wants_offers').notNullable().defaultTo(true);
  });
  await knex.schema.alterTable('reviews', (t) => {
    t.integer('helpful_count').notNullable().defaultTo(0);
  });
  await knex.schema.alterTable('contact_messages', (t) => {
    t.string('book_title', 255).nullable();
    t.string('book_genre', 40).nullable();
    t.boolean('published_before').nullable();
    t.string('attachment_url', 255).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('contact_messages', (t) => {
    for (const c of ['book_title', 'book_genre', 'published_before', 'attachment_url']) t.dropColumn(c);
  });
  await knex.schema.alterTable('reviews', (t) => t.dropColumn('helpful_count'));
  await knex.schema.alterTable('author_follows', (t) => { t.dropColumn('wants_new'); t.dropColumn('wants_offers'); });
  await knex.schema.alterTable('books', (t) => t.dropColumn('published_year'));
  await knex.schema.alterTable('authors', (t) => {
    for (const c of ['bio_en', 'upcoming_title_ar', 'upcoming_title_en', 'upcoming_note', 'upcoming_cover_url']) t.dropColumn(c);
  });
}
