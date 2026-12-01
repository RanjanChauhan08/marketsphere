'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btnDanger, btnSecondary, LoadMore, Table } from '@/components/ui/Table';
import { ApiError, bff, newIdempotencyKey } from '@/lib/bff';
import { formatDateTime, inr, label } from '@/lib/format';
import { useAction, useData, usePaged } from '@/lib/queries';
import type { Order, OrderItem } from '@/lib/types';
import { cardSchema, returnFormSchema, reviewFormSchema, TEST_CARDS } from '@/lib/validation/schemas';
import { useQueryClient } from '@tanstack/react-query';

interface OrderRow {
  id: string;
  number: string;
  status: string;
  total_cents: number;
  created_at: string;
  item_count: number;
}

export function AccountNav() {
  return (
    <nav aria-label="My account" className="mb-6 flex gap-4 border-b border-slate-200 pb-2 text-sm">
      <Link href="/account" className="hover:underline">
        Orders
      </Link>
      <Link href="/account/returns" className="hover:underline">
        Returns
      </Link>
      <Link href="/account/support" className="hover:underline">
        Help &amp; support
      </Link>
    </nav>
  );
}

export function OrderList() {
  const orders = usePaged<OrderRow>('orders');
  const rows = orders.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div>
      <h1 className="mb-2 text-2xl font-semibold">My orders</h1>
      <AccountNav />
      <QueryState isLoading={orders.isLoading} error={orders.error}>
        {rows.length ? (
          <>
            <Table caption="Your orders" head={['Order', 'Placed', 'Items', 'Total', 'Status']}>
              {rows.map((o) => (
                <tr key={o.id}>
                  <td className="px-3 py-2">
                    <Link href={`/account/orders/${o.id}`} className="font-medium text-indigo-700 hover:underline">
                      {o.number}
                    </Link>
                  </td>
                  <td className="px-3 py-2">{formatDateTime(o.created_at)}</td>
                  <td className="px-3 py-2">{o.item_count}</td>
                  <td className="px-3 py-2">{inr(o.total_cents)}</td>
                  <td className="px-3 py-2">
                    <StatusBadge status={o.status} />
                  </td>
                </tr>
              ))}
            </Table>
            <LoadMore hasNext={Boolean(orders.hasNextPage)} fetching={orders.isFetchingNextPage} onClick={() => orders.fetchNextPage()} />
          </>
        ) : (
          <EmptyState title="No orders yet" description="When you buy something it will appear here." />
        )}
      </QueryState>
    </div>
  );
}

/** Sandbox card form. Card details go to SandPay through the API and are never stored. */
export function PayForm({ order }: { order: Order }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const key = useRef(newIdempotencyKey());
  const form = useForm<z.input<typeof cardSchema>>({
    resolver: zodResolver(cardSchema),
    defaultValues: { cardNumber: '4242 4242 4242 4242', expMonth: 12, expYear: 2030, cvc: '123' },
  });
  async function pay(values: z.input<typeof cardSchema>) {
    setError(null);
    setNotice(null);
    try {
      const parsed = cardSchema.parse(values);
      const res = await bff<{ data: { status: string; failureCode: string | null } }>(`orders/${order.id}/pay`, {
        method: 'POST',
        idempotencyKey: key.current,
        body: parsed,
      });
      key.current = newIdempotencyKey();
      if (res.data.status === 'failed') setError(`Payment failed (${label(res.data.failureCode ?? 'declined')}). Try another test card.`);
      if (res.data.status === 'processing') setNotice('Payment is processing; this page updates when the bank confirms.');
      await qc.invalidateQueries();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Payment could not be completed.');
    }
  }
  return (
    <Card title={`Pay ${inr(order.total_cents)}`}>
      <form onSubmit={form.handleSubmit(pay)} noValidate className="space-y-3" aria-label="Payment">
        <p className="text-sm text-slate-600">
          SandPay sandbox — use a test card. Your items are held until {formatDateTime(order.payment_expires_at)}.
        </p>
        <ul className="text-xs text-slate-500">
          {TEST_CARDS.map((c) => (
            <li key={c.number}>
              <code>{c.number}</code> — {c.label}
            </li>
          ))}
        </ul>
        <FormAlert message={error} />
        {notice && (
          <p role="status" className="text-sm text-indigo-700">
            {notice}
          </p>
        )}
        <Field id="card-number" label="Card number" error={form.formState.errors.cardNumber?.message} required>
          {(p) => <input {...p} {...form.register('cardNumber')} inputMode="numeric" autoComplete="off" className={inputClassName} />}
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field id="exp-month" label="Month" error={form.formState.errors.expMonth?.message} required>
            {(p) => <input {...p} {...form.register('expMonth')} inputMode="numeric" className={inputClassName} />}
          </Field>
          <Field id="exp-year" label="Year" error={form.formState.errors.expYear?.message} required>
            {(p) => <input {...p} {...form.register('expYear')} inputMode="numeric" className={inputClassName} />}
          </Field>
          <Field id="cvc" label="CVC" error={form.formState.errors.cvc?.message} required>
            {(p) => <input {...p} {...form.register('cvc')} inputMode="numeric" autoComplete="off" className={inputClassName} />}
          </Field>
        </div>
        <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Paying…">
          Pay {inr(order.total_cents)}
        </SubmitButton>
      </form>
    </Card>
  );
}

