import { db } from '../src/db/index.js';

const cmd = process.argv[2] ?? 'latest';
try {
  if (cmd === 'rollback') {
    const [batch, files] = await db.migrate.rollback();
    console.log(`Rolled back batch ${batch}: ${files.join(', ') || 'nothing'}`);
  } else {
    const [batch, files] = await db.migrate.latest();
    console.log(files.length ? `Batch ${batch}: ${files.join(', ')}` : 'Already up to date');
  }
} finally {
  await db.destroy();
}
