/**
 * Provider webhooks (SandPay payments/refunds, SandShip tracking).
 *
 *  1. Verify the HMAC signature over the RAW body with a timestamp tolerance (replay protection);
 *     anything unsigned, tampered with or stale is rejected with 400 and never stored as genuine.
 *  2. Store the event keyed by (provider, event_id). A repeated delivery of an already-processed
 *     event is acknowledged with 200 and not applied again (duplicate payment events can never pay,
 *     ship or refund twice).
 *  3. Apply it with the same idempotent functions the synchronous paths use.
 *  4. Business rejections (e.g. amount mismatch) are recorded as failed and acknowledged (retrying would
 *     not help; operators see them in /admin/webhooks). Infrastructure errors return 500 so the
 *     provider retries later.
 */
import { Router, type Request } from 'express';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { hmacSha256, safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { webhookEvents } from '../../lib/metrics.js';
import { applyShipmentUpdate } from '../fulfilment/service.js';
import { applyRefundResult } from '../orders/refunds.js';
import { applyPaymentFailed, applyPaymentSucceeded, type ApplyResult } from '../orders/service.js';

export const SIGNATURE_TOLERANCE_SECONDS = 300;

export function verifySignature(raw: Buffer, header: string | undefined, secret: string, now = Date.now()) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1 || !/^[a-f0-9]{64}$/.test(parts.v1)) return false;
  if (Math.abs(now / 1000 - t) > SIGNATURE_TOLERANCE_SECONDS) return false;
  return safeEqual(hmacSha256(secret, `${t}.${raw.toString('utf8')}`), parts.v1);
}

interface ProviderEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

type Provider = 'sandpay' | 'sandship';

async function handle(provider: Provider, event: ProviderEvent): Promise<ApplyResult> {
  const d = event.data;
  if (provider === 'sandpay') {
    switch (event.type) {
      case 'payment_intent.succeeded':
        return applyPaymentSucceeded({ id: String(d.id), amount: Number(d.amount), currency: String(d.currency) }, `webhook:${event.id}`);
      case 'payment_intent.payment_failed':
        return applyPaymentFailed({ id: String(d.id), failureCode: d.failureCode ? String(d.failureCode) : null });
      case 'refund.succeeded':
      case 'refund.failed': {
        const meta = (d.metadata ?? {}) as Record<string, string>;
        return applyRefundResult({
          id: String(d.id),
          status: event.type === 'refund.succeeded' ? 'succeeded' : 'failed',
          refundId: meta.refundId,
          amount: Number(d.amount),
          failureCode: d.failureCode ? String(d.failureCode) : undefined,
        });
      }
      default:
        return { outcome: 'ignored', detail: `unhandled event type ${event.type}` };
    }
  }
  if (event.type === 'shipment.updated')
    return applyShipmentUpdate({
      providerId: String(d.id),
      seq: Number(d.seq),
      status: String(d.status),
      description: d.description ? String(d.description) : null,
      occurredAt: String(d.occurredAt),
    });
  return { outcome: 'ignored', detail: `unhandled event type ${event.type}` };
}

/** Stores (or re-reads) the event and applies it unless it was already processed. */
export async function receiveEvent(provider: Provider, event: ProviderEvent) {
  const { rows } = await pool.query<{ id: number; processed_at: Date | null; outcome: string | null; inserted: boolean }>(
    `INSERT INTO webhook_events (provider, event_id, event_type, payload) VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider, event_id) DO UPDATE SET deliveries = webhook_events.deliveries + 1
     RETURNING id, processed_at, outcome, (xmax = 0) AS inserted`,
    [provider, event.id, event.type, JSON.stringify(event)],
  );
  const stored = rows[0]!;
  if (!stored.inserted && stored.processed_at && stored.outcome !== 'failed') {
    webhookEvents.inc({ provider, outcome: 'duplicate' });
    return { duplicate: true, outcome: stored.outcome };
  }
  try {
    const result = await handle(provider, event);
    // Concurrent duplicate deliveries may both get here; 'applied' always wins over 'ignored'.
    await pool.query(
      `UPDATE webhook_events SET processed_at = coalesce(processed_at, now()), outcome = $2, error = $3
        WHERE id = $1 AND ($2 = 'applied' OR processed_at IS NULL OR outcome = 'failed')`,
      [stored.id, result.outcome, result.detail],
    );
    webhookEvents.inc({ provider, outcome: result.outcome });
    return { duplicate: false, ...result };
  } catch (err) {
    if (err instanceof AppError && err.status < 500) {
      await pool.query(`UPDATE webhook_events SET processed_at = now(), outcome = 'failed', error = $2 WHERE id = $1`, [
        stored.id,
        `${err.code}: ${err.message}`,
      ]);
      webhookEvents.inc({ provider, outcome: 'rejected' });
      logger.error({ provider, eventId: event.id, code: err.code }, 'webhook rejected by business rule');
      return { duplicate: false, outcome: 'failed', detail: err.code };
    }
    await pool
      .query(`UPDATE webhook_events SET outcome = 'failed', error = $2 WHERE id = $1`, [stored.id, (err as Error).message.slice(0, 500)])
      .catch(() => undefined);
    webhookEvents.inc({ provider, outcome: 'failed' });
    throw err;
  }
}

function parse(req: Request, provider: Provider, secret: string): ProviderEvent {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw) || !verifySignature(raw, req.header(`x-${provider}-signature`), secret)) {
    webhookEvents.inc({ provider, outcome: 'bad_signature' });
    throw new AppError(400, 'INVALID_SIGNATURE', 'Webhook signature is missing, invalid or too old.');
  }
  let event: ProviderEvent;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON.');
  }
  if (typeof event?.id !== 'string' || typeof event?.type !== 'string' || typeof event?.data !== 'object' || event.data === null)
    throw new AppError(400, 'INVALID_EVENT', 'Webhook event is malformed.');
  return event;
}

export const webhookRoutes = Router();
webhookRoutes.post('/sandpay', async (req, res) => {
  const result = await receiveEvent('sandpay', parse(req, 'sandpay', env.SANDPAY_WEBHOOK_SECRET));
  res.json({ received: true, ...result });
});
webhookRoutes.post('/sandship', async (req, res) => {
  const result = await receiveEvent('sandship', parse(req, 'sandship', env.SANDSHIP_WEBHOOK_SECRET));
  res.json({ received: true, ...result });
});
