/** Recreates the test database and runs migrations once per test run. Needs a MySQL server (see README). */
import knexFactory from 'knex';

export default async function setup() {
  process.env.NODE_ENV = 'test';
  const dbName = process.env.TEST_DB_NAME ?? 'darwajd_test';
  const { config } = await import('../src/config.js');
  const root = knexFactory({ client: 'mysql2', connection: { ...config.db, database: undefined } });
  await root.raw(`drop database if exists \`${dbName}\``);
  await root.raw(`create database \`${dbName}\` character set utf8mb4 collate utf8mb4_unicode_ci`);
  await root.destroy();
  process.env.DB_NAME = dbName;
  const { knexConfig } = await import('../src/db/knexfile.js');
  const k = knexFactory({ ...knexConfig, connection: { ...(knexConfig.connection as object), database: dbName } });
  await k.migrate.latest();
  await k.destroy();
}
