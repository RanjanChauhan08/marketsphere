'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { PageHeader } from '@/components/layout/PageHeader';
import { CaseTable, CaseThread } from '@/components/shared/Cases';
import { OrderDetailView } from '@/components/store/Account';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { DataTable } from '@/components/ui/DataTable';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { formatDateTime, inr, label } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import type { Order } from '@/lib/types';

type CaseRow = Parameters<typeof CaseTable>[0]['rows'][number];

export function CaseQueue() {
  const [status, setStatus] = useState('open');
  const [kind, setKind] = useState('');
  const qs = new URLSearchParams();
  if (status) qs.set('status', status);
  if (kind) qs.set('kind', kind);
  const cases = useData<CaseRow[]>(`support/cases${qs.size ? `?${qs}` : ''}`, { refetchInterval: 15_000 });
  return (
    <div>
      <PageHeader
        title="Support cases"
        description="Customer questions, delivery problems, refunds and disputes. Disputes are escalated to a marketplace administrator to resolve."
      />
      <div className="mb-3 flex flex-wrap gap-4 text-sm">
        <label className="inline-flex items-center gap-2">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
            {['', 'open', 'waiting_customer', 'escalated', 'resolved'].map((s) => (
              <option key={s} value={s}>
                {s ? label(s) : 'All'}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-2">
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
            {['', 'question', 'delivery', 'refund', 'dispute'].map((s) => (
              <option key={s} value={s}>
                {s ? label(s) : 'All'}
              </option>
            ))}
          </select>
        </label>
      </div>
      <QueryState isLoading={cases.isLoading} error={cases.error}>
        {cases.data?.length ? (
          <CaseTable rows={cases.data} base="/support/cases" />
        ) : (
          <EmptyState title="No cases" description="Nothing matches these filters." />
        )}
      </QueryState>
    </div>
  );
}

export function AgentCase({ id }: { id: string }) {
  return <CaseThread id={id} agent />;
}

interface LookupRow {
  id: string;
  number: string;
  status: string;
  total_cents: number;
  created_at: string;
  customer_name: string;
  customer_email: string;
}
export function OrderLookup() {
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const rows = useData<LookupRow[]>(term ? `support/orders?q=${encodeURIComponent(term)}` : null);
  return (
    <div className="space-y-4">
      <PageHeader title="Order lookup" description="Search by order number (MS-…) or the customer's exact email." />
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (q.trim().length >= 2) setTerm(q.trim());
        }}
      >
        <label htmlFor="lookup" className="sr-only">
          Order number or email
        </label>
        <input
          id="lookup"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="MS-100001 or asha@marketsphere.test"
          className={inputClassName}
        />
        <button type="submit" className={btn}>
          Search
        </button>
      </form>
      {term && (
        <DataTable
          caption="Matching orders"
          query={rows}
          rowKey={(r) => r.id}
          empty="No matching orders"
          columns={[
            {
              head: 'Order',
              cell: (r) => (
                <Link href={`/support/orders/${r.id}`} className="font-medium text-indigo-700 hover:underline">
                  {r.number}
                </Link>
              ),
            },
            {
              head: 'Customer',
              cell: (r) => (
                <>
                  {r.customer_name}
                  <span className="block text-xs text-slate-500">{r.customer_email}</span>
                </>
              ),
            },
            { head: 'Placed', cell: (r) => formatDateTime(r.created_at) },
            { head: 'Total', cell: (r) => inr(r.total_cents) },
            { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
          ]}
        />
      )}
    </div>
  );
}

function RefundForm({ order }: { order: Order }) {
  const refund = useAction('POST', { idempotent: true });
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [itemId, setItemId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const refundable = order.payment ? order.payment.amount_cents - order.payment.refunded_cents : 0;
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(null);
    const cents = Math.round(Number(amount) * 100);
    if (!(cents > 0)) return setError('Enter an amount.');
    if (cents > refundable) return setError(`At most ${inr(refundable)} can still be refunded.`);
    if (reason.trim().length < 3) return setError('Give a reason.');
    try {
      await refund.mutateAsync({
        path: `support/orders/${order.id}/refunds`,
        body: { amountCents: cents, reason, orderItemId: itemId || undefined },
      });
      setDone('Refund requested from SandPay. Its status updates when the provider confirms.');
      setAmount('');
      setReason('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not refund.');
    }
  }
  if (!order.payment || order.payment.status === 'pending' || refundable <= 0)
    return <p className="text-sm text-slate-600">Nothing refundable on this order.</p>;
  return (
    <form onSubmit={submit} className="space-y-2" aria-label="Issue refund">
      <FormAlert message={error} />
      {done && (
        <p role="status" className="text-sm text-green-700">
          {done}
        </p>
      )}
      <p className="text-sm">Still refundable: {inr(refundable)}</p>
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-sm">
          Amount (₹)
          <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className={inputClassName} />
        </label>
        <label className="text-sm">
          Item (charged to that seller)
          <select value={itemId} onChange={(e) => setItemId(e.target.value)} className={inputClassName}>
            <option value="">Whole order (goodwill)</option>
            {order.items.map((i) => (
              <option key={i.id} value={i.id}>
                {i.sku_code} — {i.seller_name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Reason
          <input value={reason} onChange={(e) => setReason(e.target.value)} className={inputClassName} />
        </label>
      </div>
      <button type="submit" className={btn} disabled={refund.isPending}>
        Issue refund
      </button>
      <p className="text-xs text-slate-500">
        Refunds can never exceed what was paid (database-enforced) and a retried click cannot refund twice.
      </p>
    </form>
  );
}

export function SupportOrder({ id }: { id: string }) {
  const o = useData<Order>(`support/orders/${id}`);
  return (
    <QueryState isLoading={o.isLoading} error={o.error}>
      {o.data && (
        <div className="space-y-6">
          <OrderDetailView order={o.data} staff />
          <Card title="Refund">
            <RefundForm order={o.data} />
          </Card>
        </div>
      )}
    </QueryState>
  );
}

interface ReviewRow {
  id: string;
  rating: number;
  title: string;
  body: string;
  status: string;
  moderation_note: string | null;
  created_at: string;
  product_title: string;
  author: string;
}
function Moderate({ r }: { r: ReviewRow }) {
  const mod = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const go = async (status: 'published' | 'hidden') => {
    setError(null);
    try {
      await mod.mutateAsync({
        path: `support/reviews/${r.id}/moderate`,
        body: { status, note: status === 'hidden' ? 'Violates review guidelines' : 'Reinstated after review' },
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update.');
    }
  };
  return (
    <div>
      {r.status === 'published' ? (
        <button type="button" className={btnSecondary} onClick={() => go('hidden')}>
          Hide
        </button>
      ) : (
        <button type="button" className={btnSecondary} onClick={() => go('published')}>
          Publish
        </button>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
export function ReviewModeration() {
  const [status, setStatus] = useState('');
  const all = useData<ReviewRow[]>('support/reviews');
  const rows = { ...all, data: status ? all.data?.filter((r) => r.status === status) : all.data };
  return (
    <div>
      <PageHeader
        title="Review moderation"
        description="Hide reviews that break the guidelines. Product ratings are recalculated automatically."
      />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        Status
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
          <option value="">All</option>
          <option value="published">Published</option>
          <option value="hidden">Hidden</option>
        </select>
      </label>
      <DataTable
        caption="Reviews"
        query={rows}
        rowKey={(r) => r.id}
        empty="No reviews"
        columns={[
          {
            head: 'Product',
            cell: (r) => (
              <>
                {r.product_title}
                <span className="block text-xs text-slate-500">by {r.author}</span>
              </>
            ),
          },
          { head: 'Rating', cell: (r) => `${r.rating}/5` },
          {
            head: 'Review',
            cell: (r) => (
              <>
                <strong>{r.title}</strong>
                <span className="block text-xs text-slate-600">{r.body}</span>
              </>
            ),
          },
          {
            head: 'Status',
            cell: (r) => (
              <>
                <StatusBadge status={r.status} />
                {r.moderation_note && <span className="block text-xs text-slate-500">{r.moderation_note}</span>}
              </>
            ),
          },
          { head: '', cell: (r) => <Moderate r={r} /> },
        ]}
      />
    </div>
  );
}