function ReturnForm({ item, onDone }: { item: OrderItem; onDone: () => void }) {
  const action = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.input<typeof returnFormSchema>>({
    resolver: zodResolver(returnFormSchema),
    defaultValues: { quantity: 1, reason: 'damaged', details: '' },
  });
  async function submit(v: z.input<typeof returnFormSchema>) {
    setError(null);
    try {
      await action.mutateAsync({ path: 'account/returns', body: { orderItemId: item.id, ...returnFormSchema.parse(v) } });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not request the return.');
    }
  }
  return (
    <form
      onSubmit={form.handleSubmit(submit)}
      noValidate
      className="mt-2 space-y-2 rounded-md bg-slate-50 p-3"
      aria-label={`Return ${item.product_title}`}
    >
      <FormAlert message={error} />
      <div className="grid gap-2 sm:grid-cols-2">
        <Field id={`rq-${item.id}`} label="Quantity" error={form.formState.errors.quantity?.message}>
          {(p) => (
            <select {...p} {...form.register('quantity')} className={inputClassName}>
              {Array.from({ length: item.shipped_qty - item.returned_qty }, (_, i) => i + 1).map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          )}
        </Field>
        <Field id={`rr-${item.id}`} label="Reason" error={form.formState.errors.reason?.message}>
          {(p) => (
            <select {...p} {...form.register('reason')} className={inputClassName}>
              {['damaged', 'wrong_item', 'not_as_described', 'changed_mind', 'other'].map((r) => (
                <option key={r} value={r}>
                  {label(r)}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <Field id={`rd-${item.id}`} label="Details (optional)">
        {(p) => <textarea {...p} {...form.register('details')} rows={2} className={inputClassName} />}
      </Field>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Sending…" fullWidth={false}>
        Request return
      </SubmitButton>
    </form>
  );
}

function ReviewForm({ item, onDone }: { item: OrderItem; onDone: () => void }) {
  const action = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.input<typeof reviewFormSchema>>({
    resolver: zodResolver(reviewFormSchema),
    defaultValues: { rating: 5, title: '', body: '' },
  });
  async function submit(v: z.input<typeof reviewFormSchema>) {
    setError(null);
    try {
      await action.mutateAsync({ path: 'account/reviews', body: { orderItemId: item.id, ...reviewFormSchema.parse(v) } });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the review.');
    }
  }
  return (
    <form
      onSubmit={form.handleSubmit(submit)}
      noValidate
      className="mt-2 space-y-2 rounded-md bg-slate-50 p-3"
      aria-label={`Review ${item.product_title}`}
    >
      <FormAlert message={error} />
      <Field id={`stars-${item.id}`} label="Rating" error={form.formState.errors.rating?.message}>
        {(p) => (
          <select {...p} {...form.register('rating')} className={inputClassName}>
            {[5, 4, 3, 2, 1].map((n) => (
              <option key={n} value={n}>
                {n} star{n > 1 ? 's' : ''}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id={`rt-${item.id}`} label="Title" error={form.formState.errors.title?.message} required>
        {(p) => <input {...p} {...form.register('title')} className={inputClassName} />}
      </Field>
      <Field id={`rb-${item.id}`} label="Review" error={form.formState.errors.body?.message} required>
        {(p) => <textarea {...p} {...form.register('body')} rows={3} className={inputClassName} />}
      </Field>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Saving…" fullWidth={false}>
        Post review
      </SubmitButton>
    </form>
  );
}

export function OrderDetailView({ order, staff = false }: { order: Order; staff?: boolean }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="space-y-6">
      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Summary">
          <dl className="space-y-1 text-sm">
            <div className="flex justify-between">
              <dt>Status</dt>
              <dd>
                <StatusBadge status={order.status} />
              </dd>
            </div>
            <div className="flex justify-between">
              <dt>Placed</dt>
              <dd>{formatDateTime(order.created_at)}</dd>
            </div>
            <div className="flex justify-between">
              <dt>Subtotal</dt>
              <dd>{inr(order.subtotal_cents)}</dd>
            </div>
            <div className="flex justify-between">
              <dt>Shipping</dt>
              <dd>{inr(order.shipping_cents)}</dd>
            </div>
            {order.discount_cents > 0 && (
              <div className="flex justify-between text-green-700">
                <dt>Discount</dt>
                <dd>−{inr(order.discount_cents)}</dd>
              </div>
            )}
            <div className="flex justify-between font-semibold">
              <dt>Total</dt>
              <dd>{inr(order.total_cents)}</dd>
            </div>
          </dl>
          {order.cancel_reason && <p className="mt-2 text-sm text-slate-600">Cancelled: {order.cancel_reason}</p>}
        </Card>
        <Card title="Payment">
          {order.payment ? (
            <dl className="space-y-1 text-sm">
              <div className="flex justify-between">
                <dt>Status</dt>
                <dd>
                  <StatusBadge status={order.payment.status} />
                </dd>
              </div>
              <div className="flex justify-between">
                <dt>Refunded</dt>
                <dd>{inr(order.payment.refunded_cents)}</dd>
              </div>
              {order.payment.failure_code && <p className="text-red-600">Last attempt: {label(order.payment.failure_code)}</p>}
            </dl>
          ) : (
            <p className="text-sm text-slate-600">Payment not started.</p>
          )}
          {order.refunds.length > 0 && (
            <ul className="mt-2 space-y-1 text-sm">
              {order.refunds.map((r) => (
                <li key={r.id}>
                  Refund {inr(r.amount_cents)} <StatusBadge status={r.status} /> <span className="text-xs text-slate-500">{r.reason}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title="Delivery address">
          <address className="text-sm not-italic">
            {order.shipping_address.name}
            <br />
            {order.shipping_address.line1}
            <br />
            {order.shipping_address.city}, {order.shipping_address.state} {order.shipping_address.pincode}
          </address>
        </Card>
      </div>
      <Card title="Items">
        <ul className="divide-y divide-slate-100">
          {order.items.map((i) => {
            const returnable =
              !staff &&
              i.delivered &&
              i.shipped_qty - i.returned_qty > 0 &&
              !order.returns.some((r) => r.order_item_id === i.id && !['rejected', 'closed'].includes(r.status));
            return (
              <li key={i.id} className="py-3">
                <div className="flex flex-wrap justify-between gap-2">
                  <div>
                    <Link href={`/products/${i.product_slug}`} className="font-medium hover:underline">
                      {i.product_title}
                    </Link>
                    <p className="text-xs text-slate-500">
                      {i.sku_code} · {i.seller_name} · {i.quantity} × {inr(i.unit_price_cents)}
                      {i.discount_cents > 0 && ` (−${inr(i.discount_cents)})`} · shipped {i.shipped_qty}/{i.quantity}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    {returnable && (
                      <button type="button" className={btnSecondary} onClick={() => setOpen(open === `r${i.id}` ? null : `r${i.id}`)}>
                        Return
                      </button>
                    )}
                    {!staff && i.delivered && !i.reviewed && (
                      <button type="button" className={btnSecondary} onClick={() => setOpen(open === `v${i.id}` ? null : `v${i.id}`)}>
                        Write a review
                      </button>
                    )}
                  </div>
                </div>
                {open === `r${i.id}` && <ReturnForm item={i} onDone={() => setOpen(null)} />}
                {open === `v${i.id}` && <ReviewForm item={i} onDone={() => setOpen(null)} />}
              </li>
            );
          })}
        </ul>
      </Card>
      {order.shipments.length > 0 && (
        <Card title="Tracking">
          <ul className="space-y-4">
            {order.shipments.map((s) => (
              <li key={s.id}>
                <p className="text-sm">
                  <StatusBadge status={s.status} />{' '}
                  {s.tracking_number ? (
                    <>
                      SandShip <code>{s.tracking_number}</code>
                    </>
                  ) : (
                    'Label being created'
                  )}
                </p>
                <ol className="mt-2 space-y-1 border-l-2 border-slate-200 pl-3 text-xs text-slate-600">
                  {s.events.map((e, n) => (
                    <li key={n}>
                      {formatDateTime(e.occurredAt)} — {e.description || label(e.status)}
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ul>
        </Card>
      )}
      {order.returns.length > 0 && (
        <Card title="Returns">
          <ul className="space-y-1 text-sm">
            {order.returns.map((r) => (
              <li key={r.id}>
                {r.number}: {r.quantity} item(s) <StatusBadge status={r.status} /> {r.refund_cents ? `refund ${inr(r.refund_cents)}` : ''}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

export function OrderPage({ id }: { id: string }) {
  const order = useData<Order>(`orders/${id}`, { refetchInterval: 5000 });
  const cancel = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  async function doCancel() {
    setError(null);
    try {
      await cancel.mutateAsync({ path: `orders/${id}/cancel`, body: { reason: 'Cancelled by customer' } });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not cancel.');
    }
  }
  const o = order.data;
  return (
    <div>
      <AccountNav />
      <QueryState isLoading={order.isLoading} error={order.error}>
        {o && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h1 className="text-2xl font-semibold">Order {o.number}</h1>
              {(o.status === 'pending_payment' || (o.status === 'paid' && o.shipments.length === 0)) && (
                <button type="button" className={btnDanger} onClick={doCancel} disabled={cancel.isPending}>
                  Cancel order
                </button>
              )}
            </div>
            <FormAlert message={error} />
            {o.status === 'pending_payment' && <PayForm order={o} />}
            {o.status === 'paid' && o.shipments.length === 0 && (
              <p role="status" className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800">
                Payment received — thank you! The seller is preparing your order.
              </p>
            )}
            <OrderDetailView order={o} />
          </div>
        )}
      </QueryState>
    </div>
  );
}

export function MyReturns() {
  const returns =
    useData<
      {
        id: string;
        number: string;
        status: string;
        quantity: number;
        reason: string;
        refund_cents: number | null;
        created_at: string;
        product_title: string;
        order_number: string;
        order_id: string;
      }[]
    >('account/returns');
  return (
    <div>
      <h1 className="mb-2 text-2xl font-semibold">Returns</h1>
      <AccountNav />
      <QueryState isLoading={returns.isLoading} error={returns.error}>
        {returns.data?.length ? (
          <Table caption="Your returns" head={['Return', 'Order', 'Item', 'Reason', 'Refund', 'Status']}>
            {returns.data.map((r) => (
              <tr key={r.id}>
                <td className="px-3 py-2">{r.number}</td>
                <td className="px-3 py-2">
                  <Link href={`/account/orders/${r.order_id}`} className="text-indigo-700 hover:underline">
                    {r.order_number}
                  </Link>
                </td>
                <td className="px-3 py-2">
                  {r.quantity} × {r.product_title}
                </td>
                <td className="px-3 py-2">{label(r.reason)}</td>
                <td className="px-3 py-2">{inr(r.refund_cents)}</td>
                <td className="px-3 py-2">
                  <StatusBadge status={r.status} />
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <EmptyState title="No returns" description="Delivered items can be returned from the order page within 30 days." />
        )}
      </QueryState>
    </div>
  );
}
