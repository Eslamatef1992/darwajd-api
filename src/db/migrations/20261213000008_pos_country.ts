import type { Knex } from 'knex';

/**
 * POS sessions sell in one GCC country's currency. A staff member can be assigned a country;
 * each session and each order remember their currency and the KWD rate used, so reports
 * can add everything up in KWD (total / fx_rate).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('admin_users', (t) => t.string('pos_country', 2).nullable());
  await knex.schema.alterTable('pos_sessions', (t) => {
    t.string('country', 2).notNullable().defaultTo('KW');
    t.string('currency', 3).notNullable().defaultTo('KWD');
    t.decimal('fx_rate', 12, 6).notNullable().defaultTo(1);
  });
  await knex.schema.alterTable('orders', (t) => {
    t.string('currency', 3).notNullable().defaultTo('KWD');
    t.decimal('fx_rate', 12, 6).notNullable().defaultTo(1);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('orders', (t) => { t.dropColumn('currency'); t.dropColumn('fx_rate'); });
  await knex.schema.alterTable('pos_sessions', (t) => { t.dropColumn('country'); t.dropColumn('currency'); t.dropColumn('fx_rate'); });
  await knex.schema.alterTable('admin_users', (t) => t.dropColumn('pos_country'));
}
