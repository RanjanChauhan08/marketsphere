import { UnrecoverableError } from 'bullmq';
import { env } from '../config/env.js';
import { pool } from '../db/pool.js';
import { sendEmail } from '../lib/channels.js';
import { logger } from '../lib/logger.js';
import { notificationLag } from '../lib/metrics.js';
import { reconcileShipments, requestLabel } from '../modules/fulfilment/service.js';
import { abandonStaleCarts } from '../modules/orders/cart.js';
import { processRefund } from '../modules/orders/refunds.js';
import { expireUnpaidOrders, notifyOrderCancelled, notifyOrderPaid } from '../modules/orders/service.js';
import { refreshRecommenderModel } from '../modules/recommendations/service.js';
import { markFeedFailed, processFeedImport } from '../modules/seller/feeds.js';

/**
 * Sends one email. Idempotent: a row already sent is skipped, so a retried job or a duplicate dispatch
 * never emails anyone twice.
 */
export async function sendNotification(notificationId: string, attempt: number) {
  const { rows } = await pool.query<{ id: string; subject: string; body: string; status: string; created_at: Date; email: string }>(
    `SELECT n.id, n.subject, n.body, n.status, n.created_at, u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = $1`,
    [notificationId],
  );
  const n = rows[0];
  if (!n) throw new UnrecoverableError('notification not found');
  if (n.status === 'sent') return { skipped: true };
  try {
    const providerId = await sendEmail({ to: n.email, subject: n.subject, body: n.body });
    await pool.query(
      `UPDATE notifications SET status = 'sent', attempts = $2, provider_message_id = $3, sent_at = now(), last_error = NULL WHERE id = $1 AND status <> 'sent'`,
      [n.id, attempt, providerId],
    );
    notificationLag.observe((Date.now() - new Date(n.created_at).getTime()) / 1000);
    return { sent: true };
  } catch (err) {
    await pool.query('UPDATE notifications SET attempts = $2, last_error = $3 WHERE id = $1', [
      n.id,
      attempt,
      (err as Error).message.slice(0, 300),
    ]);
    throw err;
  }
}

export async function markNotificationFailed(notificationId: string) {
  await pool.query(`UPDATE notifications SET status = 'failed' WHERE id = $1 AND status = 'queued'`, [notificationId]);
}

/** Domain events from the outbox. Each handler is safe to run more than once. */
export async function processEvent(type: string, data: Record<string, unknown>, attempt = 1, maxAttempts = 5) {
  switch (type) {
    case 'order.paid':
      return notifyOrderPaid(String(data.orderId));
    case 'order.cancelled':
      return notifyOrderCancelled(String(data.orderId));
    case 'shipment.requested':
      return requestLabel(String(data.shipmentId));
    case 'refund.requested':
      return processRefund(String(data.refundId));
    case 'feed.import':
      try {
        return await processFeedImport(String(data.feedImportId));
      } catch (err) {
        if (attempt >= maxAttempts) await markFeedFailed(String(data.feedImportId), (err as Error).message);
        throw err;
      }
    default:
      return { ignored: type };
  }
}

/** Periodic jobs. All are idempotent and safe to run on several workers at once. */
export async function runMaintenance(name: string) {
  switch (name) {
    case 'expire-orders':
      return { expired: await expireUnpaidOrders() };
    case 'abandon-carts':
      return { abandoned: await abandonStaleCarts(env.CART_ABANDON_HOURS) };
    case 'reconcile-shipments':
      return reconcileShipments(30);
    case 'retry-refunds': {
      // Refunds still pending after 10 minutes (provider was down): send again with the same key.
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM refunds WHERE status = 'pending' AND created_at < now() - interval '10 minutes' LIMIT 50`,
      );
      for (const r of rows)
        await processRefund(r.id).catch((err) => logger.warn({ refundId: r.id, err: (err as Error).message }, 'refund retry failed'));
      return { retried: rows.length };
    }
    case 'refresh-recommender':
      return refreshRecommenderModel();
    default:
      return { ignored: name };
  }
}

/** name -> interval in ms, used by both job runners. */
export const MAINTENANCE_SCHEDULE: Record<string, number> = {
  'expire-orders': 60_000,
  'abandon-carts': 3_600_000,
  'reconcile-shipments': 600_000,
  'retry-refunds': 300_000,
  'refresh-recommender': 900_000,
};
