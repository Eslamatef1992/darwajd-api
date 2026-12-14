import type { Knex } from 'knex';

/**
 * Book details page (design 02.3): two sample pages readers can open ("اقرأ أول صفحة"),
 * the dark "line from the book" quote banner, and the edition card (publisher, edition, size, language, tags).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('books', (t) => {
    t.string('sample_page_1_url', 255).nullable();
    t.string('sample_page_2_url', 255).nullable();
    t.text('quote_ar').nullable();
    t.text('quote_en').nullable();
    t.string('quote_image_url', 255).nullable();
    t.string('publisher', 120).nullable();
    t.string('edition', 80).nullable();
    t.string('dimensions', 40).nullable();
    t.string('language', 40).nullable();
    t.string('tags', 255).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('books', (t) => {
    t.dropColumns('sample_page_1_url', 'sample_page_2_url', 'quote_ar', 'quote_en', 'quote_image_url', 'publisher', 'edition', 'dimensions', 'language', 'tags');
  });
}
