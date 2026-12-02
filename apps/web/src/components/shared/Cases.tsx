'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary, Table } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { formatDateTime, inr, label } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import { caseFormSchema } from '@/lib/validation/schemas';

interface CaseRow {
  id: string;
  number: string;
  kind: string;
  subject: string;
  status: string;
  updated_at: string;
  order_number: string | null;
  customer_name?: string;
  assignee?: string | null;
}
interface CaseDetail extends CaseRow {
  resolution: string | null;
  order: { id: string; number: string; status: string; total_cents: number } | null;
  messages: { id: number; body: string; internal: boolean; created_at: string; author: string; author_role: string }[];
}

export function CaseTable({ rows, base }: { rows: CaseRow[]; base: string }) {
  return (
    <Table caption="Support cases" head={['Case', 'Kind', 'Subject', 'Order', 'Updated', 'Status']}>
      {rows.map((c) => (
        <tr key={c.id}>
          <td className="px-3 py-2">
            <Link href={`${base}/${c.id}`} className="font-medium text-indigo-700 hover:underline">
              {c.number}
            </Link>
          </td>
          <td className="px-3 py-2">{label(c.kind)}</td>
          <td className="px-3 py-2">
            {c.subject}
            {c.customer_name && <span className="block text-xs text-slate-500">{c.customer_name}</span>}
          </td>
          <td className="px-3 py-2">{c.order_number ?? '—'}</td>
          <td className="px-3 py-2">{formatDateTime(c.updated_at)}</td>
          <td className="px-3 py-2">
            <StatusBadge status={c.status} />
          </td>
        </tr>
      ))}
    </Table>
  );
}

export function NewCaseForm() {
  const action = useAction('POST');
  const orders = useData<{ id: string; number: string }[]>('orders?limit=50');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const form = useForm<z.input<typeof caseFormSchema>>({
    resolver: zodResolver(caseFormSchema),
    defaultValues: { kind: 'question', subject: '', message: '', orderId: '' },
  });
  async function submit(v: z.input<typeof caseFormSchema>) {
    setError(null);
    if (v.kind === 'dispute' && !v.orderId) return form.setError('orderId', { message: 'Choose the order this dispute is about.' });
    try {
      await action.mutateAsync({ path: 'account/support/cases', body: { ...v, orderId: v.orderId || undefined } });
      form.reset();
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not open the case.');
    }
  }
  return (
    <form onSubmit={form.handleSubmit(submit)} noValidate className="space-y-3" aria-label="Contact support">
      <FormAlert message={error} />
      {done && (
        <p role="status" className="text-sm text-green-700">
          Thanks — we&apos;ll reply by email (sandbox) and here.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="case-kind" label="Topic">
          {(p) => (
            <select {...p} {...form.register('kind')} className={inputClassName}>
              <option value="question">Question</option>
              <option value="delivery">Delivery problem</option>
              <option value="refund">Refund</option>
              <option value="dispute">Dispute with a seller</option>
            </select>
          )}
        </Field>
        <Field id="case-order" label="Order (optional)" error={form.formState.errors.orderId?.message}>
          {(p) => (
            <select {...p} {...form.register('orderId')} className={inputClassName}>
              <option value="">—</option>
              {orders.data?.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.number}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <Field id="case-subject" label="Subject" error={form.formState.errors.subject?.message} required>
        {(p) => <input {...p} {...form.register('subject')} className={inputClassName} />}
      </Field>
      <Field id="case-message" label="Message" error={form.formState.errors.message?.message} required>
        {(p) => <textarea {...p} {...form.register('message')} rows={4} className={inputClassName} />}
      </Field>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Sending…" fullWidth={false}>
        Send
      </SubmitButton>
    </form>
  );
}

/** One case thread. Agents can add internal notes and change the status; customers just reply. */
export function CaseThread({ id, agent }: { id: string; agent: boolean }) {
  const path = agent ? `support/cases/${id}` : `account/support/cases/${id}`;
  const c = useData<CaseDetail>(path);
  const reply = useAction('POST');
  const status = useAction('POST');
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!body.trim()) return setError('Write a message first.');
    try {
      await reply.mutateAsync({ path: `${path}/messages`, body: agent ? { body, internal } : { body } });
      setBody('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send.');
    }
  }
  async function move(to: string) {
    setError(null);
    try {
      await status.mutateAsync({ path: `support/cases/${id}/status`, body: { status: to } });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not change the status.');
    }
  }
  return (
    <QueryState isLoading={c.isLoading} error={c.error}>
      {c.data && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="text-2xl font-semibold">
              {c.data.number}: {c.data.subject}
            </h1>
            <StatusBadge status={c.data.status} />
          </div>
          {c.data.order && (
            <p className="text-sm">
              Order{' '}
              <Link
                href={agent ? `/support/orders/${c.data.order.id}` : `/account/orders/${c.data.order.id}`}
                className="text-indigo-700 hover:underline"
              >
                {c.data.order.number}
              </Link>{' '}
              · {inr(c.data.order.total_cents)} · <StatusBadge status={c.data.order.status} />
            </p>
          )}
          {c.data.resolution && <p className="rounded-md bg-green-50 p-3 text-sm">Resolution: {c.data.resolution}</p>}
          <ol className="space-y-2" aria-label="Messages">
            {c.data.messages.map((m) => (
              <li
                key={m.id}
                className={`rounded-xl border p-3 text-sm ${m.internal ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'}`}
              >
                <p className="text-xs text-slate-500">
                  {m.author} ({label(m.author_role)}) · {formatDateTime(m.created_at)}
                  {m.internal && ' · internal note'}
                </p>
                <p className="whitespace-pre-line">{m.body}</p>
              </li>
            ))}
          </ol>
          <Card title="Reply">
            <form onSubmit={send} className="space-y-2">
              <FormAlert message={error} />
              <label htmlFor="reply" className="sr-only">
                Message
              </label>
              <textarea id="reply" value={body} onChange={(e) => setBody(e.target.value)} rows={3} className={inputClassName} />
              {agent && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note (customer
                  cannot see it)
                </label>
              )}
              <div className="flex flex-wrap gap-2">
                <button type="submit" className={btn} disabled={reply.isPending}>
                  Send
                </button>
                {agent &&
                  ['escalated', 'resolved', 'open'].map((s) => (
                    <button key={s} type="button" className={btnSecondary} onClick={() => move(s)} disabled={c.data!.status === s}>
                      Mark {label(s).toLowerCase()}
                    </button>
                  ))}
              </div>
            </form>
          </Card>
        </div>
      )}
    </QueryState>
  );
}

export function MySupport() {
  const cases = useData<CaseRow[]>('account/support/cases');
  return (
    <div className="space-y-6">
      <Card title="Contact support">
        <NewCaseForm />
      </Card>
      <QueryState isLoading={cases.isLoading} error={cases.error}>
        {cases.data?.length ? (
          <CaseTable rows={cases.data} base="/account/support" />
        ) : (
          <EmptyState title="No cases yet" description="Questions and disputes you open will appear here." />
        )}
      </QueryState>
    </div>
  );
}
