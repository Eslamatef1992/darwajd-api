import type { Knex } from 'knex';

/**
 * 'reviewers' coupons are emailed to a customer when they post a review. coupon_grants records
 * who received which coupon: one per customer per coupon, and only they can use it (once).
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('coupons', (t) => t.enu('audience', ['all', 'new_customers', 'reviewers']).notNullable().defaultTo('all').alter());
  await knex.schema.createTable('coupon_grants', (t) => {
    t.increments('id');
    t.integer('coupon_id').unsigned().notNullable().references('coupons.id').onDelete('CASCADE');
    t.integer('customer_id').unsigned().notNullable().references('customers.id').onDelete('CASCADE');
    t.integer('review_id').unsigned().nullable();
    t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
    t.unique(['coupon_id', 'customer_id']);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('coupon_grants');
  await knex('coupons').where({ audience: 'reviewers' }).update({ audience: 'all' });
  await knex.schema.alterTable('coupons', (t) => t.enu('audience', ['all', 'new_customers']).notNullable().defaultTo('all').alter());
}
