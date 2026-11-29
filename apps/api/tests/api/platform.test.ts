/** Health, metrics, error shape, safe failures, request ids, API docs and the OpenAPI contract. */
import { describe, expect, it, vi } from 'vitest';
import { openApiDocument } from '../../src/modules/health/docs.js';
import { ADMIN, api, ASHA, bearer, SUPPORT } from '../helpers.js';

describe('platform', () => {
  it('health, readiness and metrics', async () => {
    expect((await api().get('/health')).body.status).toBe('ok');
    const ready = await api().get('/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.checks.database).toBe('ok');
    const metrics = await api().get('/metrics');
    expect(metrics.text).toContain('marketsphere_reservations_total');
    expect(metrics.text).toContain('http_request_duration_seconds');
  });

  it('errors have one safe shape with a request id, never a stack trace', async () => {
    const res = await api()
      .get('/api/v1/nope')
      .set(await bearer(ASHA))
      .set('X-Request-Id', 'trace-12345678');
    expect(res.status).toBe(404);
    expect(res.headers['x-request-id']).toBe('trace-12345678');
    expect(res.body.error).toMatchObject({ requestId: 'trace-12345678' });
    const bad = await api().post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"email":');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect(JSON.stringify(bad.body)).not.toMatch(/at .*\.ts|stack/i);
    const big = await api()
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.c', password: 'x'.repeat(200_000) });
    expect(big.status).toBe(413);
  });

  it('an internal failure returns a generic 500 and logs the details server-side', async () => {
    const { pool } = await import('../../src/db/pool.js');
    const auth = await bearer(SUPPORT);
    // The first query of the request (session check) succeeds; the case list query fails.
    const real = pool.query.bind(pool);
    let calls = 0;
    const spy = vi.spyOn(pool, 'query').mockImplementation(((...args: Parameters<typeof pool.query>) => {
      calls++;
      return calls === 2 ? Promise.reject(new Error('connection to server lost (simulated)')) : real(...args);
    }) as typeof pool.query);
    const res = await api().get('/api/v1/support/cases').set(auth);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' });
    expect(JSON.stringify(res.body)).not.toContain('connection to server lost');
  });

  it('INCIDENT DRILL (database outage): an unreachable database gives 503 + Retry-After, not a 500', async () => {
    const { pool } = await import('../../src/db/pool.js');
    const auth = await bearer(SUPPORT);
    const err = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
    const spy = vi.spyOn(pool, 'query').mockRejectedValue(err);
    const res = await api().get('/api/v1/support/cases').set(auth);
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
  });

  it('sets security headers and forbids caching of personal responses', async () => {
    const res = await api()
      .get('/api/v1/me/profile')
      .set(await bearer(ASHA));
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('serves the OpenAPI document and Swagger UI', async () => {
    expect((await api().get('/api/v1/openapi.json')).body.info.title).toBe('MarketSphere API');
    expect((await api().get('/api/docs/')).status).toBe(200);
  });

  it('every documented operation exists in the running API (no 404 ROUTE_NOT_FOUND)', async () => {
    const paths = openApiDocument.paths as Record<string, Record<string, unknown>>;
    expect(Object.keys(paths).length).toBeGreaterThan(50);
    const auth = await bearer(ADMIN);
    for (const [path, ops] of Object.entries(paths)) {
      for (const method of Object.keys(ops).filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))) {
        const url = `/api/v1${path.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000')}`;
        const res = await (api() as unknown as Record<string, (u: string) => import('supertest').Test>)[method]!(url).set(auth).send({});
        expect(res.body?.error?.code, `${method.toUpperCase()} ${path}`).not.toBe('ROUTE_NOT_FOUND');
      }
    }
  });
});
