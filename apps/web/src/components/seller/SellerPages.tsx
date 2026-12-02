'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useState, type ChangeEvent } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { PageHeader } from '@/components/layout/PageHeader';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { DataTable } from '@/components/ui/DataTable';
import { QueryState } from '@/components/ui/QueryState';
import { btnSecondary, Table } from '@/components/ui/Table';
import { ApiError, bff } from '@/lib/bff';
import { formatDate, formatDateTime, inr, label } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import { discountFormSchema } from '@/lib/validation/schemas';
import { useQueryClient } from '@tanstack/react-query';

function useErr() {
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, fallback = 'That did not work.') => {
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : fallback);
      return false;
    }
  };
  return { error, run };
}

// ------------------------------------------------------------------ inventory
interface InvRow {
  sku_id: string;
  sku_code: string;
  title: string;
  product_id: string;
  warehouse_code: string;
  on_hand: number;
  reserved: number;
  available: number;
  low: boolean;
}
export function SellerInventory() {
  const [low, setLow] = useState(false);
  const all = useData<InvRow[]>('seller/inventory');
  const inv = { ...all, data: low ? all.data?.filter((r) => r.low) : all.data };
  return (
    <div>
      <PageHeader
        title="Inventory"
        description="Stock per warehouse. Reserved units are held for unpaid checkouts and released automatically if payment does not arrive."
      />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        <input type="checkbox" checked={low} onChange={(e) => setLow(e.target.checked)} /> Only low stock
      </label>
      <DataTable
        caption="Stock levels"
        query={inv}
        rowKey={(r) => `${r.sku_id}-${r.warehouse_code}`}
        empty="No stock yet"
        columns={[
          { head: 'SKU', cell: (r) => <code>{r.sku_code}</code> },
          {
            head: 'Product',
            cell: (r) => (
              <Link href={`/seller/products/${r.product_id}`} className="text-indigo-700 hover:underline">
                {r.title}
              </Link>
            ),
          },
          { head: 'Warehouse', cell: (r) => r.warehouse_code },
          { head: 'On hand', cell: (r) => r.on_hand },
          { head: 'Reserved', cell: (r) => r.reserved },
          {
            head: 'Available',
            cell: (r) => (
              <span className={r.low ? 'font-semibold text-red-700' : ''}>
                {r.available}
                {r.low && ' (low)'}
              </span>
            ),
          },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ orders
interface SellerOrderRow {
  id: string;
  status: string;
  subtotal_cents: number;
  discount_cents: number;
  commission_cents: number;
  created_at: string;
  order_number: string;
  units: number;
  shipped_units: number;
}
interface SellerOrder extends SellerOrderRow {
  paid_at: string | null;
  ship_city: string;
  ship_pincode: string;
  items: {
    id: string;
    sku_code: string;
    product_title: string;
    quantity: number;
    unit_price_cents: number;
    discount_cents: number;
    line_total_cents: number;
    commission_cents: number;
    shipped_qty: number;
    returned_qty: number;
    warehouse_code: string;
  }[];
  shipments: { id: string; status: string; tracking_number: string | null; created_at: string; delivered_at: string | null }[];
}
export function SellerOrders() {
  const [status, setStatus] = useState('');
  const orders = useData<SellerOrderRow[]>(`seller/orders${status ? `?status=${status}` : ''}`);
  return (
    <div>
      <PageHeader title="Orders" description="Only your part of each order is shown. Customer contact details stay with the marketplace." />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        Status
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
          {['', 'awaiting_payment', 'to_fulfil', 'partially_shipped', 'shipped', 'delivered', 'cancelled'].map((s) => (
            <option key={s} value={s}>
              {s ? label(s) : 'All'}
            </option>
          ))}
        </select>
      </label>
      <DataTable
        caption="Your orders"
        query={orders}
        rowKey={(r) => r.id}
        empty="No orders"
        columns={[
          {
            head: 'Order',
            cell: (r) => (
              <Link href={`/seller/orders/${r.id}`} className="font-medium text-indigo-700 hover:underline">
                {r.order_number}
              </Link>
            ),
          },
          { head: 'Placed', cell: (r) => formatDateTime(r.created_at) },
          { head: 'Units shipped', cell: (r) => `${r.shipped_units}/${r.units}` },
          { head: 'Sales', cell: (r) => inr(r.subtotal_cents - r.discount_cents) },
          { head: 'Commission', cell: (r) => inr(r.commission_cents) },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
        ]}
      />
    </div>
  );
}

export function SellerOrderDetail({ id }: { id: string }) {
  const o = useData<SellerOrder>(`seller/orders/${id}`);
  return (
    <QueryState isLoading={o.isLoading} error={o.error}>
      {o.data && (
        <div className="space-y-4">
          <PageHeader
            title={`Order ${o.data.order_number}`}
            description={`Ship to ${o.data.ship_city} ${o.data.ship_pincode} · paid ${formatDateTime(o.data.paid_at)}`}
            actions={<StatusBadge status={o.data.status} />}
          />
          <Table caption="Items" head={['SKU', 'Product', 'Qty', 'Shipped', 'Returned', 'Warehouse', 'Line total', 'Commission']}>
            {o.data.items.map((i) => (
              <tr key={i.id}>
                <td className="px-3 py-2">
                  <code>{i.sku_code}</code>
                </td>
                <td className="px-3 py-2">{i.product_title}</td>
                <td className="px-3 py-2">{i.quantity}</td>
                <td className="px-3 py-2">{i.shipped_qty}</td>
                <td className="px-3 py-2">{i.returned_qty}</td>
                <td className="px-3 py-2">{i.warehouse_code}</td>
                <td className="px-3 py-2">{inr(i.line_total_cents)}</td>
                <td className="px-3 py-2">{inr(i.commission_cents)}</td>
              </tr>
            ))}
          </Table>
          <Card title="Shipments">
            {o.data.shipments.length ? (
              <ul className="space-y-1 text-sm">
                {o.data.shipments.map((s) => (
                  <li key={s.id}>
                    <StatusBadge status={s.status} /> {s.tracking_number ?? 'label pending'} · {formatDateTime(s.created_at)}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate-600">Not shipped yet. The warehouse team packs and ships from the pick list.</p>
            )}
          </Card>
        </div>
      )}
    </QueryState>
  );
}

// ------------------------------------------------------------------ returns
interface ReturnRow {
  id: string;
  number: string;
  status: string;
  quantity: number;
  reason: string;
  details: string | null;
  decision_note: string | null;
  refund_cents: number | null;
  created_at: string;
  sku_code: string;
  product_title: string;
  order_number: string;
}
function ReturnDecision({ r }: { r: ReturnRow }) {
  const decide = useAction('POST');
  const [note, setNote] = useState('');
  const { error, run } = useErr();
  if (r.status !== 'requested') return <span className="text-xs text-slate-600">{r.decision_note ?? '—'}</span>;
  return (
    <div className="space-y-1">
      <label className="sr-only" htmlFor={`note-${r.id}`}>
        Note
      </label>
      <input
        id={`note-${r.id}`}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Note (optional)"
        className={`${inputClassName} w-44`}
      />
      <div className="flex gap-1">
        <button
          type="button"
          className={btnSecondary}
          onClick={() =>
            run(() => decide.mutateAsync({ path: `seller/returns/${r.id}/decision`, body: { approve: true, note: note || undefined } }))
          }
        >
          Approve
        </button>
        <button
          type="button"
          className={btnSecondary}
          onClick={() =>
            run(() =>
              decide.mutateAsync({ path: `seller/returns/${r.id}/decision`, body: { approve: false, note: note || 'Outside policy' } }),
            )
          }
        >
          Reject
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
export function SellerReturns() {
  const rows = useData<ReturnRow[]>('seller/returns');
  return (
    <div>
      <PageHeader
        title="Returns"
        description="Approve or reject return requests. Refunds are issued when the warehouse receives the item."
      />
      <DataTable
        caption="Return requests"
        query={rows}
        rowKey={(r) => r.id}
        empty="No returns"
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
                <span className="block text-xs text-slate-500">{r.sku_code}</span>
              </>
            ),
          },
          {
            head: 'Reason',
            cell: (r) => (
              <>
                {label(r.reason)}
                {r.details && <span className="block text-xs text-slate-500">{r.details}</span>}
              </>
            ),
          },
          { head: 'Refund', cell: (r) => inr(r.refund_cents) },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          { head: 'Decision', cell: (r) => <ReturnDecision r={r} /> },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ discounts (sellers and admins)
interface DiscountRow {
  id: string;
  code: string;
  description: string;
  kind: string;
  value: number;
  min_subtotal_cents: number;
  max_redemptions: number | null;
  redemptions_count: number;
  active: boolean;
  seller_name?: string | null;
}
const discountValue = (d: DiscountRow) =>
  d.kind === 'percent' ? `${d.value / 100}%` : d.kind === 'fixed' ? inr(d.value) : 'Free shipping';

export function Discounts({ scope }: { scope: 'seller' | 'admin' }) {
  const rows = useData<DiscountRow[]>(`${scope}/discounts`);
  const create = useAction('POST', { idempotent: true });
  const deactivate = useAction('POST');
  const { error, run } = useErr();
  const form = useForm<z.input<typeof discountFormSchema>>({
    resolver: zodResolver(discountFormSchema),
    defaultValues: { code: '', description: '', kind: 'percent', value: 10, minSubtotal: 0, maxRedemptions: '' },
  });
  async function submit(values: z.input<typeof discountFormSchema>) {
    const v = discountFormSchema.parse(values);
    const ok = await run(() =>
      create.mutateAsync({
        path: `${scope}/discounts`,
        body: {
          code: v.code,
          description: v.description,
          kind: v.kind,
          value: v.kind === 'percent' ? Math.round(v.value * 100) : v.kind === 'fixed' ? Math.round(v.value * 100) : 0,
          minSubtotalCents: Math.round(v.minSubtotal * 100),
          maxRedemptions: v.maxRedemptions === '' ? undefined : v.maxRedemptions,
        },
      }),
    );
    if (ok) form.reset();
  }
  return (
    <div className="space-y-6">
      <PageHeader
        title="Discounts"
        description={
          scope === 'seller'
            ? 'Codes that apply to your products only. The redemption cap is enforced in the database, so a code can never be over-used.'
            : 'Marketplace-wide codes (funded by the marketplace).'
        }
      />
      <Card title="New discount code">
        <form onSubmit={form.handleSubmit(submit)} noValidate className="grid gap-3 sm:grid-cols-3" aria-label="New discount">
          <div className="sm:col-span-3">
            <FormAlert message={error} />
          </div>
          <Field id="d-code" label="Code" error={form.formState.errors.code?.message} required>
            {(p) => <input {...p} {...form.register('code')} className={inputClassName} />}
          </Field>
          <Field id="d-kind" label="Type">
            {(p) => (
              <select {...p} {...form.register('kind')} className={inputClassName}>
                <option value="percent">Percent off</option>
                <option value="fixed">Fixed amount off (₹)</option>
                <option value="free_shipping">Free shipping</option>
              </select>
            )}
          </Field>
          <Field id="d-value" label="Value" hint="% or ₹" error={form.formState.errors.value?.message}>
            {(p) => <input {...p} {...form.register('value')} inputMode="decimal" className={inputClassName} />}
          </Field>
          <Field id="d-desc" label="Description" error={form.formState.errors.description?.message} required>
            {(p) => <input {...p} {...form.register('description')} className={inputClassName} />}
          </Field>
          <Field id="d-min" label="Minimum order (₹)" error={form.formState.errors.minSubtotal?.message}>
            {(p) => <input {...p} {...form.register('minSubtotal')} inputMode="decimal" className={inputClassName} />}
          </Field>
          <Field id="d-max" label="Total uses (blank = unlimited)" error={form.formState.errors.maxRedemptions?.message}>
            {(p) => <input {...p} {...form.register('maxRedemptions')} inputMode="numeric" className={inputClassName} />}
          </Field>
          <div>
            <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Creating…" fullWidth={false}>
              Create code
            </SubmitButton>
          </div>
        </form>
      </Card>
      <DataTable
        caption="Discount codes"
        query={rows}
        rowKey={(r) => r.id}
        empty="No discount codes"
        columns={[
          {
            head: 'Code',
            cell: (r) => (
              <>
                <code>{r.code}</code>
                <span className="block text-xs text-slate-500">{r.description}</span>
              </>
            ),
          },
          ...(scope === 'admin' ? [{ head: 'Funded by', cell: (r: DiscountRow) => r.seller_name ?? 'Marketplace' }] : []),
          { head: 'Value', cell: discountValue },
          { head: 'Min order', cell: (r) => inr(r.min_subtotal_cents) },
          { head: 'Used', cell: (r) => `${r.redemptions_count}${r.max_redemptions ? ` / ${r.max_redemptions}` : ''}` },
          { head: 'Status', cell: (r) => <StatusBadge status={r.active ? 'active' : 'archived'} /> },
          {
            head: '',
            cell: (r) =>
              r.active && (
                <button
                  type="button"
                  className={btnSecondary}
                  onClick={() => run(() => deactivate.mutateAsync({ path: `${scope}/discounts/${r.id}/deactivate` }))}
                >
                  Deactivate
                </button>
              ),
          },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ feeds
interface FeedRow {
  id: string;
  kind: string;
  status: string;
  rows_total: number | null;
  rows_applied: number | null;
  rows_rejected: number | null;
  created_at: string;
  original_name: string | null;
  error_count: number;
}
interface FeedDetail extends FeedRow {
  errors: { row: number; field?: string; message: string }[];
}
function FeedErrors({ id }: { id: string }) {
  const f = useData<FeedDetail>(`seller/feeds/${id}`);
  return f.data?.errors?.length ? (
    <ul className="mt-1 max-h-40 overflow-auto text-xs text-red-700">
      {f.data.errors.slice(0, 50).map((e, i) => (
        <li key={i}>
          Row {e.row}
          {e.field ? ` (${e.field})` : ''}: {e.message}
        </li>
      ))}
    </ul>
  ) : null;
}
export function SellerFeeds() {
  const qc = useQueryClient();
  const feeds = useData<FeedRow[]>('seller/feeds', { refetchInterval: 3000 });
  const [kind, setKind] = useState<'price' | 'catalog'>('price');
  const [open, setOpen] = useState<string | null>(null);
  const { error, run } = useErr();
  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.csv') || file.size > 5 * 1024 * 1024)
      return void run(async () => {
        throw new ApiError(400, 'BAD_FILE', 'Choose a CSV file up to 5 MB.');
      });
    await run(async () => {
      const up = await bff<{ data: { id: string } }>('seller/uploads', {
        method: 'POST',
        file: { body: file, contentType: 'text/csv', name: file.name },
      });
      await bff('seller/feeds', { method: 'POST', body: { uploadId: up.data.id, kind } });
      await qc.invalidateQueries();
    }, 'Upload failed.');
  }
  return (
    <div className="space-y-6">
      <PageHeader
        title="Bulk feeds"
        description="Upload a CSV to update prices or create products in bulk. Feeds are validated row by row by the pricing engine; bad rows are reported and skipped, and re-uploading the same file is a no-op."
      />
      <Card title="Upload a feed">
        <FormAlert message={error} />
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label>
            Feed type{' '}
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as 'price' | 'catalog')}
              className="rounded-md border border-slate-300 px-2 py-1"
            >
              <option value="price">Price update (sku_code, price, compare_at)</option>
              <option value="catalog">Catalog (title, category_slug, sku_code, price, …)</option>
            </select>
          </label>
          <label>
            CSV file
            <input type="file" accept=".csv,text/csv" onChange={upload} className="block" />
          </label>
        </div>
      </Card>
      <DataTable
        caption="Feed imports"
        query={feeds}
        rowKey={(r) => r.id}
        empty="No feeds uploaded"
        columns={[
          { head: 'File', cell: (r) => r.original_name ?? '—' },
          { head: 'Type', cell: (r) => label(r.kind) },
          { head: 'Uploaded', cell: (r) => formatDateTime(r.created_at) },
          {
            head: 'Rows',
            cell: (r) =>
              r.rows_total == null ? '—' : `${r.rows_applied ?? 0} applied · ${r.rows_rejected ?? 0} rejected of ${r.rows_total}`,
          },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          {
            head: 'Errors',
            cell: (r) =>
              r.error_count > 0 ? (
                <div>
                  <button type="button" className="text-indigo-700 underline" onClick={() => setOpen(open === r.id ? null : r.id)}>
                    {r.error_count} errors
                  </button>
                  {open === r.id && <FeedErrors id={r.id} />}
                </div>
              ) : (
                '—'
              ),
          },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ settlements
interface SettlementRow {
  id: string;
  period_start: string;
  period_end: string;
  gross_cents: number;
  commission_cents: number;
  refunds_cents: number;
  net_cents: number;
  status: string;
  paid_reference: string | null;
  seller_name?: string;
}
interface SettlementDetail extends SettlementRow {
  lines: {
    kind: string;
    amount_cents: number;
    commission_cents: number;
    sku_code: string | null;
    product_title: string | null;
    order_number: string | null;
  }[];
}
export const settlementColumns = [
  { head: 'Period', cell: (r: SettlementRow) => `${formatDate(r.period_start)} – ${formatDate(r.period_end)}` },
  { head: 'Gross sales', cell: (r: SettlementRow) => inr(r.gross_cents) },
  { head: 'Commission', cell: (r: SettlementRow) => inr(r.commission_cents) },
  { head: 'Refunds', cell: (r: SettlementRow) => inr(r.refunds_cents) },
  { head: 'Net payout', cell: (r: SettlementRow) => <strong>{inr(r.net_cents)}</strong> },
  {
    head: 'Status',
    cell: (r: SettlementRow) => (
      <>
        <StatusBadge status={r.status} />
        {r.paid_reference && <span className="block text-xs text-slate-500">{r.paid_reference}</span>}
      </>
    ),
  },
];
export type { SettlementRow };

export function SellerSettlements() {
  const rows = useData<SettlementRow[]>('seller/settlements');
  const [open, setOpen] = useState<string | null>(null);
  const detail = useData<SettlementDetail>(open ? `seller/settlements/${open}` : null);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Settlements"
        description="Payouts per period: sales minus commission minus refunds, computed by the settlement engine from the order ledger."
      />
      <DataTable
        caption="Settlements"
        query={rows}
        rowKey={(r) => r.id}
        empty="No settlements yet"
        columns={[
          ...settlementColumns,
          {
            head: '',
            cell: (r) => (
              <button type="button" className={btnSecondary} onClick={() => setOpen(r.id)}>
                Lines
              </button>
            ),
          },
        ]}
      />
      {open && (
        <Card title="Settlement lines">
          <QueryState isLoading={detail.isLoading} error={detail.error}>
            <Table caption="Lines" head={['Kind', 'Order', 'Item', 'Amount', 'Commission']}>
              {detail.data?.lines.map((l, i) => (
                <tr key={i}>
                  <td className="px-3 py-2">{label(l.kind)}</td>
                  <td className="px-3 py-2">{l.order_number ?? '—'}</td>
                  <td className="px-3 py-2">{l.product_title ?? '—'}</td>
                  <td className="px-3 py-2">{inr(l.amount_cents)}</td>
                  <td className="px-3 py-2">{inr(l.commission_cents)}</td>
                </tr>
              ))}
            </Table>
          </QueryState>
        </Card>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ reviews
interface ReviewRow {
  id: string;
  rating: number;
  title: string;
  body: string;
  seller_reply: string | null;
  status: string;
  created_at: string;
  product_title: string;
}
function ReplyBox({ r }: { r: ReviewRow }) {
  const reply = useAction('POST');
  const [text, setText] = useState('');
  const { error, run } = useErr();
  if (r.seller_reply) return <p className="text-xs text-slate-700">Your reply: {r.seller_reply}</p>;
  return (
    <form
      className="flex gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim().length >= 2) void run(() => reply.mutateAsync({ path: `seller/reviews/${r.id}/reply`, body: { reply: text } }));
      }}
    >
      <label className="sr-only" htmlFor={`rep-${r.id}`}>
        Reply
      </label>
      <input
        id={`rep-${r.id}`}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Public reply"
        className={inputClassName}
      />
      <button type="submit" className={btnSecondary}>
        Reply
      </button>
      {error && (
        <p role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </form>
  );
}
export function SellerReviews() {
  const rows = useData<ReviewRow[]>('seller/reviews');
  return (
    <div>
      <PageHeader title="Reviews" description="Verified-purchase reviews of your products. You can reply publicly once." />
      <DataTable
        caption="Reviews"
        query={rows}
        rowKey={(r) => r.id}
        empty="No reviews yet"
        columns={[
          { head: 'Product', cell: (r) => r.product_title },
          { head: 'Rating', cell: (r) => `${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}` },
          {
            head: 'Review',
            cell: (r) => (
              <>
                <strong>{r.title}</strong>
                <span className="block text-xs text-slate-600">{r.body}</span>
              </>
            ),
          },
          { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          { head: 'Reply', cell: (r) => <ReplyBox r={r} /> },
        ]}
      />
    </div>
  );
}
