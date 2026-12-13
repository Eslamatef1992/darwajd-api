import type { Knex } from 'knex';

/** Sale price per GCC currency, next to the per-country regular prices. */
const cols = ['sale_price_sar', 'sale_price_aed', 'sale_price_qar', 'sale_price_bhd', 'sale_price_omr'];

export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('books', (t) => {
    for (const c of cols) t.decimal(c, 10, 3).nullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('books', (t) => {
    for (const c of cols) t.dropColumn(c);
  });
}
