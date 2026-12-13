/**
 * Creates the first admin user and the four starting shelves.
 * SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD come from .env. Safe to run more than once.
 */
import bcrypt from 'bcryptjs';
import { db } from '../src/db/index.js';

const email = (process.env.SEED_ADMIN_EMAIL ?? 'admin@darwajd.com').toLowerCase();
const password = process.env.SEED_ADMIN_PASSWORD;

try {
  if (!(await db('admin_users').where({ email }).first())) {
    if (!password || password.length < 8) throw new Error('Set SEED_ADMIN_PASSWORD (8+ characters) in .env');
    await db('admin_users').insert({ name: 'Admin', email, role: 'admin', password_hash: await bcrypt.hash(password, 10) });
    console.log(`Created admin ${email}`);
  } else {
    console.log(`Admin ${email} already exists`);
  }
  const shelves = [
    { name_ar: 'روايات', name_en: 'Novels', slug: 'novels', shelf_color: 'novels', sort_order: 1 },
    { name_ar: 'شعر', name_en: 'Poetry', slug: 'poetry', shelf_color: 'poetry', sort_order: 2 },
    { name_ar: 'تطوير الذات', name_en: 'Self-development', slug: 'self-development', shelf_color: 'self_development', sort_order: 3 },
    { name_ar: 'كتب إنجليزية', name_en: 'English books', slug: 'english-books', shelf_color: 'english', sort_order: 4 },
  ];
  for (const s of shelves) await db('categories').insert(s).onConflict('slug').ignore();
  console.log('Shelves ready');
} finally {
  await db.destroy();
}
