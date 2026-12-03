import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Checkout } from '@/components/store/Checkout';
import { CartPage } from '@/components/store/CartPage';
import { PickPack, StockPage } from '@/components/warehouse/Warehouse';
import { Discounts } from '@/components/seller/SellerPages';
import { DataTable } from '@/components/ui/DataTable';
import { renderWithProviders, routeFetch } from '../utils';

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: push, refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const CART = {
  id: 'c1',
  items: [
    {
      skuId: 's1',
      skuCode: 'TH-RETRO-LTD',
      attributes: {},
      productTitle: 'Retro Console',
      productSlug: 'retro',
      sellerName: 'TechHaven',
      unitPriceCents: 1299900,
      quantity: 1,
      available: 1,
      purchasable: true,
    },
  ],
  quote: { subtotalCents: 1299900, discountCents: 0, shippingCents: 0, totalCents: 1299900, discount: null },
  discountError: null,
  warnings: [],
};

beforeEach(() => push.mockReset());
afterEach(() => vi.unstubAllGlobals());

async function fillAddress() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(/Full name/), 'Asha Iyer');
  await user.type(screen.getByLabelText(/Address line 1/), '12 Synthetic Lane');
  await user.type(screen.getByLabelText(/^City/), 'Pune');
  await user.type(screen.getByLabelText(/^State/), 'Maharashtra');
  await user.type(screen.getByLabelText(/PIN code/), '411001');
  await user.type(screen.getByLabelText(/^Phone/), '9800000001');
  return user;
}

