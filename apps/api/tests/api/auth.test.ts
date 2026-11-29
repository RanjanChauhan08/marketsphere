/** Secure sessions: sign-up, MFA for operators, lockout, refresh-token rotation with reuse detection, logout. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { api, ASHA, bearer, MEERA, PASSWORD, SUPPORT, URBAN, userId } from '../helpers.js';

const login = (email: string, password = PASSWORD) => api().post('/api/v1/auth/login').send({ email, password });

describe('sign-in', () => {
  it('operators must complete MFA; customers and sellers sign in with a password', async () => {
    const staff = await login(SUPPORT);
    expect(staff.body.data).toMatchObject({ mfaRequired: true, channel: 'email' });
    expect(staff.body.data.accessToken).toBeUndefined();
    const wrong = await api()
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: staff.body.data.challengeId, code: '000000' === staff.body.data.devCode ? '111111' : '000000' });
    expect(wrong.status).toBe(401);
    const ok = await api()
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: staff.body.data.challengeId, code: staff.body.data.devCode });
    expect(ok.status).toBe(200);
    expect(ok.body.data.user.role).toBe('support_agent');
    const replay = await api()
      .post('/api/v1/auth/mfa/verify')
      .send({ challengeId: staff.body.data.challengeId, code: staff.body.data.devCode });
    expect(replay.body.error.code).toBe('MFA_ALREADY_USED');
    const customer = await login(ASHA);
    expect(customer.body.data.accessToken).toBeTruthy();
    expect(customer.body.data.user.role).toBe('customer');
    expect((await login(URBAN)).body.data.user.role).toBe('seller');
  });

  it('gives the same answer for unknown emails and wrong passwords, and locks after 5 failures', async () => {
    const unknown = await login('nobody@marketsphere.test');
    const wrong = await login(MEERA, 'wrong-password');
    expect(unknown.status).toBe(401);
    expect(unknown.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    for (let i = 0; i < 4; i++) await login(MEERA, 'wrong-password');
    const locked = await login(MEERA);
    expect(locked.status).toBe(423);
    await pool.query('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1', [await userId(MEERA)]);
  });

  it('validates the request body', async () => {
    const res = await api().post('/api/v1/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(Object.keys(res.body.error.fields)).toEqual(expect.arrayContaining(['email', 'password']));
  });
});

describe('sessions', () => {
  it('rotates refresh tokens and revokes the session when an old one is reused', async () => {
    const first = await login(ASHA);
    const r1 = await api().post('/api/v1/auth/refresh').send({ refreshToken: first.body.data.refreshToken });
    expect(r1.status).toBe(200);
    await pool.query(`UPDATE refresh_tokens SET rotated_at = now() - interval '1 minute' WHERE rotated_at IS NOT NULL`);
    const reuse = await api().post('/api/v1/auth/refresh').send({ refreshToken: first.body.data.refreshToken });
    expect(reuse.body.error.code).toBe('TOKEN_REUSED');
    const after = await api().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.data.refreshToken });
    expect(after.body.error.code).toBe('SESSION_REVOKED');
    const audit = await pool.query(`SELECT 1 FROM audit_events WHERE action = 'auth.refresh_token_reuse_detected'`);
    expect(audit.rowCount).toBeGreaterThan(0);
  });

  it('logout ends the session immediately and requests without a token are refused', async () => {
    const s = await login(ASHA);
    const auth = { Authorization: `Bearer ${s.body.data.accessToken}` };
    expect((await api().get('/api/v1/me/profile').set(auth)).status).toBe(200);
    await api().post('/api/v1/auth/logout').set(auth).send({});
    expect((await api().get('/api/v1/me/profile').set(auth)).body.error.code).toBe('SESSION_REVOKED');
    expect((await api().get('/api/v1/me/profile')).status).toBe(401);
    expect((await api().get('/api/v1/me/profile').set({ Authorization: 'Bearer forged.token.value' })).body.error.code).toBe(
      'TOKEN_INVALID',
    );
  });

  it('the profile says who the user is and, for sellers, which shop is theirs', async () => {
    const res = await api()
      .get('/api/v1/me/profile')
      .set(await bearer(URBAN));
    expect(res.body.data).toMatchObject({ role: 'seller', seller_name: 'Urban Threads', seller_status: 'approved' });
    expect(res.body.data.password_hash).toBeUndefined();
  });
});

describe('sign-up', () => {
  it('registers customers and sellers, never operators; enforces the password policy', async () => {
    const email = `new-${Date.now()}@example.test`;
    const ok = await api().post('/api/v1/auth/register').send({ email, name: 'New Person', password: 'Synthetic-Pass-123' });
    expect(ok.status).toBe(201);
    expect(ok.body.data.user.role).toBe('customer');
    const dup = await api()
      .post('/api/v1/auth/register')
      .send({ email: email.toUpperCase(), name: 'Again', password: 'Synthetic-Pass-123' });
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
    const weak = await api()
      .post('/api/v1/auth/register')
      .send({ email: `w-${email}`, name: 'Weak', password: 'password' });
    expect(weak.body.error.fields.password).toBeDefined();
    const admin = await api()
      .post('/api/v1/auth/register')
      .send({ email: `a-${email}`, name: 'Sneaky', password: 'Synthetic-Pass-123', accountType: 'marketplace_admin' });
    expect(admin.status).toBe(400);
  });
});
