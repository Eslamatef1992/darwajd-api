import knexFactory, { type Knex } from 'knex';
import { knexConfig } from './knexfile.js';

export const db: Knex = knexFactory(knexConfig);
export type Trx = Knex.Transaction;
