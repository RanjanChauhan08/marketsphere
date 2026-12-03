'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { PageHeader } from '@/components/layout/PageHeader';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { DataTable } from '@/components/ui/DataTable';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { formatDateTime, label } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import { stockMoveSchema } from '@/lib/validation/schemas';

interface WarehouseRow {
  id: string;
  code: string;
  name: string;
  city: string;
}

function useWarehouse() {
  const list = useData<WarehouseRow[]>('warehouse/warehouses');
  const [id, setId] = useState('');
  const picker = (
    <label className="mb-3 inline-flex items-center gap-2 text-sm">
      Warehouse
      <select value={id} onChange={(e) => setId(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
        <option value="">All my warehouses</option>
        {list.data?.map((w) => (
          <option key={w.id} value={w.id}>
            {w.code} — {w.name}
          </option>
        ))}
      </select>
    </label>
  );
  return { id, list: list.data ?? [], picker, qs: id ? `?warehouseId=${id}` : '' };
}

// ------------------------------------------------------------------ pick & pack
interface QueueItem {
  orderItemId: string;
  skuCode: string;
  title: string;
  quantity: number;
  shipped: number;
  remaining: number;
  warehouseCode: string;
}
interface QueueRow {
  seller_order_id: string;
  order_number: string;
  paid_at: string;
  seller_name: string;
  status: string;
  items: QueueItem[];
}

function PackCard({ row, onShipped }: { row: QueueRow; onShipped: (msg: string) => void }) {
  const ship = useAction('POST', { idempotent: true });
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(row.items.map((i) => [i.orderItemId, i.remaining])));
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  async function submit() {
    setError(null);
    const items = row.items
      .filter((i) => (qty[i.orderItemId] ?? 0) > 0)
      .map((i) => ({ orderItemId: i.orderItemId, quantity: qty[i.orderItemId]! }));
    if (!items.length) return setError('Pick at least one unit.');
    try {
      await ship.mutateAsync({ path: 'warehouse/shipments', body: { sellerOrderId: row.seller_order_id, items } });
      const msg = `Shipment created for ${row.order_number} — a label is being requested from SandShip.`;
      setDone(msg);
      onShipped(msg);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the shipment.');
    }
  }
  return (
    <Card title={`${row.order_number} · ${row.seller_name}`}>
      <p className="mb-2 text-xs text-slate-500">
        Paid {formatDateTime(row.paid_at)} · <StatusBadge status={row.status} />
      </p>
      <FormAlert message={error} />
      {done && (
        <p role="status" className="text-sm text-green-700">
          {done}
        </p>
      )}
      <ul className="space-y-2 text-sm">
        {row.items.map((i) => (
          <li key={i.orderItemId} className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <code>{i.skuCode}</code> {i.title}{' '}
              <span className="text-xs text-slate-500">
                ({i.warehouseCode}; {i.shipped}/{i.quantity} shipped)
              </span>
            </span>
            <label className="text-xs">
              Pack{' '}
              <input
                type="number"
                min={0}
                max={i.remaining}
                value={qty[i.orderItemId] ?? 0}
                onChange={(e) => setQty({ ...qty, [i.orderItemId]: Math.max(0, Math.min(i.remaining, Number(e.target.value) || 0)) })}
                className="w-16 rounded-md border border-slate-300 px-2 py-1"
                aria-label={`Units of ${i.skuCode} to pack`}
              />
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className={`${btn} mt-3`} onClick={submit} disabled={ship.isPending}>
        Pack &amp; ship
      </button>
      <p className="mt-1 text-xs text-slate-500">Pack fewer units for a partial shipment; the rest stays on the list.</p>
    </Card>
  );
}

export function PickPack() {
  const w = useWarehouse();
  const queue = useData<QueueRow[]>(`warehouse/queue${w.qs}`, { refetchInterval: 10_000 });
  const [shipped, setShipped] = useState<string | null>(null);
  return (
    <div>
      <PageHeader title="Pick & pack" description="Paid orders waiting to ship from your warehouses, oldest first." />
      {shipped && (
        <p role="status" className="mb-3 rounded-md bg-green-50 px-3 py-2 text-sm text-green-800">
          {shipped}
        </p>
      )}
      {w.picker}
      <QueryState isLoading={queue.isLoading} error={queue.error}>
        {queue.data?.length ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {queue.data.map((r) => (
              <PackCard key={r.seller_order_id} row={r} onShipped={setShipped} />
            ))}
          </div>
        ) : (
          <EmptyState title="Nothing to pack" description="New paid orders appear here automatically." />
        )}
      </QueryState>
    </div>
  );
}

// ------------------------------------------------------------------ stock
interface StockRow {
  sku_id: string;
  sku_code: string;
  title: string;
  seller_name: string;
  warehouse_id: string;
  warehouse_code: string;
  on_hand: number;
  reserved: number;
  available: number;
  low_stock_threshold: number;
}
interface SkuHit {
  id: string;
  sku_code: string;
  title: string;
  seller_name: string;
}
type MoveValues = z.input<typeof stockMoveSchema>;

function StockMoveForm({
  warehouses,
  preset,
  onDone,
}: {
  warehouses: WarehouseRow[];
  preset: { skuId: string; skuCode: string; warehouseId: string } | null;
  onDone: () => void;
}) {
  const move = useAction('POST', { idempotent: true });
  const [find, setFind] = useState('');
  const hits = useData<SkuHit[]>(!preset && find.trim().length >= 2 ? `warehouse/skus?q=${encodeURIComponent(find.trim())}` : null);
  const [sku, setSku] = useState<{ id: string; code: string } | null>(preset ? { id: preset.skuId, code: preset.skuCode } : null);
  const [warehouseId, setWarehouseId] = useState(preset?.warehouseId ?? warehouses[0]?.id ?? '');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<MoveValues>({ resolver: zodResolver(stockMoveSchema), defaultValues: { kind: 'receive', quantity: 1, reason: '' } });
  async function submit(values: MoveValues) {
    setError(null);
    const v = stockMoveSchema.parse(values);
    if (!sku) return setError('Choose a SKU.');
    if (!warehouseId) return setError('Choose a warehouse.');
    // Receipts and write-offs are entered as positive unit counts (the API applies the sign); corrections are ±.
    const quantity = v.kind === 'adjust' ? v.quantity : Math.abs(v.quantity);
    try {
      await move.mutateAsync({
        path: 'warehouse/stock/movements',
        body: { skuId: sku.id, warehouseId, kind: v.kind, quantity, reason: v.reason },
      });
      form.reset();
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not record the movement.');
    }
  }
  return (
    <form onSubmit={form.handleSubmit(submit)} noValidate className="space-y-3" aria-label="Record stock movement">
      <FormAlert message={error} />
      {sku ? (
        <p className="text-sm">
          SKU <code>{sku.code}</code>{' '}
          {!preset && (
            <button type="button" className="text-indigo-700 underline" onClick={() => setSku(null)}>
              change
            </button>
          )}
        </p>
      ) : (
        <div>
          <label htmlFor="sku-find" className="text-sm font-medium">
            Find SKU
          </label>
          <input
            id="sku-find"
            value={find}
            onChange={(e) => setFind(e.target.value)}
            placeholder="SKU code or product name"
            className={inputClassName}
          />
          <ul className="mt-1 text-sm">
            {hits.data?.map((h) => (
              <li key={h.id}>
                <button type="button" className="text-indigo-700 hover:underline" onClick={() => setSku({ id: h.id, code: h.sku_code })}>
                  {h.sku_code} — {h.title} ({h.seller_name})
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-4">
        <Field id="mv-wh" label="Warehouse">
          {(p) => (
            <select {...p} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className={inputClassName}>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.code}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field id="mv-kind" label="Movement">
          {(p) => (
            <select {...p} {...form.register('kind')} className={inputClassName}>
              <option value="receive">Receive goods</option>
              <option value="adjust">Count correction (±)</option>
              <option value="damage">Write off damaged</option>
            </select>
          )}
        </Field>
        <Field id="mv-qty" label="Units" error={form.formState.errors.quantity?.message}>
          {(p) => <input {...p} {...form.register('quantity')} type="number" className={inputClassName} />}
        </Field>
        <Field id="mv-reason" label="Reason / delivery note" error={form.formState.errors.reason?.message} required>
          {(p) => <input {...p} {...form.register('reason')} className={inputClassName} />}
        </Field>
      </div>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Saving…" fullWidth={false}>
        Record movement
      </SubmitButton>
      <p className="text-xs text-slate-500">
        Stock can never drop below what is reserved for open checkouts; every movement is written to the append-only ledger.
      </p>
    </form>
  );
}

export function StockPage() {
  const w = useWarehouse();
  const [q, setQ] = useState('');
  const [low, setLow] = useState(false);
  const [preset, setPreset] = useState<{ skuId: string; skuCode: string; warehouseId: string } | null>(null);
  const params = new URLSearchParams();
  if (w.id) params.set('warehouseId', w.id);
  if (q.trim()) params.set('q', q.trim());
  if (low) params.set('lowOnly', 'true');
  const stock = useData<StockRow[]>(`warehouse/stock${params.size ? `?${params}` : ''}`);
  return (
    <div className="space-y-6">
      <PageHeader title="Stock" description="On hand, reserved for checkouts, and available to sell." />
      <Card title={preset ? `Adjust ${preset.skuCode}` : 'Receive or adjust stock'}>
        {w.list.length > 0 && (
          <StockMoveForm
            key={preset ? `${preset.skuId}-${preset.warehouseId}` : 'new'}
            warehouses={w.list}
            preset={preset}
            onDone={() => setPreset(null)}
          />
        )}
        {preset && (
          <button type="button" className={`${btnSecondary} mt-2`} onClick={() => setPreset(null)}>
            Clear selection
          </button>
        )}
      </Card>
      <div className="flex flex-wrap items-center gap-4">
        {w.picker}
        <label className="mb-3 text-sm">
          <span className="sr-only">Search stock</span>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search SKU or product"
            className="rounded-md border border-slate-300 px-2 py-1"
          />
        </label>
        <label className="mb-3 inline-flex items-center gap-2 text-sm">
          <input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /> Low stock only
        </label>
      </div>
      <DataTable
        caption="Stock levels"
        query={stock}
        rowKey={(r) => `${r.sku_id}-${r.warehouse_id}`}
        empty="No stock rows"
        columns={[
          { head: 'Warehouse', cell: (r) => r.warehouse_code },
          {
            head: 'SKU',
            cell: (r) => (
              <>
                <code>{r.sku_code}</code>
                <span className="block text-xs text-slate-500">
                  {r.title} · {r.seller_name}
                </span>
              </>
            ),
          },
          { head: 'On hand', cell: (r) => r.on_hand },
          { head: 'Reserved', cell: (r) => r.reserved },
          {
            head: 'Available',
            cell: (r) => <span className={r.available <= r.low_stock_threshold ? 'font-semibold text-red-700' : ''}>{r.available}</span>,
          },
          {
            head: '',
            cell: (r) => (
              <button
                type="button"
                className={btnSecondary}
                onClick={() => setPreset({ skuId: r.sku_id, skuCode: r.sku_code, warehouseId: r.warehouse_id })}
              >
                Adjust
              </button>
            ),
          },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ shipments
interface ShipmentRow {
  id: string;
  status: string;
  tracking_number: string | null;
  created_at: string;
  updated_at: string;
  delivered_at: string | null;
  order_number: string;
  warehouse_code: string;
  units: number;
}
export function ShipmentsPage() {
  const w = useWarehouse();
  const [status, setStatus] = useState('');
  const qs = new URLSearchParams();
  if (w.id) qs.set('warehouseId', w.id);
  if (status) qs.set('status', status);
  const rows = useData<ShipmentRow[]>(`warehouse/shipments${qs.size ? `?${qs}` : ''}`, { refetchInterval: 10_000 });
  return (
    <div>
      <PageHeader
        title="Shipments"
        description="Status comes from SandShip tracking webhooks (signed, de-duplicated, out-of-order events ignored). A reconciler polls the carrier if a callback is lost."
      />
      <div className="flex flex-wrap gap-4">
        {w.picker}
        <label className="mb-3 inline-flex items-center gap-2 text-sm">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
            {['', 'label_pending', 'label_created', 'in_transit', 'out_for_delivery', 'delivered', 'exception'].map((s) => (
              <option key={s} value={s}>
                {s ? label(s) : 'All'}
              </option>
            ))}
          </select>
        </label>
      </div>
      <DataTable
        caption="Shipments"
        query={rows}
        rowKey={(r) => r.id}
        empty="No shipments"
        columns={[
          { head: 'Order', cell: (r) => r.order_number },
          { head: 'Warehouse', cell: (r) => r.warehouse_code },
          { head: 'Units', cell: (r) => r.units },
          { head: 'Tracking', cell: (r) => r.tracking_number ?? '—' },
          { head: 'Updated', cell: (r) => formatDateTime(r.updated_at) },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ returns in
interface ReturnIn {
  id: string;
  number: string;
  status: string;
  quantity: number;
  reason: string;
  details: string | null;
  sku_code: string;
  product_title: string;
  warehouse_code: string;
  order_number: string;
}
function ReceiveButtons({ r }: { r: ReturnIn }) {
  const receive = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const go = async (restock: boolean) => {
    setError(null);
    try {
      await receive.mutateAsync({
        path: `warehouse/returns/${r.id}/receive`,
        body: { restock, note: restock ? 'Resaleable' : 'Damaged — written off' },
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not receive.');
    }
  };
  return (
    <div className="flex flex-wrap gap-1">
      <button type="button" className={btnSecondary} onClick={() => go(true)} disabled={receive.isPending}>
        Received · restock
      </button>
      <button type="button" className={btnSecondary} onClick={() => go(false)} disabled={receive.isPending}>
        Received · damaged
      </button>
      {error && (
        <p role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
export function ReturnsIn() {
  const w = useWarehouse();
  const rows = useData<ReturnIn[]>(`warehouse/returns${w.qs}`);
  return (
    <div>
      <PageHeader
        title="Returns in"
        description="Approved returns on their way back. Receiving one issues the refund (once, idempotently) and optionally puts the units back in stock."
      />
      {w.picker}
      <DataTable
        caption="Approved returns"
        query={rows}
        rowKey={(r) => r.id}
        empty="No returns expected"
        columns={[
          {
            head: 'Return',
            cell: (r) => (
              <>
                {r.number}
                <span className="block text-xs text-slate-500">{r.order_number}</span>
              </>
            ),
          },
          {
            head: 'Item',
            cell: (r) => (
              <>
                {r.product_title} × {r.quantity}
                <span className="block text-xs text-slate-500">
                  {r.sku_code} · {r.warehouse_code}
                </span>
              </>
            ),
          },
          { head: 'Reason', cell: (r) => label(r.reason) },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          { head: '', cell: (r) => <ReceiveButtons r={r} /> },
        ]}
      />
    </div>
  );
}
