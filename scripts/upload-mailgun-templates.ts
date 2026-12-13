/**
 * Uploads src/emails/templates/*.html to Mailgun as stored templates (name = file name).
 * Creates the template, or adds a new active version if it already exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';

const dir = path.resolve('src/emails/templates');
const base = `${config.mailgun.baseUrl.replace(/\/$/, '')}/v3/${config.mailgun.domain}/templates`;
const auth = `Basic ${Buffer.from(`api:${config.mailgun.apiKey}`).toString('base64')}`;
if (!config.mailgun.apiKey || !config.mailgun.domain) throw new Error('Set MAILGUN_API_KEY and MAILGUN_DOMAIN');

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.html'))) {
  const name = path.basename(file, '.html');
  const html = fs.readFileSync(path.join(dir, file), 'utf8');
  const tag = `v${new Date().toISOString().replace(/\D/g, '').slice(0, 12)}`;
  const exists = (await fetch(`${base}/${name}`, { headers: { Authorization: auth } })).ok;
  const form = new FormData();
  form.append('template', html);
  form.append('tag', tag);
  form.append('active', 'yes');
  if (!exists) {
    form.append('name', name);
    form.append('description', `Dar Wajd ${name}`);
  }
  const res = await fetch(exists ? `${base}/${name}/versions` : base, { method: 'POST', headers: { Authorization: auth }, body: form });
  console.log(`${name}: ${res.status} ${(await res.text()).slice(0, 120)}`);
}
