'use client';

import { useState, type FormEvent } from 'react';
import { inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { PageHeader } from '@/components/layout/PageHeader';
import { CaseTable } from '@/components/shared/Cases';
import { settlementColumns, type SettlementRow } from '@/components/seller/SellerPages';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { DataTable } from '@/components/ui/DataTable';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary, LoadMore, Table } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { addDays, formatDate, formatDateTime, inr, label, today } from '@/lib/format';
import { useAction, useData, usePaged } from '@/lib/queries';

function useRun() {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      return true;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'That did not work.');
      return false;
    }
  };
  const banner = (
    <>
      <FormAlert message={error} />
      {notice && (
        <p role="status" className="mb-2 text-sm text-green-700">
          {notice}
        </p>
      )}
    </>
  );
  return { run, banner };
}

// ------------------------------------------------------------------ reports
interface Summary {
  days: number;
  kpis: {
    paid_orders: number;
    gmv_cents: number;
    aov_cents: number;
    cancelled_orders: number;
    commission_cents: number;
    refunds_cents: number;
  };
  daily: { day: string; gmv_cents: number; orders: number }[];
  topProducts: { title: string; units: number; revenue_cents: number }[];
  sellers: { seller: string; orders: number; sales_cents: number; commission_cents: number; returns: number }[];
  funnel: { views: number; add_to_cart: number; purchases: number; abandoned_carts: number };
}
interface LowStock {
  sku_code: string;
  title: string;
  seller: string;
  warehouse: string;
  on_hand: number;
  reserved: number;
  available: number;
}

function Bars({ data }: { data: { day: string; gmv_cents: number }[] }) {
  const max = Math.max(1, ...data.map((d) => d.gmv_cents));
  return (
    <figure>
      <div className="flex h-40 items-end gap-0.5" role="img" aria-label="Daily gross merchandise value">
        {data.map((d) => (
          <div
            key={d.day}
            title={`${formatDate(d.day)}: ${inr(d.gmv_cents)}`}
            className="flex-1 rounded-t bg-indigo-500"
            style={{ height: `${Math.max(2, (d.gmv_cents / max) * 100)}%` }}
          />
        ))}
      </div>
      <figcaption className="mt-1 flex justify-between text-xs text-slate-500">
        <span>{formatDate(data[0]?.day)}</span>
        <span>{formatDate(data.at(-1)?.day)}</span>
      </figcaption>
    </figure>
  );
}

