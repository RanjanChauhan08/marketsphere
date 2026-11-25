import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const jobsProcessed = new client.Counter({
  name: 'jobs_processed_total',
  help: 'Background jobs processed, by queue and outcome',
  labelNames: ['queue', 'outcome'] as const,
  registers: [registry],
});

export const reservationOutcomes = new client.Counter({
  name: 'marketsphere_reservations_total',
  help: 'Stock reservation attempts by outcome (reserved, insufficient, released, expired, committed)',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const checkoutOutcomes = new client.Counter({
  name: 'marketsphere_checkouts_total',
  help: 'Checkout attempts by outcome',
  labelNames: ['outcome'] as const,
  registers: [registry],
});

export const webhookEvents = new client.Counter({
  name: 'marketsphere_webhook_events_total',
  help: 'Provider webhooks by provider and outcome (applied, duplicate, ignored, rejected, failed)',
  labelNames: ['provider', 'outcome'] as const,
  registers: [registry],
});

export const providerCalls = new client.Counter({
  name: 'marketsphere_provider_calls_total',
  help: 'Outbound calls to sandbox providers and internal services by target and outcome',
  labelNames: ['target', 'outcome'] as const,
  registers: [registry],
});

export const searchDuration = new client.Histogram({
  name: 'marketsphere_search_duration_seconds',
  help: 'Product search duration, by cache result',
  labelNames: ['cache'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
});

export const notificationLag = new client.Histogram({
  name: 'marketsphere_notification_delivery_seconds',
  help: 'Seconds from an email being queued to being sent',
  buckets: [1, 5, 15, 60, 300, 900, 3600],
  registers: [registry],
});
