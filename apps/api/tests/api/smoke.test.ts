import { describe, expect, it } from 'vitest';
import {
  ADMIN,
  api,
  ASHA,
  bearer,
  freshSku,
  paidOrder,
  newCustomer,
  stock,
  SUPPORT,
  TECH,
  tokenFor,
  URBAN,
  WH_BLR,
  WH_DEL,
} from '../helpers.js';

describe('smoke', () => {
  it('every demo role can sign in', async () => {
    for (const email of [ADMIN, SUPPORT, WH_BLR, WH_DEL, URBAN, TECH, ASHA]) expect(await tokenFor(email)).toBeTruthy();
    const me = await api()
      .get('/api/v1/me/profile')
      .set(await bearer(WH_BLR));
    expect(me.body.data.warehouses.map((w: { code: string }) => w.code)).toEqual(['BLR1', 'MUM1']);
  });

  it('a customer can buy a product end to end', async () => {
    const sku = await freshSku(3);
    const email = await newCustomer();
    const order = await paidOrder(email, sku.skuId, 2);
    expect(order.items[0]!.quantity).toBe(2);
    expect(await stock(sku.skuId)).toEqual({ on_hand: 1, reserved: 0 });
  });
});
