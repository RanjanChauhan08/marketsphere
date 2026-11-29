/**
 * Seller settlements. For a period, each approved seller is paid for item sales delivered in the period,
 * minus marketplace commission, minus refunds of their items in the period (with the commission on
 * refunded amounts returned to them). The arithmetic is done by the Python engine (deterministic
 * integer rounding); this module selects the lines and stores the result.
 *
 * A sale or refund can be settled only once (unique indexes on settlement_lines), and a seller has at
 * most one settlement per period, so running generation twice changes nothing.
 */
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { queueNotification } from '../../lib/notify.js';
import { engine } from '../../lib/providers.js';
import { assertTransition, SETTLEMENT } from '../../lib/state.js';
import { formatInr } from '../../lib/validation.js';

interface Computed {
  lines: { lineId: string; commissionCents: number }[];
  grossCents: number;
  commissionCents: number;
  refundsCents: number;
  netCents: number;
}

export async function generateSettlements(actor: Actor, periodStart: string, periodEnd: string) {
  if (periodEnd < periodStart) throw new AppError(400, 'VALIDATION_ERROR', 'The period end must be on or after its start.');
  const sellers = await pool.query<{ id: string }>(
    `SELECT id FROM sellers WHERE status IN ('approved', 'suspended') ORDER BY display_name`,
  );
  const results: { sellerId: string; settlementId: string | null; status: string; netCents?: number }[] = [];
  for (const s of sellers.rows) {
    const [sales, refunds] = await Promise.all([
      pool.query<{ id: string; amount: string; rate: number; commission: string }>(
        `SELECT oi.id, oi.line_total_cents AS amount, oi.commission_rate_bps AS rate, oi.commission_cents AS commission
           FROM order_items oi JOIN seller_orders so ON so.id = oi.seller_order_id
          WHERE oi.seller_id = $1 AND so.status = 'delivered'
            AND (SELECT max(sh.delivered_at) FROM shipments sh WHERE sh.seller_order_id = so.id)::date BETWEEN $2 AND $3
            AND NOT EXISTS (SELECT 1 FROM settlement_lines sl WHERE sl.kind = 'sale' AND sl.order_item_id = oi.id)`,
        [s.id, periodStart, periodEnd],
      ),
      pool.query<{ id: string; amount: string; rate: number }>(
        `SELECT r.id, r.amount_cents AS amount, coalesce(oi.commission_rate_bps, 0) AS rate
           FROM refunds r LEFT JOIN order_items oi ON oi.id = r.order_item_id
          WHERE r.seller_id = $1 AND r.status = 'succeeded' AND r.completed_at::date BETWEEN $2 AND $3
            AND NOT EXISTS (SELECT 1 FROM settlement_lines sl WHERE sl.kind = 'refund' AND sl.refund_id = r.id)`,
        [s.id, periodStart, periodEnd],
      ),
    ]);
    if (!sales.rows.length && !refunds.rows.length) {
      results.push({ sellerId: s.id, settlementId: null, status: 'nothing_to_settle' });
      continue;
    }
    const computed = await engine<Computed>('/v1/settlements/compute', {
      lines: [
        ...sales.rows.map((r) => ({
          lineId: `sale:${r.id}`,
          kind: 'sale',
          amountCents: Number(r.amount),
          commissionRateBps: r.rate,
          commissionCents: Number(r.commission),
        })),
        ...refunds.rows.map((r) => ({
          lineId: `refund:${r.id}`,
          kind: 'refund',
          amountCents: Number(r.amount),
          commissionRateBps: r.rate,
        })),
      ],
    });
    const id = await withTransaction(async (db) => {
      const ins = await db.query<{ id: string }>(
        `INSERT INTO settlements (seller_id, period_start, period_end, gross_cents, commission_cents, refunds_cents, net_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (seller_id, period_start, period_end) DO NOTHING RETURNING id`,
        [s.id, periodStart, periodEnd, computed.grossCents, computed.commissionCents, computed.refundsCents, computed.netCents],
      );
      if (!ins.rows[0]) return null; // already generated for this period
      const sid = ins.rows[0].id;
      for (const l of computed.lines) {
        const [kind, ref] = l.lineId.split(':') as ['sale' | 'refund', string];
        const amount = Number((kind === 'sale' ? sales.rows : refunds.rows).find((r) => r.id === ref)!.amount);
        await db.query(
          `INSERT INTO settlement_lines (settlement_id, kind, order_item_id, refund_id, amount_cents, commission_cents) VALUES ($1, $2, $3, $4, $5, $6)`,
          [sid, kind, kind === 'sale' ? ref : null, kind === 'refund' ? ref : null, kind === 'sale' ? amount : -amount, l.commissionCents],
        );
      }
      await recordAudit(db, actor, {
        action: 'settlement.generated',
        entityType: 'settlement',
        entityId: sid,
        sellerId: s.id,
        after: computed,
      });
      return sid;
    });
    results.push({ sellerId: s.id, settlementId: id, status: id ? 'created' : 'already_exists', netCents: computed.netCents });
  }
  return results;
}

export async function advanceSettlement(actor: Actor, id: string, to: 'approved' | 'paid', paidReference?: string) {
  return withTransaction(async (db) => {
    const { rows } = await db.query('SELECT * FROM settlements WHERE id = $1 FOR UPDATE', [id]);
    const s = rows[0];
    if (!s) throw notFound('Settlement');
    assertTransition(SETTLEMENT, 'settlement', s.status, to);
    if (to === 'paid' && !paidReference)
      throw new AppError(400, 'VALIDATION_ERROR', 'Enter the (sandbox) payout reference.', { fields: { paidReference: ['Required.'] } });
    const { rows: upd } = await db.query(
      `UPDATE settlements SET status = $2, approved_by = CASE WHEN $2 = 'approved' THEN $3 ELSE approved_by END, paid_reference = coalesce($4, paid_reference), updated_at = now()
        WHERE id = $1 RETURNING *`,
      [id, to, actor.actorId, paidReference ?? null],
    );
    await recordAudit(db, actor, {
      action: `settlement.${to}`,
      entityType: 'settlement',
      entityId: id,
      sellerId: s.seller_id,
      before: { status: s.status },
      after: { status: to, paidReference },
    });
    if (to === 'paid') {
      const owner = await db.query<{ owner_user_id: string }>('SELECT owner_user_id FROM sellers WHERE id = $1', [s.seller_id]);
      await queueNotification(db, {
        userId: owner.rows[0]!.owner_user_id,
        template: 'settlement.paid',
        subject: 'Settlement paid',
        body: `Your settlement for ${s.period_start} to ${s.period_end} (${formatInr(Number(s.net_cents))}) was paid (sandbox payout ${paidReference}).`,
        dedupeKey: `settlement-paid:${id}`,
      });
    }
    return upd[0];
  });
}
