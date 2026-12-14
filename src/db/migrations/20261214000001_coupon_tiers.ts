import type { Knex } from 'knex';

/**
 * Spend tiers on a coupon: [{ min_order: "25.000", value: "5.000" }, ...].
 * When set, the highest tier the cart subtotal reaches decides the discount
 * (in the coupon's type, percent or fixed). Null keeps the single value + min_order.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('coupons', (t) => t.json('tiers').nullable());
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('coupons', (t) => t.dropColumn('tiers'));
}
