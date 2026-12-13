import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/db/index.js';
import { outbox } from '../src/services/mailgun.js';
import { app, auth, createUser, resetDb } from './helpers.js';

describe('auth and roles', () => {
  beforeEach(resetDb);

  it('logs in and returns the current user', async () => {
    const token = await createUser('admin');
    const me = await request(app).get('/api/auth/me').set(auth(token));
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('admin');
  });

  it('rejects a wrong password and requests without a token', async () => {
    await createUser('admin');
    const bad = await request(app).post('/api/auth/login').send({ email: 'admin@test.kw', password: 'nope' });
    expect(bad.status).toBe(401);
    expect((await request(app).get('/api/admin/orders')).status).toBe(401);
  });

  it('keeps sales staff out of the admin screens but lets them use the POS', async () => {
    const token = await createUser('sales');
    expect((await request(app).get('/api/admin/orders').set(auth(token))).status).toBe(403);
    expect((await request(app).get('/api/admin/users').set(auth(token))).status).toBe(403);
    expect((await request(app).get('/api/admin/pos/session/current').set(auth(token))).status).toBe(200);
    expect((await request(app).get('/api/admin/books').set(auth(token))).status).toBe(200);
  });

  it('runs the forgot / reset password flow through the Mailgun template', async () => {
    await createUser('editor');
    outbox.length = 0;
    await request(app).post('/api/auth/forgot-password').send({ email: 'editor@test.kw' }).expect(200);
    const mail = outbox.find((m) => m.template === 'password-reset');
    expect(mail).toBeTruthy();
    const token = new URL(String(mail!.variables!.reset_url)).searchParams.get('token');
    await request(app).post('/api/auth/reset-password').send({ token, password: 'newpassword1' }).expect(200);
    await request(app).post('/api/auth/login').send({ email: 'editor@test.kw', password: 'newpassword1' }).expect(200);
    // A reset link works once.
    expect((await request(app).post('/api/auth/reset-password').send({ token, password: 'another123' })).status).toBe(400);
  });

  it('never removes or demotes the last admin', async () => {
    const token = await createUser('admin');
    const me = await db('admin_users').first();
    const res = await request(app).put(`/api/admin/users/${me.id}`).set(auth(token)).send({ name: 'x', role: 'editor', is_active: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('last_admin');
  });
});