describe('checkout', () => {
  it('re-sends the same Idempotency-Key when the shopper retries, so only one order can exist', async () => {
    let n = 0;
    const fetchMock = routeFetch({
      'GET /api/bff/cart': () => ({ status: 200, body: { data: CART } }),
      'POST /api/bff/checkout': () =>
        ++n === 1
          ? { status: 503, body: { error: { code: 'API_UNAVAILABLE', message: 'Try again.' } } }
          : { status: 201, body: { data: { id: 'o1' } } },
    });
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<Checkout />);
    await screen.findByText('Retro Console', { exact: false });
    const user = await fillAddress();
    await user.click(screen.getByRole('button', { name: /Place order/ }));
    await screen.findByText('Try again.');
    await user.click(screen.getByRole('button', { name: /Place order/ }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/account/orders/o1'));
    const keys = fetchMock.calls
      .filter((c) => c.key === 'POST /api/bff/checkout')
      .map((c) => new Headers(c.init?.headers).get('idempotency-key'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('shows the out-of-stock message when someone else bought the last unit', async () => {
    vi.stubGlobal(
      'fetch',
      routeFetch({
        'GET /api/bff/cart': () => ({ status: 200, body: { data: CART } }),
        'POST /api/bff/checkout': () => ({
          status: 409,
          body: { error: { code: 'OUT_OF_STOCK', message: 'Retro Console just sold out.' } },
        }),
      }),
    );
    renderWithProviders(<Checkout />);
    await screen.findByText('Retro Console', { exact: false });
    const user = await fillAddress();
    await user.click(screen.getByRole('button', { name: /Place order/ }));
    expect(await screen.findByText('Retro Console just sold out.')).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});

describe('cart', () => {
  it('lists items and surfaces stock warnings', async () => {
    vi.stubGlobal(
      'fetch',
      routeFetch({
        'GET /api/bff/cart': () => ({ status: 200, body: { data: { ...CART, warnings: ['Only 1 left of Retro Console.'] } } }),
      }),
    );
    renderWithProviders(<CartPage />);
    expect(await screen.findByText('Retro Console')).toBeInTheDocument();
    expect(screen.getByText('Only 1 left of Retro Console.')).toBeInTheDocument();
  });
});

describe('warehouse pick & pack', () => {
  it('ships a partial quantity with an Idempotency-Key', async () => {
    const fetchMock = routeFetch({
      'GET /api/bff/warehouse/warehouses': () => ({
        status: 200,
        body: { data: [{ id: 'w1', code: 'BLR1', name: 'Bengaluru', city: 'Bengaluru' }] },
      }),
      'GET /api/bff/warehouse/queue': () => ({
        status: 200,
        body: {
          data: [
            {
              seller_order_id: 'so1',
              order_number: 'MS-100200',
              paid_at: new Date().toISOString(),
              seller_name: 'Urban Threads',
              status: 'to_fulfil',
              items: [
                { orderItemId: 'oi1', skuCode: 'UT-TEE', title: 'Tee', quantity: 3, shipped: 0, remaining: 3, warehouseCode: 'BLR1' },
              ],
            },
          ],
        },
      }),
      'POST /api/bff/warehouse/shipments': () => ({ status: 201, body: { data: { id: 'sh1' } } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<PickPack />, { role: 'warehouse_operator' });
    const qty = await screen.findByLabelText('Units of UT-TEE to pack');
    fireEvent.change(qty, { target: { value: '2' } });
    await userEvent.setup().click(screen.getByRole('button', { name: /Pack & ship/ }));
    expect((await screen.findAllByText(/Shipment created for MS-100200/)).length).toBeGreaterThan(0);
    const call = fetchMock.calls.find((c) => c.key === 'POST /api/bff/warehouse/shipments')!;
    expect(JSON.parse(String(call.init?.body))).toEqual({ sellerOrderId: 'so1', items: [{ orderItemId: 'oi1', quantity: 2 }] });
    expect(new Headers(call.init?.headers).get('idempotency-key')).toBeTruthy();
  });
});

describe('warehouse stock (INC-2 regression)', () => {
  it('sends write-offs as a positive unit count with the damage kind (the API applies the sign)', async () => {
    const fetchMock = routeFetch({
      'GET /api/bff/warehouse/warehouses': () => ({
        status: 200,
        body: { data: [{ id: 'w1', code: 'BLR1', name: 'Bengaluru', city: 'Bengaluru' }] },
      }),
      'GET /api/bff/warehouse/stock': () => ({
        status: 200,
        body: {
          data: [
            {
              sku_id: 's1',
              sku_code: 'UT-TEE',
              title: 'Tee',
              seller_name: 'Urban Threads',
              warehouse_id: 'w1',
              warehouse_code: 'BLR1',
              on_hand: 5,
              reserved: 0,
              available: 5,
              low_stock_threshold: 3,
            },
          ],
        },
      }),
      'POST /api/bff/warehouse/stock/movements': () => ({ status: 201, body: { data: { applied: true } } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<StockPage />, { role: 'warehouse_operator' });
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Adjust' }));
    await user.selectOptions(screen.getByLabelText('Movement'), 'damage');
    const units = screen.getByLabelText('Units');
    await user.clear(units);
    await user.type(units, '2');
    await user.type(screen.getByLabelText(/Reason/), 'Water damage');
    await user.click(screen.getByRole('button', { name: 'Record movement' }));
    await waitFor(() => expect(fetchMock.calls.some((c) => c.key === 'POST /api/bff/warehouse/stock/movements')).toBe(true));
    const call = fetchMock.calls.find((c) => c.key === 'POST /api/bff/warehouse/stock/movements')!;
    expect(JSON.parse(String(call.init?.body))).toMatchObject({ skuId: 's1', warehouseId: 'w1', kind: 'damage', quantity: 2 });
    expect(new Headers(call.init?.headers).get('idempotency-key')).toBeTruthy();
  });
});

describe('seller discounts', () => {
  it('validates before sending and converts % to basis points', async () => {
    const fetchMock = routeFetch({
      'GET /api/bff/seller/discounts': () => ({ status: 200, body: { data: [] } }),
      'POST /api/bff/seller/discounts': () => ({ status: 201, body: { data: { id: 'd1' } } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    renderWithProviders(<Discounts scope="seller" />, { role: 'seller' });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^Code/), 'TEES15');
    await user.type(screen.getByLabelText(/^Description/), '15% off tees');
    const value = screen.getByLabelText(/^Value/);
    await user.clear(value);
    await user.type(value, '95');
    await user.click(screen.getByRole('button', { name: 'Create code' }));
    expect(await screen.findByText(/Percent must be/)).toBeInTheDocument();
    expect(fetchMock.calls.some((c) => c.key === 'POST /api/bff/seller/discounts')).toBe(false);
    await user.clear(value);
    await user.type(value, '15');
    await user.click(screen.getByRole('button', { name: 'Create code' }));
    await waitFor(() => expect(fetchMock.calls.some((c) => c.key === 'POST /api/bff/seller/discounts')).toBe(true));
    const body = JSON.parse(String(fetchMock.calls.find((c) => c.key === 'POST /api/bff/seller/discounts')!.init?.body));
    expect(body).toMatchObject({ code: 'TEES15', kind: 'percent', value: 1500 });
  });
});

describe('DataTable', () => {
  it('renders an empty state', () => {
    renderWithProviders(
      <DataTable caption="x" query={{ isLoading: false, error: null, data: [] }} columns={[]} rowKey={() => 1} empty="Nothing here" />,
    );
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });
});
