import type { Knex } from 'knex';

/**
 * Who can use a coupon. 'new_customers': only a signed-in customer with no orders yet
 * (so once each), and the newest active one is sent in the welcome email on sign-up.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('coupons', (t) => t.enu('audience', ['all', 'new_customers']).notNullable().defaultTo('all'));
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('coupons', (t) => t.dropColumn('audience'));
}