export function Reports() {
  const [days, setDays] = useState(30);
  const s = useData<Summary>(`admin/reports/summary?days=${days}`);
  const low = useData<LowStock[]>('admin/reports/low-stock');
  const f = s.data?.funnel;
  return (
    <div className="space-y-6">
      <PageHeader
        title="Marketplace reports"
        actions={
          <label className="text-sm">
            Period{' '}
            <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="rounded-md border border-slate-300 px-2 py-1">
              {[7, 30, 90].map((d) => (
                <option key={d} value={d}>
                  Last {d} days
                </option>
              ))}
            </select>
          </label>
        }
      />
      <QueryState isLoading={s.isLoading} error={s.error}>
        {s.data && (
          <>
            <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
              {[
                ['Paid orders', s.data.kpis.paid_orders],
                ['GMV', inr(s.data.kpis.gmv_cents)],
                ['Avg order value', inr(s.data.kpis.aov_cents)],
                ['Commission earned', inr(s.data.kpis.commission_cents)],
                ['Refunds', inr(s.data.kpis.refunds_cents)],
                ['Cancelled', s.data.kpis.cancelled_orders],
              ].map(([t, v]) => (
                <div key={String(t)} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                  <p className="text-xs text-slate-600">{t}</p>
                  <p className="mt-1 text-xl font-semibold">{v}</p>
                </div>
              ))}
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <Card title="Daily GMV">
                {s.data.daily.length ? <Bars data={s.data.daily} /> : <p className="text-sm">No sales in this period.</p>}
              </Card>
              <Card title="Conversion funnel">
                {f && (
                  <dl className="grid grid-cols-2 gap-2 text-sm">
                    <dt>Product views</dt>
                    <dd className="font-semibold">{f.views}</dd>
                    <dt>Added to cart</dt>
                    <dd className="font-semibold">
                      {f.add_to_cart} ({f.views ? ((f.add_to_cart / f.views) * 100).toFixed(1) : 0}%)
                    </dd>
                    <dt>Purchases</dt>
                    <dd className="font-semibold">
                      {f.purchases} ({f.views ? ((f.purchases / f.views) * 100).toFixed(1) : 0}%)
                    </dd>
                    <dt>Abandoned carts</dt>
                    <dd className="font-semibold">{f.abandoned_carts}</dd>
                  </dl>
                )}
              </Card>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <Table caption="Top products" head={['Product', 'Units', 'Revenue']}>
                {s.data.topProducts.map((p) => (
                  <tr key={p.title}>
                    <td className="px-3 py-2">{p.title}</td>
                    <td className="px-3 py-2">{p.units}</td>
                    <td className="px-3 py-2">{inr(p.revenue_cents)}</td>
                  </tr>
                ))}
              </Table>
              <Table caption="Sellers" head={['Seller', 'Orders', 'Sales', 'Commission', 'Returns']}>
                {s.data.sellers.map((x) => (
                  <tr key={x.seller}>
                    <td className="px-3 py-2">{x.seller}</td>
                    <td className="px-3 py-2">{x.orders}</td>
                    <td className="px-3 py-2">{inr(x.sales_cents)}</td>
                    <td className="px-3 py-2">{inr(x.commission_cents)}</td>
                    <td className="px-3 py-2">{x.returns}</td>
                  </tr>
                ))}
              </Table>
            </div>
          </>
        )}
      </QueryState>
      <h2 className="text-lg font-semibold">Low stock</h2>
      <DataTable
        caption="Low stock"
        query={low}
        rowKey={(r) => `${r.sku_code}-${r.warehouse}`}
        empty="Nothing is running low"
        columns={[
          {
            head: 'SKU',
            cell: (r) => (
              <>
                <code>{r.sku_code}</code>
                <span className="block text-xs text-slate-500">{r.title}</span>
              </>
            ),
          },
          { head: 'Seller', cell: (r) => r.seller },
          { head: 'Warehouse', cell: (r) => r.warehouse },
          { head: 'On hand', cell: (r) => r.on_hand },
          { head: 'Reserved', cell: (r) => r.reserved },
          { head: 'Available', cell: (r) => r.available },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ sellers
interface SellerRow {
  id: string;
  legal_name: string;
  display_name: string;
  gstin: string;
  status: string;
  status_reason: string | null;
  commission_rate_bps: number;
  owner_email: string;
  active_products: number;
  created_at: string;
}
function SellerActions({ s }: { s: SellerRow }) {
  const status = useAction('POST');
  const commission = useAction('PATCH');
  const [rate, setRate] = useState(String(s.commission_rate_bps / 100));
  const { run, banner } = useRun();
  const set = (to: string) => {
    const reason = to === 'approved' ? undefined : to === 'rejected' ? 'Documents could not be verified (demo)' : 'Policy review (demo)';
    void run(() => status.mutateAsync({ path: `admin/sellers/${s.id}/status`, body: { status: to, reason } }));
  };
  return (
    <div className="space-y-1">
      {banner}
      <div className="flex flex-wrap gap-1">
        {s.status !== 'approved' && (
          <button type="button" className={btnSecondary} onClick={() => set('approved')}>
            Approve
          </button>
        )}
        {s.status === 'pending' && (
          <button type="button" className={btnSecondary} onClick={() => set('rejected')}>
            Reject
          </button>
        )}
        {s.status === 'approved' && (
          <button type="button" className={btnSecondary} onClick={() => set('suspended')}>
            Suspend
          </button>
        )}
      </div>
      <div className="flex items-center gap-1 text-xs">
        <label htmlFor={`rate-${s.id}`}>Commission %</label>
        <input
          id={`rate-${s.id}`}
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          inputMode="decimal"
          className="w-16 rounded-md border border-slate-300 px-1 py-0.5"
        />
        <button
          type="button"
          className="text-indigo-700 underline"
          onClick={() => {
            const bps = Math.round(Number(rate) * 100);
            if (bps >= 0 && bps <= 5000)
              void run(
                () => commission.mutateAsync({ path: `admin/sellers/${s.id}/commission`, body: { commissionRateBps: bps } }),
                'Saved.',
              );
          }}
        >
          Save
        </button>
      </div>
    </div>
  );
}
export function SellersAdmin() {
  const [status, setStatus] = useState('');
  const rows = useData<SellerRow[]>(`admin/sellers${status ? `?status=${status}` : ''}`);
  return (
    <div>
      <PageHeader
        title="Sellers"
        description="Review applications, suspend sellers (their products disappear from the store at once) and set commission."
      />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        Status
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
          {['', 'pending', 'approved', 'suspended', 'rejected'].map((s) => (
            <option key={s} value={s}>
              {s ? label(s) : 'All'}
            </option>
          ))}
        </select>
      </label>
      <DataTable
        caption="Sellers"
        query={rows}
        rowKey={(r) => r.id}
        empty="No sellers"
        columns={[
          {
            head: 'Seller',
            cell: (r) => (
              <>
                {r.display_name}
                <span className="block text-xs text-slate-500">{r.legal_name}</span>
              </>
            ),
          },
          { head: 'Owner', cell: (r) => <span className="text-xs">{r.owner_email}</span> },
          { head: 'GSTIN', cell: (r) => <code className="text-xs">{r.gstin}</code> },
          { head: 'Products', cell: (r) => r.active_products },
          {
            head: 'Status',
            cell: (r) => (
              <>
                <StatusBadge status={r.status} />
                {r.status_reason && <span className="block text-xs text-slate-500">{r.status_reason}</span>}
              </>
            ),
          },
          { head: 'Actions', cell: (r) => <SellerActions s={r} /> },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ disputes
type CaseRow = Parameters<typeof CaseTable>[0]['rows'][number];
function ResolveDispute({ c }: { c: CaseRow }) {
  const resolve = useAction('POST', { idempotent: true });
  const [resolution, setResolution] = useState('');
  const [refund, setRefund] = useState('');
  const { run, banner } = useRun();
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (resolution.trim().length < 5) return;
    await run(
      () =>
        resolve.mutateAsync({
          path: `admin/disputes/${c.id}/resolve`,
          body: { resolution, refundCents: Math.round(Number(refund || 0) * 100) },
        }),
      'Dispute resolved.',
    );
  }
  return (
    <form onSubmit={submit} className="space-y-1" aria-label={`Resolve ${c.number}`}>
      {banner}
      <input
        value={resolution}
        onChange={(e) => setResolution(e.target.value)}
        placeholder="Resolution (min 5 characters)"
        aria-label="Resolution"
        className={inputClassName}
      />
      <div className="flex gap-1">
        <input
          value={refund}
          onChange={(e) => setRefund(e.target.value)}
          placeholder="Refund ₹ (optional)"
          aria-label="Refund amount"
          inputMode="decimal"
          className={`${inputClassName} w-40`}
        />
        <button type="submit" className={btn}>
          Resolve
        </button>
      </div>
    </form>
  );
}
export function Disputes() {
  const rows = useData<CaseRow[]>('support/cases?kind=dispute');
  const open = { ...rows, data: rows.data?.filter((c) => c.status !== 'resolved') };
  return (
    <div className="space-y-4">
      <PageHeader
        title="Disputes"
        description="Customer–seller disputes escalated by support. Any refund is capped at what is still refundable and charged to the seller's next settlement."
      />
      <QueryState isLoading={open.isLoading} error={open.error}>
        {open.data?.length ? (
          <div className="space-y-4">
            <CaseTable rows={open.data} base="/support/cases" />
            {open.data.map((c) => (
              <Card key={c.id} title={`Resolve ${c.number}: ${c.subject}`}>
                <ResolveDispute c={c} />
              </Card>
            ))}
          </div>
        ) : (
          <EmptyState title="No open disputes" description="Escalated disputes will appear here." />
        )}
      </QueryState>
    </div>
  );
}

// ------------------------------------------------------------------ settlements
function SettlementActions({ s }: { s: SettlementRow }) {
  const act = useAction('POST');
  const [ref, setRef] = useState('');
  const { run, banner } = useRun();
  return (
    <div className="space-y-1">
      {banner}
      {s.status === 'draft' && (
        <button
          type="button"
          className={btnSecondary}
          onClick={() => run(() => act.mutateAsync({ path: `admin/settlements/${s.id}/approve` }))}
        >
          Approve
        </button>
      )}
      {s.status === 'approved' && (
        <div className="flex gap-1">
          <input
            value={ref}
            onChange={(e) => setRef(e.target.value)}
            placeholder="Bank reference"
            aria-label="Payout reference"
            className="w-32 rounded-md border border-slate-300 px-2 py-1 text-xs"
          />
          <button
            type="button"
            className={btnSecondary}
            disabled={ref.trim().length < 3}
            onClick={() => run(() => act.mutateAsync({ path: `admin/settlements/${s.id}/pay`, body: { paidReference: ref } }))}
          >
            Mark paid
          </button>
        </div>
      )}
    </div>
  );
}
export function SettlementsAdmin() {
  const rows = useData<SettlementRow[]>('admin/settlements');
  const gen = useAction('POST');
  const [start, setStart] = useState(addDays(today(), -30));
  const [end, setEnd] = useState(addDays(today(), -1));
  const { run, banner } = useRun();
  return (
    <div className="space-y-6">
      <PageHeader
        title="Seller settlements"
        description="Generated from delivered sales and refunds in a period by the settlement engine. Each sale and each refund lands in exactly one settlement (enforced by unique indexes). Paying requires recent re-authentication."
      />
      <Card title="Generate for a period">
        {banner}
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () => gen.mutateAsync({ path: 'admin/settlements/generate', body: { periodStart: start, periodEnd: end } }),
              'Settlements generated.',
            );
          }}
        >
          <label className="text-sm">
            From
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={inputClassName} />
          </label>
          <label className="text-sm">
            To
            <input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className={inputClassName} />
          </label>
          <button type="submit" className={btn} disabled={gen.isPending}>
            Generate
          </button>
        </form>
      </Card>
      <DataTable
        caption="Settlements"
        query={rows}
        rowKey={(r) => r.id}
        empty="No settlements generated yet"
        columns={[
          { head: 'Seller', cell: (r: SettlementRow) => r.seller_name },
          ...settlementColumns,
          { head: '', cell: (r: SettlementRow) => <SettlementActions s={r} /> },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ operators
interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  mfa_enabled: boolean;
  disabled_at: string | null;
  locked_until: string | null;
  created_at: string;
}
interface WarehouseRow {
  id: string;
  code: string;
}
export function Operators() {
  const [role, setRole] = useState('');
  const rows = useData<UserRow[]>(`admin/users${role ? `?role=${role}` : ''}`);
  const warehouses = useData<WarehouseRow[]>('warehouse/warehouses');
  const create = useAction<unknown, { temporaryPassword: string; email: string }>('POST');
  const toggle = useAction('PATCH');
  const [form, setForm] = useState({ name: '', email: '', role: 'support_agent', warehouseIds: [] as string[] });
  const [created, setCreated] = useState<string | null>(null);
  const { run, banner } = useRun();
  async function submit(e: FormEvent) {
    e.preventDefault();
    setCreated(null);
    await run(async () => {
      const res = await create.mutateAsync({ path: 'admin/users', body: form });
      setCreated(`${res.data.email} — temporary password (shown once): ${res.data.temporaryPassword}`);
      setForm({ name: '', email: '', role: 'support_agent', warehouseIds: [] });
    });
  }
  return (
    <div className="space-y-6">
      <PageHeader
        title="Users & operators"
        description="Operator accounts always use a one-time code at sign-in. Creating one requires recent re-authentication."
      />
      <Card title="New operator">
        {banner}
        {created && (
          <p role="status" className="mb-2 rounded-md bg-amber-50 p-2 text-sm">
            {created}
          </p>
        )}
        <form onSubmit={submit} className="grid gap-2 sm:grid-cols-4" aria-label="New operator">
          <label className="text-sm">
            Name
            <input
              required
              minLength={2}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              className={inputClassName}
            />
          </label>
          <label className="text-sm">
            Email
            <input
              required
              type="email"
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              className={inputClassName}
            />
          </label>
          <label className="text-sm">
            Role
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} className={inputClassName}>
              <option value="support_agent">Support agent</option>
              <option value="warehouse_operator">Warehouse operator</option>
              <option value="marketplace_admin">Marketplace admin</option>
            </select>
          </label>
          {form.role === 'warehouse_operator' && (
            <fieldset className="text-sm">
              <legend>Warehouses</legend>
              {warehouses.data?.map((w) => (
                <label key={w.id} className="mr-2">
                  <input
                    type="checkbox"
                    checked={form.warehouseIds.includes(w.id)}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        warehouseIds: e.target.checked ? [...form.warehouseIds, w.id] : form.warehouseIds.filter((x) => x !== w.id),
                      })
                    }
                  />{' '}
                  {w.code}
                </label>
              ))}
            </fieldset>
          )}
          <div className="flex items-end">
            <button type="submit" className={btn}>
              Create
            </button>
          </div>
        </form>
      </Card>
      <label className="inline-flex items-center gap-2 text-sm">
        Role
        <select value={role} onChange={(e) => setRole(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
          {['', 'customer', 'seller', 'warehouse_operator', 'support_agent', 'marketplace_admin'].map((r) => (
            <option key={r} value={r}>
              {r ? label(r) : 'All'}
            </option>
          ))}
        </select>
      </label>
      <DataTable
        caption="Users"
        query={rows}
        rowKey={(r) => r.id}
        empty="No users"
        columns={[
          {
            head: 'Name',
            cell: (r) => (
              <>
                {r.name}
                <span className="block text-xs text-slate-500">{r.email}</span>
              </>
            ),
          },
          { head: 'Role', cell: (r) => label(r.role) },
          { head: 'MFA', cell: (r) => (r.mfa_enabled ? 'On' : 'Off') },
          { head: 'Created', cell: (r) => formatDate(r.created_at) },
          { head: 'Status', cell: (r) => <StatusBadge status={r.disabled_at ? 'suspended' : 'active'} /> },
          {
            head: '',
            cell: (r) => (
              <button
                type="button"
                className={btnSecondary}
                onClick={() => run(() => toggle.mutateAsync({ path: `admin/users/${r.id}`, body: { disabled: !r.disabled_at } }))}
              >
                {r.disabled_at ? 'Enable' : 'Disable'}
              </button>
            ),
          },
        ]}
      />
    </div>
  );
}

// ------------------------------------------------------------------ audit
interface AuditRow {
  id: number;
  created_at: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  actor_role: string | null;
  actor_name: string | null;
  request_id: string | null;
  before: unknown;
  after: unknown;
}
export function AuditTrail() {
  const [action, setAction] = useState('');
  const q = usePaged<AuditRow>(`admin/audit${action ? `?action=${encodeURIComponent(action)}` : ''}`);
  const rows = q.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div>
      <PageHeader title="Audit trail" description="Append-only: the database rejects updates and deletes on this table." />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        Action starts with
        <input
          value={action}
          onChange={(e) => setAction(e.target.value)}
          placeholder="e.g. order. or refund."
          className="rounded-md border border-slate-300 px-2 py-1"
        />
      </label>
      <QueryState isLoading={q.isLoading} error={q.error}>
        <Table caption="Audit events" head={['When', 'Actor', 'Action', 'Entity', 'Change']}>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="px-3 py-2 text-xs">{formatDateTime(r.created_at)}</td>
              <td className="px-3 py-2 text-xs">
                {r.actor_name ?? 'system'}
                <span className="block text-slate-500">{label(r.actor_role)}</span>
              </td>
              <td className="px-3 py-2">
                <code className="text-xs">{r.action}</code>
              </td>
              <td className="px-3 py-2 text-xs">
                {r.entity_type}
                <span className="block text-slate-500">{r.entity_id?.slice(0, 8)}</span>
              </td>
              <td className="max-w-xs px-3 py-2">
                <code className="block truncate text-xs" title={JSON.stringify(r.after)}>
                  {r.after ? JSON.stringify(r.after) : '—'}
                </code>
              </td>
            </tr>
          ))}
        </Table>
        <LoadMore hasNext={Boolean(q.hasNextPage)} fetching={q.isFetchingNextPage} onClick={() => q.fetchNextPage()} />
      </QueryState>
    </div>
  );
}

// ------------------------------------------------------------------ operations
type Ops = Record<string, number>;
interface WebhookRow {
  id: number;
  provider: string;
  event_id: string;
  event_type: string;
  received_at: string;
  outcome: string;
  error: string | null;
  deliveries: number;
}
interface JobRow {
  id: number;
  queue: string;
  job_name: string;
  error: string;
  attempts: number;
  failed_at: string;
  retried_at: string | null;
}
export function Operations() {
  const ops = useData<Ops>('admin/operations', { refetchInterval: 10_000 });
  const [outcome, setOutcome] = useState('');
  const hooks = useData<WebhookRow[]>(`admin/webhooks${outcome ? `?outcome=${outcome}` : ''}`);
  const jobs = useData<JobRow[]>('admin/jobs/failed');
  const act = useAction('POST');
  const { run, banner } = useRun();
  return (
    <div className="space-y-6">
      <PageHeader
        title="Operations"
        description="Health of the money and stock pipelines. Every number here should normally be zero or small; the runbook explains what to do when one is not."
      />
      {banner}
      <QueryState isLoading={ops.isLoading} error={ops.error}>
        <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {Object.entries(ops.data ?? {}).map(([k, v]) => (
            <div
              key={k}
              className={`rounded-xl border p-3 ${v > 0 && k !== 'active_reservations' && k !== 'outbox_backlog' ? 'border-amber-300 bg-amber-50' : 'border-slate-200 bg-white'}`}
            >
              <p className="text-xs text-slate-600">{label(k)}</p>
              <p className="text-xl font-semibold">{v}</p>
            </div>
          ))}
        </div>
      </QueryState>
      <div>
        <h2 className="mb-2 text-lg font-semibold">Provider webhooks</h2>
        <label className="mb-3 inline-flex items-center gap-2 text-sm">
          Outcome
          <select value={outcome} onChange={(e) => setOutcome(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
            {['', 'applied', 'ignored', 'failed'].map((s) => (
              <option key={s} value={s}>
                {s ? label(s) : 'All'}
              </option>
            ))}
          </select>
        </label>
        <DataTable
          caption="Webhook events"
          query={hooks}
          rowKey={(r) => r.id}
          empty="No webhook events yet"
          columns={[
            { head: 'Received', cell: (r) => formatDateTime(r.received_at) },
            { head: 'Provider', cell: (r) => r.provider },
            {
              head: 'Event',
              cell: (r) => (
                <>
                  <code className="text-xs">{r.event_type}</code>
                  <span className="block text-xs text-slate-500">{r.event_id}</span>
                </>
              ),
            },
            { head: 'Deliveries', cell: (r) => r.deliveries },
            {
              head: 'Outcome',
              cell: (r) => (
                <>
                  <StatusBadge status={r.outcome} />
                  {r.error && <span className="block text-xs text-red-700">{r.error}</span>}
                </>
              ),
            },
            {
              head: '',
              cell: (r) =>
                r.outcome === 'failed' && (
                  <button
                    type="button"
                    className={btnSecondary}
                    onClick={() => run(() => act.mutateAsync({ path: `admin/webhooks/${r.id}/reprocess` }), 'Reprocessed.')}
                  >
                    Reprocess
                  </button>
                ),
            },
          ]}
        />
      </div>
      <div>
        <h2 className="mb-2 text-lg font-semibold">Failed background jobs</h2>
        <DataTable
          caption="Failed jobs"
          query={jobs}
          rowKey={(r) => r.id}
          empty="No failed jobs"
          columns={[
            { head: 'Failed', cell: (r) => formatDateTime(r.failed_at) },
            {
              head: 'Job',
              cell: (r) => (
                <>
                  {r.queue}/{r.job_name}
                </>
              ),
            },
            { head: 'Attempts', cell: (r) => r.attempts },
            { head: 'Error', cell: (r) => <span className="text-xs">{r.error}</span> },
            {
              head: '',
              cell: (r) =>
                !r.retried_at && (
                  <button
                    type="button"
                    className={btnSecondary}
                    onClick={() => run(() => act.mutateAsync({ path: `admin/jobs/failed/${r.id}/retry` }), 'Queued for retry.')}
                  >
                    Retry
                  </button>
                ),
            },
          ]}
        />
      </div>
    </div>
  );
}
