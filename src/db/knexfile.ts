import type { Knex } from 'knex';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export const knexConfig: Knex.Config = {
  client: 'mysql2',
  connection: {
    ...config.db,
    charset: 'utf8mb4',
    // Keep DATETIME values in UTC; the admin panel formats them for Kuwait time.
    timezone: 'Z',
    // DECIMAL columns come back as strings; money helpers parse them exactly.
    decimalNumbers: false,
  },
  pool: { min: 0, max: 10 },
  migrations: {
    directory: path.join(here, 'migrations'),
    loadExtensions: ['.ts', '.js'],
    tableName: 'knex_migrations',
  },
};
