/** Support desk, disputes, moderation, settlements, operator accounts, audit, webhooks, jobs and reports. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { abandonStaleCarts } from '../../src/modules/orders/cart.js';
import {
  addToCart,
  ADMIN,
  api,
  ASHA,
  bearer,
  drainOutbox,
  expireReauth,
  freshSku,
  key,
  newCustomer,
  paidOrder,
  reauth,
  signed,
  SUPPORT,
  TECH,
  URBAN,
  warehouseId,
  WH_DEL,
  WH_BLR,
} from '../helpers.js';

describe('support desk', () => {
  it('looks up orders by number or email and refunds within what was paid', async () => {
    const sku = await freshSku(2, 50_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const byNumber = await api()
      .get(`/api/v1/support/orders?q=${order.number}`)
      .set(await bearer(SUPPORT));
    expect(byNumber.body.data[0].id).toBe(order.id);
    const byEmail = await api()
      .get(`/api/v1/support/orders?q=${c}`)
      .set(await bearer(SUPPORT));
    expect(byEmail.body.data).toHaveLength(1);
    expect(
      (
        await api()
          .get(`/api/v1/support/orders?q=${order.number}`)
          .set(await bearer(TECH))
      ).status,
    ).toBe(403);
    const tooMuch = await api()
      .post(`/api/v1/support/orders/${order.id}/refunds`)
      .set(await bearer(SUPPORT))
      .set('Idempotency-Key', key())
      .send({ amountCents: 9_999_999, reason: 'Too much' });
    expect(tooMuch.body.error).toMatchObject({ code: 'REFUND_EXCEEDS_PAYMENT', details: { refundableCents: 50_000 } });
    const noKey = await api()
      .post(`/api/v1/support/orders/${order.id}/refunds`)
      .set(await bearer(SUPPORT))
      .send({ amountCents: 100, reason: 'x' });
    expect(noKey.status).toBe(400);
  });

  it('cases: customer opens, agent replies (internal notes stay internal), customer reply reopens', async () => {
    const c = await newCustomer();
    const opened = await api()
      .post('/api/v1/account/support/cases')
      .set(await bearer(c))
      .send({ kind: 'question', subject: 'Sizing help', message: 'Do the jeans run small?' });
    expect(opened.status).toBe(201);
    const id = opened.body.data.id;
    await api()
      .post(`/api/v1/support/cases/${id}/messages`)
      .set(await bearer(SUPPORT))
      .send({ body: 'Customer seems new; be gentle.', internal: true });
    const reply = await api()
      .post(`/api/v1/support/cases/${id}/messages`)
      .set(await bearer(SUPPORT))
      .send({ body: 'They run true to size.' });
    expect(reply.body.data.status).toBe('waiting_customer');
    const seen = await api()
      .get(`/api/v1/account/support/cases/${id}`)
      .set(await bearer(c));
    expect(seen.body.data.messages.map((m: { body: string }) => m.body)).toEqual(['Do the jeans run small?', 'They run true to size.']);
    const back = await api()
      .post(`/api/v1/account/support/cases/${id}/messages`)
      .set(await bearer(c))
      .send({ body: 'Thanks!' });
    expect(back.body.data.status).toBe('open');
    expect(
      (
        await api()
          .get(`/api/v1/account/support/cases/${id}`)
          .set(await bearer(ASHA))
      ).status,
    ).toBe(404);
  });

  it('disputes are resolved by an administrator, with an optional refund applied once', async () => {
    const sku = await freshSku(2, 70_000);
    const c = await newCustomer();
    const order = await paidOrder(c, sku.skuId, 1);
    const d = await api()
      .post('/api/v1/account/support/cases')
      .set(await bearer(c))
      .send({ kind: 'dispute', orderId: order.id, subject: 'Damaged', message: 'Box crushed' });
    expect(d.body.data.status).toBe('escalated');
    const agent = await api()
      .post(`/api/v1/support/cases/${d.body.data.id}/status`)
      .set(await bearer(SUPPORT))
      .send({ status: 'resolved' });
    expect(agent.body.error.code).toBe('ADMIN_DECISION_REQUIRED');
    const r1 = await api()
      .post(`/api/v1/admin/disputes/${d.body.data.id}/resolve`)
      .set(await bearer(ADMIN))
      .send({ resolution: 'Refunding half as goodwill.', refundCents: 35_000 });
    const r2 = await api()
      .post(`/api/v1/admin/disputes/${d.body.data.id}/resolve`)
      .set(await bearer(ADMIN))
      .send({ resolution: 'Refunding half as goodwill.', refundCents: 35_000 });
    expect(r1.body.data.refund.id).toBe(r2.body.data.refund.id);
    const n = await pool.query('SELECT count(*)::int AS n FROM refunds WHERE order_id = $1', [order.id]);
    expect(n.rows[0].n).toBe(1);
  });

  it('moderation hides a review and recalculates the rating', async () => {
    const list = await api()
      .get('/api/v1/support/reviews')
      .set(await bearer(SUPPORT));
    const review = list.body.data[0];
    const product = (await pool.query('SELECT product_id FROM reviews WHERE id = $1', [review.id])).rows[0].product_id;
    const before = (await pool.query('SELECT rating_count FROM products WHERE id = $1', [product])).rows[0].rating_count;
    const hide = await api()
      .post(`/api/v1/support/reviews/${review.id}/moderate`)
      .set(await bearer(SUPPORT))
      .send({ status: 'hidden', note: 'Contains personal data' });
    expect(hide.body.data.status).toBe('hidden');
    expect((await pool.query('SELECT rating_count FROM products WHERE id = $1', [product])).rows[0].rating_count).toBe(before - 1);
    await api()
      .post(`/api/v1/support/reviews/${review.id}/moderate`)
      .set(await bearer(SUPPORT))
      .send({ status: 'published', note: 'Restored after edit' });
  });
});

describe('settlements', () => {
  it('generates once per period, then approve and pay (password re-entry required)', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    const gen = await api()
      .post('/api/v1/admin/settlements/generate')
      .set(await bearer(ADMIN))
      .send({ periodStart: start, periodEnd: today });
    expect(gen.status).toBe(201);
    const tech = gen.body.data.find((r: { status: string; netCents?: number }) => r.status === 'created' && r.netCents);
    expect(tech).toBeDefined();
    const again = await api()
      .post('/api/v1/admin/settlements/generate')
      .set(await bearer(ADMIN))
      .send({ periodStart: start, periodEnd: today });
    expect(again.body.data.every((r: { status: string }) => r.status !== 'created')).toBe(true);
    const s = (await pool.query('SELECT * FROM settlements WHERE id = $1', [tech.settlementId])).rows[0];
    expect(Number(s.net_cents)).toBe(Number(s.gross_cents) - Number(s.commission_cents) - Number(s.refunds_cents));
    const lines = await pool.query('SELECT count(*)::int AS n FROM settlement_lines WHERE settlement_id = $1', [s.id]);
    expect(lines.rows[0].n).toBeGreaterThan(0);

    await expireReauth(ADMIN);
    await api()
      .post(`/api/v1/admin/settlements/${s.id}/approve`)
      .set(await bearer(ADMIN));
    expect(
      (
        await api()
          .post(`/api/v1/admin/settlements/${s.id}/pay`)
          .set(await bearer(ADMIN))
          .send({ paidReference: 'PAYOUT-1' })
      ).body.error.code,
    ).toBe('REAUTH_REQUIRED');
    await reauth(ADMIN);
    const paid = await api()
      .post(`/api/v1/admin/settlements/${s.id}/pay`)
      .set(await bearer(ADMIN))
      .send({ paidReference: 'SANDBOX-PAYOUT-001' });
    expect(paid.body.data.status).toBe('paid');
    const seller = (await pool.query('SELECT u.email FROM sellers s JOIN users u ON u.id = s.owner_user_id WHERE s.id = $1', [s.seller_id]))
      .rows[0].email;
    const mine = await api()
      .get(`/api/v1/seller/settlements/${s.id}`)
      .set(await bearer(seller));
    expect(mine.body.data.lines.length).toBe(lines.rows[0].n);
    const other = seller === TECH ? URBAN : TECH;
    expect(
      (
        await api()
          .get(`/api/v1/seller/settlements/${s.id}`)
          .set(await bearer(other))
      ).status,
    ).toBe(404);
  });
});

describe('administration', () => {
  it('creates operators with MFA and warehouse scope (re-auth required); others are forbidden', async () => {
    const body = {
      email: `op-${Date.now()}@marketsphere.test`,
      name: 'New Operator',
      role: 'warehouse_operator',
      warehouseIds: [await warehouseId('DEL1')],
    };
    await expireReauth(ADMIN);
    expect(
      (
        await api()
          .post('/api/v1/admin/users')
          .set(await bearer(ADMIN))
          .send(body)
      ).body.error.code,
    ).toBe('REAUTH_REQUIRED');
    await reauth(ADMIN);
    const r = await api()
      .post('/api/v1/admin/users')
      .set(await bearer(ADMIN))
      .send(body);
    expect(r.status).toBe(201);
    expect(r.body.data.temporaryPassword).toMatch(/^Tmp-/);
    const login = await api().post('/api/v1/auth/login').send({ email: body.email, password: r.body.data.temporaryPassword });
    expect(login.body.data.mfaRequired).toBe(true);
    expect(
      (
        await api()
          .get('/api/v1/admin/users')
          .set(await bearer(SUPPORT))
      ).status,
    ).toBe(403);
  });

  it('audit trail, operations, webhooks and reports are available to administrators', async () => {
    const audit = await api()
      .get('/api/v1/admin/audit?action=order.&limit=5')
      .set(await bearer(ADMIN));
    expect(audit.body.data.length).toBeGreaterThan(0);
    expect(audit.body.page).toHaveProperty('nextCursor');
    const ops = await api()
      .get('/api/v1/admin/operations')
      .set(await bearer(ADMIN));
    expect(ops.body.data.oversold_rows).toBe(0);
    const reports = await api()
      .get('/api/v1/admin/reports/summary?days=60')
      .set(await bearer(ADMIN));
    expect(reports.body.data.kpis.paid_orders).toBeGreaterThan(50);
    expect(reports.body.data.daily).toHaveLength(60);
    expect(
      (
        await api()
          .get('/api/v1/admin/reports/low-stock')
          .set(await bearer(ADMIN))
      ).body.data.length,
    ).toBeGreaterThan(0);
    expect(
      (
        await api()
          .get('/api/v1/admin/reports/summary')
          .set(await bearer(TECH))
      ).status,
    ).toBe(403);
  });

  it('a failed webhook can be reprocessed after the cause is fixed', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    const o = await api()
      .post('/api/v1/checkout')
      .set(await bearer(c))
      .set('Idempotency-Key', key())
      .send({ address: { name: 'A B', line1: '1 Road', city: 'Pune', state: 'MH', pincode: '411001', phone: '+919800000001' } });
    const p = (await pool.query('SELECT provider_payment_id, amount_cents FROM payments WHERE order_id = $1', [o.body.data.id])).rows[0];
    // The payment row was mis-recorded (simulated bug): the event fails on amount mismatch...
    await pool.query('UPDATE payments SET amount_cents = amount_cents + 1 WHERE order_id = $1', [o.body.data.id]);
    const ev = {
      id: `evt_fix_${o.body.data.id.slice(0, 8)}`,
      type: 'payment_intent.succeeded',
      data: { id: p.provider_payment_id, amount: Number(p.amount_cents), currency: 'INR' },
    };
    expect((await signed('sandpay', ev)).body.outcome).toBe('failed');
    // ...the data is corrected and the stored event is replayed.
    await pool.query('UPDATE payments SET amount_cents = amount_cents - 1 WHERE order_id = $1', [o.body.data.id]);
    const list = await api()
      .get('/api/v1/admin/webhooks?outcome=failed')
      .set(await bearer(ADMIN));
    const row = list.body.data.find((w: { event_id: string }) => w.event_id === ev.id);
    const re = await api()
      .post(`/api/v1/admin/webhooks/${row.id}/reprocess`)
      .set(await bearer(ADMIN));
    expect(re.body.data.outcome).toBe('applied');
    expect((await pool.query('SELECT status FROM orders WHERE id = $1', [o.body.data.id])).rows[0].status).toBe('paid');
  });

  it('abandoned carts get one reminder and keep their items', async () => {
    const sku = await freshSku(2);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 1);
    await pool.query(
      `UPDATE carts SET updated_at = now() - interval '2 days' WHERE customer_id = (SELECT id FROM users WHERE email = $1)`,
      [c],
    );
    expect(await abandonStaleCarts(24)).toBeGreaterThanOrEqual(1);
    expect(await abandonStaleCarts(24)).toBe(0);
    await drainOutbox();
    const mail = await api()
      .get('/api/v1/me/notifications')
      .set(await bearer(c));
    expect(mail.body.data.filter((n: { template: string }) => n.template === 'cart.abandoned')).toHaveLength(1);
    const cart = await api()
      .get('/api/v1/cart')
      .set(await bearer(c));
    expect(cart.body.data.items).toHaveLength(1);
  });

  it('admins can cover any warehouse; operators only see their own', async () => {
    const all = await api()
      .get('/api/v1/warehouse/warehouses')
      .set(await bearer(ADMIN));
    expect(all.body.data.map((w: { code: string }) => w.code).sort()).toEqual(['BLR1', 'DEL1', 'MUM1']);
    const del = await api()
      .get('/api/v1/warehouse/warehouses')
      .set(await bearer(WH_DEL));
    expect(del.body.data.map((w: { code: string }) => w.code)).toEqual(['DEL1']);
  });

  it('warehouse operators cannot reach admin or seller areas', async () => {
    expect(
      (
        await api()
          .get('/api/v1/admin/sellers')
          .set(await bearer(WH_BLR))
      ).status,
    ).toBe(403);
    expect(
      (
        await api()
          .get('/api/v1/seller/products')
          .set(await bearer(WH_BLR))
      ).status,
    ).toBe(403);
  });
});
