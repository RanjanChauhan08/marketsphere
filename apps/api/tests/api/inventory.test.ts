/** Warehouse stock movements: idempotency, scoping, reservation-aware adjustments and the ledger invariant. */
import { describe, expect, it } from 'vitest';
import { pool } from '../../src/db/pool.js';
import { addToCart, api, bearer, checkout, freshSku, key, newCustomer, stock, TECH, warehouseId, WH_BLR, WH_DEL } from '../helpers.js';

const move = async (who: string, body: Record<string, unknown>, k = key()) =>
  api()
    .post('/api/v1/warehouse/stock/movements')
    .set(await bearer(who))
    .set('Idempotency-Key', k)
    .send(body);

describe('stock movements', () => {
  it('receiving goods is idempotent per delivery note', async () => {
    const sku = await freshSku(0);
    const body = { skuId: sku.skuId, warehouseId: await warehouseId('BLR1'), kind: 'receive', quantity: 7, reason: 'PO-123' };
    const k = key();
    const first = await move(WH_BLR, body, k);
    const replay = await move(WH_BLR, body, k);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 7, reserved: 0 });
  });

  it('operators only act in their own warehouses; sellers and customers cannot move stock', async () => {
    const sku = await freshSku(0);
    const body = { skuId: sku.skuId, warehouseId: await warehouseId('BLR1'), kind: 'receive', quantity: 1, reason: 'test' };
    expect((await move(WH_DEL, body)).status).toBe(404);
    expect((await move(TECH, body)).status).toBe(403);
    expect(
      (
        await api()
          .post('/api/v1/warehouse/stock/movements')
          .set(await bearer(WH_BLR))
          .send(body)
      ).body.error.code,
    ).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await move(WH_BLR, { ...body, quantity: 0 })).status).toBe(400);
  });

  it('cannot count or write off stock that is reserved for orders', async () => {
    const sku = await freshSku(3);
    const c = await newCustomer();
    await addToCart(c, sku.skuId, 2);
    await checkout(c);
    const r = await move(WH_BLR, {
      skuId: sku.skuId,
      warehouseId: await warehouseId('BLR1'),
      kind: 'damage',
      quantity: 2,
      reason: 'water damage',
    });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: 'BELOW_RESERVED', details: { onHand: 3, reserved: 2 } });
    const ok = await move(WH_BLR, {
      skuId: sku.skuId,
      warehouseId: await warehouseId('BLR1'),
      kind: 'damage',
      quantity: 1,
      reason: 'water damage',
    });
    expect(ok.body.data).toMatchObject({ on_hand: 2, reserved: 2, available: 0 });
  });

  it('the ledger always sums to the stock levels, and cannot be edited', async () => {
    const totals = await pool.query(
      `SELECT (SELECT sum(on_hand_delta) FROM stock_movements) = (SELECT sum(on_hand) FROM stock_levels) AS on_hand_ok,
              (SELECT sum(reserved_delta) FROM stock_movements) = (SELECT sum(reserved) FROM stock_levels) AS reserved_ok`,
    );
    expect(totals.rows[0]).toEqual({ on_hand_ok: true, reserved_ok: true });
    await expect(pool.query('UPDATE stock_movements SET on_hand_delta = 999 WHERE id = 1')).rejects.toThrow(/append-only/);
  });

  it('sellers see their own stock and movement history only', async () => {
    const sku = await freshSku(4);
    const inv = await api()
      .get('/api/v1/seller/inventory')
      .set(await bearer(TECH));
    expect(inv.body.data.find((r: { sku_id: string }) => r.sku_id === sku.skuId)).toMatchObject({ on_hand: 4, available: 4 });
    const hist = await api()
      .get(`/api/v1/seller/inventory/${sku.skuId}/movements`)
      .set(await bearer(TECH));
    expect(hist.body.data.map((m: { kind: string }) => m.kind)).toEqual(['receive']);
    expect(
      (
        await api()
          .get(`/api/v1/seller/inventory/${sku.skuId}/movements`)
          .set(await bearer('seller.urbanthreads@marketsphere.test'))
      ).status,
    ).toBe(404);
  });

  it('warehouse views: queue and low-stock filter', async () => {
    const stockList = await api()
      .get('/api/v1/warehouse/stock?lowOnly=true')
      .set(await bearer(WH_DEL));
    expect(stockList.status).toBe(200);
    expect(stockList.body.data.every((r: { warehouse_code: string }) => r.warehouse_code === 'DEL1')).toBe(true);
    expect(stockList.body.data.map((r: { sku_code: string }) => r.sku_code)).toContain('UT-BEANIE-GRY');
    expect(
      (
        await api()
          .get('/api/v1/warehouse/queue')
          .set(await bearer(WH_BLR))
      ).status,
    ).toBe(200);
  });
});
