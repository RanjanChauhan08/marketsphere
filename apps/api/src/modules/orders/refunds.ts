/**
 * Refunds. A refund is recorded first (pending) and sent to the provider by a background job, so a
 * provider outage never loses a refund. Duplicate refunds are impossible by construction:
 *  - every refund has a unique idempotency_key (a repeated request returns the existing refund);
 *  - a return can have at most one live refund (partial unique index);
 *  - the payment row is locked while the outstanding amount is checked, so two concurrent refunds
 *    cannot together exceed what was paid (and payments.refunded_cents has a CHECK as a backstop);
 *  - the provider call uses the refund id as its Idempotency-Key, and applying the result only moves a
 *    refund out of 'pending' once, so a duplicate provider webhook changes nothing.
 */
import type { Db } from '../../db/pool.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, conflict } from '../../lib/errors.js';
import { queueNotification } from '../../lib/notify.js';
import { emit } from '../../lib/outbox.js';
import { sandpay } from '../../lib/providers.js';
import { formatInr } from '../../lib/validation.js';

export interface RefundRequest {
  orderId: string;
  amountCents: number;
  reason: string;
  idempotencyKey: string;
  returnId?: string;
  orderItemId?: string;
  sellerId?: string;
}

export async function requestRefund(db: Db, actor: Actor | null, r: RefundRequest) {
  const again = await db.query('SELECT * FROM refunds WHERE idempotency_key = $1', [r.idempotencyKey]);
  if (again.rows[0]) return { refund: again.rows[0], replayed: true };

  const { rows } = await db.query(`SELECT * FROM payments WHERE order_id = $1 AND status = 'succeeded' FOR UPDATE`, [r.orderId]);
  const payment = rows[0];
  if (!payment) throw conflict('NOTHING_TO_REFUND', 'This order has no completed payment to refund.');
  const committed = await db.query<{ total: string }>(
    `SELECT coalesce(sum(amount_cents), 0) AS total FROM refunds WHERE payment_id = $1 AND status IN ('pending', 'succeeded')`,
    [payment.id],
  );
  const outstanding = Number(payment.amount_cents) - Number(committed.rows[0]!.total);
  if (r.amountCents <= 0 || r.amountCents > outstanding)
    throw new AppError(
      409,
      'REFUND_EXCEEDS_PAYMENT',
      `At most ${formatInr(Math.max(outstanding, 0))} can still be refunded on this order.`,
      {
        refundableCents: Math.max(outstanding, 0),
      },
    );
  const { rows: created } = await db.query(
    `INSERT INTO refunds (payment_id, order_id, return_id, seller_id, order_item_id, amount_cents, reason, idempotency_key, requested_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [
      payment.id,
      r.orderId,
      r.returnId ?? null,
      r.sellerId ?? null,
      r.orderItemId ?? null,
      r.amountCents,
      r.reason.slice(0, 200),
      r.idempotencyKey,
      actor?.actorId ?? null,
    ],
  );
  const refund = created[0];
  await recordAudit(db, actor ?? { actorId: null }, {
    action: 'refund.requested',
    entityType: 'refund',
    entityId: refund.id,
    sellerId: r.sellerId ?? null,
    after: { orderId: r.orderId, amountCents: r.amountCents, reason: r.reason },
  });
  await emit(db, 'refund.requested', { refundId: refund.id });
  return { refund, replayed: false };
}

/** Job: send a pending refund to the provider. Safe to run any number of times. */
export async function processRefund(refundId: string) {
  const { rows } = await pool.query(
    `SELECT r.id, r.status, r.amount_cents, p.provider_payment_id FROM refunds r JOIN payments p ON p.id = r.payment_id WHERE r.id = $1`,
    [refundId],
  );
  const r = rows[0];
  if (!r || r.status !== 'pending') return { skipped: true };
  const result = await sandpay.refund(
    { intentId: r.provider_payment_id, amountCents: Number(r.amount_cents), refundId: r.id },
    `refund-${r.id}`,
  );
  await pool.query('UPDATE refunds SET provider_refund_id = $2 WHERE id = $1 AND provider_refund_id IS NULL', [r.id, result.id]);
  if (result.status !== 'pending') await applyRefundResult({ id: result.id, status: result.status, refundId: r.id, amount: result.amount });
  return { providerStatus: result.status };
}

/** Applies the provider's final answer once (from the job's response or the webhook, whichever is first). */
export async function applyRefundResult(p: {
  id: string;
  status: 'succeeded' | 'failed' | 'pending';
  refundId?: string;
  amount?: number;
  failureCode?: string;
}) {
  if (p.status === 'pending') return { outcome: 'ignored' as const, detail: 'still pending' };
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE refunds SET status = $3, provider_refund_id = coalesce(provider_refund_id, $1), failure_code = $4, completed_at = now()
        WHERE (provider_refund_id = $1 OR id::text = $2) AND status = 'pending' RETURNING *`,
      [p.id, p.refundId ?? '', p.status, p.failureCode ?? null],
    );
    const refund = rows[0];
    if (!refund) return { outcome: 'ignored' as const, detail: 'duplicate: refund already final or unknown' };
    if (p.amount !== undefined && Number(p.amount) !== Number(refund.amount_cents))
      throw new AppError(422, 'REFUND_AMOUNT_MISMATCH', 'Provider refund amount does not match.', { refundId: refund.id });
    if (p.status === 'succeeded') {
      await db.query('UPDATE payments SET refunded_cents = refunded_cents + $2, updated_at = now() WHERE id = $1', [
        refund.payment_id,
        refund.amount_cents,
      ]);
      if (refund.return_id)
        await db.query(
          `UPDATE returns SET status = 'refunded', refund_cents = $2, version = version + 1, updated_at = now() WHERE id = $1 AND status = 'received'`,
          [refund.return_id, refund.amount_cents],
        );
      const o = await db.query<{ customer_id: string; number: string }>('SELECT customer_id, number FROM orders WHERE id = $1', [
        refund.order_id,
      ]);
      await queueNotification(db, {
        userId: o.rows[0]!.customer_id,
        template: 'refund.succeeded',
        subject: `Refund for order ${o.rows[0]!.number}`,
        body: `We refunded ${formatInr(Number(refund.amount_cents))} to your original payment method (sandbox). Reason: ${refund.reason}.`,
        dedupeKey: `refund-succeeded:${refund.id}`,
      });
    }
    await recordAudit(
      db,
      { actorId: null },
      { action: `refund.${p.status}`, entityType: 'refund', entityId: refund.id, sellerId: refund.seller_id },
    );
    return { outcome: 'applied' as const, detail: `refund ${p.status}` };
  });
}
