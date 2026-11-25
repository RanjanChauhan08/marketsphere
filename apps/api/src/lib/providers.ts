/**
 * Clients for the sandbox providers (services/sandbox): SandPay (payments), SandShip (shipping labels
 * and tracking) and SandStore (object storage). They are sandboxes, NOT real providers: no money moves
 * and no parcel ships (see docs/limitations.md).
 *
 * Reliability rules: every call has a hard timeout; every state-changing call carries an
 * Idempotency-Key, which is what makes retrying it safe (the provider returns the original result for a
 * repeated key instead of charging, refunding or creating a label twice). Calls without a key are
 * never retried. Provider errors become safe AppErrors; raw provider responses are never shown to users.
 */
import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { fetchWithRetry, HttpError } from './http-client.js';
import { logger } from './logger.js';
import { providerCalls } from './metrics.js';
import { signServiceToken } from './service-token.js';

type Target = 'sandpay' | 'sandship' | 'storage' | 'engine' | 'recommender';

async function call<T>(
  target: Target,
  url: string,
  init: RequestInit & { idempotencyKey?: string },
  opts: { retries?: number; timeoutMs?: number; unavailable: string },
): Promise<T> {
  const headers = new Headers(init.headers);
  if (target === 'engine' || target === 'recommender') headers.set('Authorization', `Bearer ${await signServiceToken('marketsphere-api')}`);
  else headers.set('X-Sandbox-Key', env.SANDBOX_API_KEY);
  if (init.idempotencyKey) headers.set('Idempotency-Key', init.idempotencyKey);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const safeToRetry = (init.method ?? 'GET') === 'GET' || Boolean(init.idempotencyKey);
  try {
    const res = await fetchWithRetry(
      url,
      { ...init, headers },
      { timeoutMs: opts.timeoutMs ?? env.PROVIDER_TIMEOUT_MS, retries: safeToRetry ? (opts.retries ?? 2) : 0, baseDelayMs: 150 },
    );
    providerCalls.inc({ target, outcome: 'ok' });
    if (res.status === 204) return undefined as T;
    const type = res.headers.get('content-type') ?? '';
    return (type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer())) as T;
  } catch (err) {
    providerCalls.inc({ target, outcome: err instanceof HttpError ? `http_${err.status}` : 'unreachable' });
    logger.warn({ target, err: (err as Error).message }, 'provider call failed');
    if (err instanceof HttpError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429)
      throw new AppError(422, 'PROVIDER_REJECTED', `${opts.unavailable} rejected the request.`, { provider: target, status: err.status });
    throw new AppError(
      503,
      'PROVIDER_UNAVAILABLE',
      `${opts.unavailable} is unavailable right now. Nothing was charged or changed; try again shortly.`,
      {
        provider: target,
      },
    );
  }
}

// ------------------------------------------------------------------ SandPay
export interface PaymentIntent {
  id: string;
  status: 'requires_payment' | 'processing' | 'succeeded' | 'failed' | 'cancelled';
  amount: number;
  currency: string;
  metadata: Record<string, string>;
  failureCode?: string | null;
}

export const sandpay = {
  createIntent: (p: { amountCents: number; orderId: string; orderNumber: string }, idempotencyKey: string) =>
    call<PaymentIntent>(
      'sandpay',
      `${env.SANDBOX_URL}/pay/v1/payment_intents`,
      {
        method: 'POST',
        idempotencyKey,
        body: JSON.stringify({
          amount: p.amountCents,
          currency: 'INR',
          metadata: { orderId: p.orderId, orderNumber: p.orderNumber },
          webhookUrl: `${env.PUBLIC_API_URL}/api/v1/webhooks/sandpay`,
        }),
      },
      { unavailable: 'The payment provider' },
    ),
  /** The sandbox card form: only published TEST card numbers are accepted by the sandbox. */
  confirm: (intentId: string, card: { number: string; expMonth: number; expYear: number; cvc: string }, idempotencyKey: string) =>
    call<PaymentIntent>(
      'sandpay',
      `${env.SANDBOX_URL}/pay/v1/payment_intents/${encodeURIComponent(intentId)}/confirm`,
      { method: 'POST', idempotencyKey, body: JSON.stringify({ card }) },
      { unavailable: 'The payment provider' },
    ),
  getIntent: (intentId: string) =>
    call<PaymentIntent>(
      'sandpay',
      `${env.SANDBOX_URL}/pay/v1/payment_intents/${encodeURIComponent(intentId)}`,
      { method: 'GET' },
      {
        unavailable: 'The payment provider',
      },
    ),
  refund: (p: { intentId: string; amountCents: number; refundId: string }, idempotencyKey: string) =>
    call<{ id: string; status: 'pending' | 'succeeded' | 'failed'; amount: number }>(
      'sandpay',
      `${env.SANDBOX_URL}/pay/v1/refunds`,
      {
        method: 'POST',
        idempotencyKey,
        body: JSON.stringify({
          paymentIntent: p.intentId,
          amount: p.amountCents,
          metadata: { refundId: p.refundId },
          webhookUrl: `${env.PUBLIC_API_URL}/api/v1/webhooks/sandpay`,
        }),
      },
      { unavailable: 'The payment provider' },
    ),
};

