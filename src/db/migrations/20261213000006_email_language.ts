import type { Knex } from 'knex';

/** Language for emails: the customer's chosen site language, and the language each order was placed in. */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('customers', (t) => t.string('lang', 2).notNullable().defaultTo('ar'));
  await knex.schema.alterTable('orders', (t) => t.string('lang', 2).notNullable().defaultTo('ar'));
  await knex.schema.alterTable('back_in_stock_requests', (t) => t.string('lang', 2).notNullable().defaultTo('ar'));
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('back_in_stock_requests', (t) => t.dropColumn('lang'));
  await knex.schema.alterTable('orders', (t) => t.dropColumn('lang'));
  await knex.schema.alterTable('customers', (t) => t.dropColumn('lang'));
}
