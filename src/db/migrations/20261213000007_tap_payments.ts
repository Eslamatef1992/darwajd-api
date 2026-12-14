import type { Knex } from 'knex';

/**
 * Tap Payments replaces UPayments for website orders.
 * Old 'upayments' rows stay readable. Gateway keys entered in the admin panel are kept,
 * encrypted, in integration_secrets (never in the settings table, which staff can read).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw("ALTER TABLE payments MODIFY provider ENUM('upayments','tap','cash','card_terminal') NOT NULL");
  await knex.raw("ALTER TABLE refunds MODIFY method ENUM('upayments','tap','cash','card_terminal') NOT NULL");
  await knex.schema.createTable('integration_secrets', (t) => {
    t.string('name', 60).primary();
    t.text('value').notNullable();
    t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('integration_secrets');
  await knex.raw("ALTER TABLE refunds MODIFY method ENUM('upayments','cash','card_terminal') NOT NULL");
  await knex.raw("ALTER TABLE payments MODIFY provider ENUM('upayments','cash','card_terminal') NOT NULL");
}