// ------------------------------------------------------------------ SandShip
export interface ProviderShipment {
  id: string;
  trackingNumber: string;
  status: string;
  seq: number;
  events?: { seq: number; status: string; description: string; occurredAt: string }[];
}

export const sandship = {
  createShipment: (
    p: { shipmentId: string; fromPincode: string; to: { name: string; city: string; pincode: string }; weightGrams: number },
    idempotencyKey: string,
  ) =>
    call<ProviderShipment>(
      'sandship',
      `${env.SANDBOX_URL}/ship/v1/shipments`,
      {
        method: 'POST',
        idempotencyKey,
        body: JSON.stringify({ ...p, reference: p.shipmentId, webhookUrl: `${env.PUBLIC_API_URL}/api/v1/webhooks/sandship` }),
      },
      { unavailable: 'The shipping provider' },
    ),
  getShipment: (providerId: string) =>
    call<ProviderShipment>(
      'sandship',
      `${env.SANDBOX_URL}/ship/v1/shipments/${encodeURIComponent(providerId)}`,
      { method: 'GET' },
      {
        unavailable: 'The shipping provider',
      },
    ),
};

// ------------------------------------------------------------------ SandStore (object storage)
export const storage = {
  put: (key: string, body: Buffer, contentType: string) =>
    call<{ key: string; size: number }>(
      'storage',
      `${env.SANDBOX_URL}/storage/v1/objects/${encodeURIComponent(key)}`,
      // PUT of the same key with the same bytes is naturally idempotent.
      {
        method: 'PUT',
        idempotencyKey: `put-${key}`.slice(0, 100).replace(/[^A-Za-z0-9_-]/g, '-'),
        body: new Uint8Array(body),
        headers: { 'Content-Type': contentType },
      },
      { unavailable: 'File storage' },
    ),
  get: (key: string) =>
    call<Buffer>(
      'storage',
      `${env.SANDBOX_URL}/storage/v1/objects/${encodeURIComponent(key)}`,
      { method: 'GET' },
      { unavailable: 'File storage' },
    ),
};

// ------------------------------------------------------------------ internal Python services
/** Pure computations (pricing, feeds): retrying is always safe. */
export const engine = <T>(path: string, body: unknown, timeoutMs = 8_000) =>
  call<{ data: T }>(
    'engine',
    `${env.ENGINE_URL}${path}`,
    { method: 'POST', body: JSON.stringify(body) },
    {
      unavailable: 'The pricing engine',
      timeoutMs,
      retries: 2,
    },
  ).then((r) => r.data);

export const recommender = <T>(path: string, init: { method: 'GET' | 'POST'; body?: unknown; timeoutMs?: number }) =>
  call<{ data: T }>(
    'recommender',
    `${env.RECOMMENDER_URL}${path}`,
    {
      method: init.method,
      body: init.body ? JSON.stringify(init.body) : undefined,
      ...(init.method === 'POST' ? { idempotencyKey: `rec-${Date.now()}` } : {}),
    },
    { unavailable: 'The recommendation service', timeoutMs: init.timeoutMs ?? 2_000, retries: 0 },
  ).then((r) => r.data);
