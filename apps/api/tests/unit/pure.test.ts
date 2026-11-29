/** Pure logic: webhook signatures, state machines, permissions, upload sniffing, pagination, money, config. */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env.js';
import { hmacSha256, safeEqual } from '../../src/lib/crypto.js';
import { decodeCursor, encodeCursor, paginate } from '../../src/lib/pagination.js';
import { can, permissionMatrix, ROLES } from '../../src/lib/permissions.js';
import {
  assertTransition,
  assertVersion,
  canTransition,
  ORDER,
  PAYMENT,
  RETURN,
  SELLER,
  SELLER_ORDER,
  SETTLEMENT,
  SHIPMENT,
} from '../../src/lib/state.js';
import { address, formatInr } from '../../src/lib/validation.js';
import { commissionFor } from '../../src/db/seed.js';
import { sniffUpload } from '../../src/modules/seller/catalog.js';
import { SIGNATURE_TOLERANCE_SECONDS, verifySignature } from '../../src/modules/webhooks/routes.js';
import { TEST_ENV } from '../env.js';

const SECRET = 'unit-test-webhook-secret-that-is-long-enough';
const sign = (body: string, ts: number) => `t=${ts},v1=${hmacSha256(SECRET, `${ts}.${body}`)}`;

describe('webhook signatures', () => {
  const body = Buffer.from('{"id":"evt_1","type":"payment_intent.succeeded","data":{}}');
  const now = 1_764_650_000_000;
  const ts = now / 1000;

  it('accepts a correct, fresh signature', () => {
    expect(verifySignature(body, sign(body.toString(), ts), SECRET, now)).toBe(true);
  });

  it('rejects tampering, wrong secrets, stale or future timestamps and malformed headers', () => {
    expect(verifySignature(Buffer.from(body.toString().replace('evt_1', 'evt_2')), sign(body.toString(), ts), SECRET, now)).toBe(false);
    expect(verifySignature(body, sign(body.toString(), ts), 'another-secret-of-sufficient-length-1234', now)).toBe(false);
    expect(verifySignature(body, sign(body.toString(), ts - SIGNATURE_TOLERANCE_SECONDS - 1), SECRET, now)).toBe(false);
    expect(verifySignature(body, sign(body.toString(), ts + SIGNATURE_TOLERANCE_SECONDS + 1), SECRET, now)).toBe(false);
    for (const h of [undefined, '', 'v1=abc', 't=abc,v1=def', `t=${ts}`, `t=${ts},v1=${'z'.repeat(64)}`])
      expect(verifySignature(body, h, SECRET, now)).toBe(false);
  });

  it('compares in constant time and handles different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('state machines', () => {
  it('allow only the documented moves', () => {
    expect(canTransition(ORDER, 'pending_payment', 'paid')).toBe(true);
    expect(canTransition(ORDER, 'cancelled', 'paid')).toBe(false); // a late payment is refunded instead
    expect(canTransition(SELLER_ORDER, 'shipped', 'to_fulfil')).toBe(false);
    expect(canTransition(SHIPMENT, 'delivered', 'in_transit')).toBe(false);
    expect(canTransition(SHIPMENT, 'exception', 'delivered')).toBe(true);
    expect(canTransition(RETURN, 'requested', 'refunded')).toBe(false);
    expect(canTransition(SELLER, 'suspended', 'approved')).toBe(true);
    expect(canTransition(SETTLEMENT, 'draft', 'paid')).toBe(false);
    expect(canTransition(PAYMENT, 'succeeded', 'failed')).toBe(false);
  });

  it('every target state exists in its machine (no typos)', () => {
    for (const m of [ORDER, SELLER_ORDER, SHIPMENT, RETURN, SELLER, SETTLEMENT, PAYMENT])
      for (const targets of Object.values(m)) for (const t of targets) expect(Object.keys(m)).toContain(t);
  });

  it('explains refused transitions and stale versions', () => {
    expect(() => assertTransition(RETURN, 'return', 'rejected', 'approved')).toThrow(/rejected and cannot be moved to approved/);
    expect(() => assertVersion('"3"', 4)).toThrow(/changed by someone else/);
    expect(() => assertVersion('W/"4"', 4)).not.toThrow();
    expect(() => assertVersion(undefined, 4)).not.toThrow();
  });
});

describe('least privilege', () => {
  it('keeps each role to its job', () => {
    expect(can('customer', 'orders:place')).toBe(true);
    expect(can('seller', 'orders:place')).toBe(false);
    expect(can('seller', 'orders:read_any')).toBe(false);
    expect(can('warehouse_operator', 'refunds:issue')).toBe(false);
    expect(can('support_agent', 'refunds:issue')).toBe(true);
    expect(can('support_agent', 'disputes:resolve')).toBe(false);
    expect(can('support_agent', 'settlements:manage')).toBe(false);
    expect(can('marketplace_admin', 'catalog:manage_own')).toBe(false); // admins moderate, they do not sell
  });

  it('every permission names only known roles', () => {
    for (const roles of Object.values(permissionMatrix())) for (const r of roles) expect(ROLES).toContain(r);
  });
});

describe('upload sniffing', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);

  it('accepts real images and UTF-8 CSV', () => {
    expect(sniffUpload('image/png', png)).toEqual({ contentType: 'image/png', ext: 'png' });
    expect(sniffUpload('image/jpeg', jpg).ext).toBe('jpg');
    expect(sniffUpload('image/webp', webp).ext).toBe('webp');
    expect(sniffUpload('text/csv', Buffer.from('sku,price\nA-1,10\n')).ext).toBe('csv');
  });

  it('rejects mismatches, other types, binary CSV and large CSV', () => {
    expect(() => sniffUpload('image/png', jpg)).toThrow(/does not match/);
    expect(() => sniffUpload('image/svg+xml', Buffer.from('<svg/>'))).toThrow(/PNG, JPEG or WebP/);
    expect(() => sniffUpload('text/csv', Buffer.from([0x61, 0x00, 0x62]))).toThrow(/not a text CSV/);
    expect(() => sniffUpload('text/csv', Buffer.from([0xff, 0xfe, 0x41]))).toThrow(/UTF-8/);
    expect(() => sniffUpload('text/csv', Buffer.alloc(1_048_577, 0x61))).toThrow(/at most 1 MB/);
  });
});

describe('pagination and money', () => {
  it('round-trips cursors and rejects garbage', () => {
    const c = { createdAt: '2026-12-01T10:00:00.123456+00', id: 'abc' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
    expect(decodeCursor(undefined)).toBeNull();
    expect(() => decodeCursor('not-a-cursor')).toThrow(/Invalid pagination cursor/);
  });

  it('pages with a next cursor only when there is more', () => {
    const rows = [1, 2, 3].map((i) => ({ id: String(i), created_at: `2026-12-0${i}T00:00:00Z`, cursor_ts: `ts${i}` }));
    expect(paginate(rows, 2).nextCursor).not.toBeNull();
    expect(paginate(rows, 3).nextCursor).toBeNull();
    expect(paginate(rows, 2).items[0]).not.toHaveProperty('cursor_ts');
  });

  it('formats rupees and rounds commission half up (same rule as the engine)', () => {
    expect(formatInr(123456)).toBe('₹1,234.56');
    expect(commissionFor(10005, 1000)).toBe(1001);
    expect(commissionFor(10004, 1000)).toBe(1000);
  });

  it('validates Indian addresses', () => {
    const ok = { name: 'A B', line1: '1 Road', city: 'Pune', state: 'MH', pincode: '411001', phone: '+919800000000' };
    expect(address.safeParse(ok).success).toBe(true);
    expect(address.safeParse({ ...ok, pincode: '011001' }).success).toBe(false);
    expect(address.safeParse({ ...ok, phone: '98000' }).success).toBe(false);
  });
});

describe('configuration', () => {
  it('fails fast on weak secrets and normalises service URLs', () => {
    expect(() => loadEnv({ ...TEST_ENV, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadEnv({ ...TEST_ENV, SANDPAY_WEBHOOK_SECRET: 'short' })).toThrow(/SANDPAY_WEBHOOK_SECRET/);
    expect(loadEnv({ ...TEST_ENV, ENGINE_URL: 'engine:8000' }).ENGINE_URL).toBe('http://engine:8000');
    expect(loadEnv({ ...TEST_ENV, SANDBOX_URL: 'https://sandbox.example.com/' }).SANDBOX_URL).toBe('https://sandbox.example.com');
    expect(() => loadEnv({ ...TEST_ENV, RESERVATION_MINUTES: '500' })).toThrow(/RESERVATION_MINUTES/);
  });

  it('reads NAME_FILE secrets so secrets need not live in environment variables', async () => {
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'ms-')), 'sandbox-key');
    writeFileSync(file, 'file-secret-that-is-definitely-32-characters-long\n');
    const { SANDBOX_API_KEY: _drop, ...rest } = TEST_ENV;
    expect(loadEnv({ ...rest, SANDBOX_API_KEY_FILE: file }).SANDBOX_API_KEY).toBe('file-secret-that-is-definitely-32-characters-long');
  });

  it('inline job mode needs no Redis but must run jobs in the API', () => {
    const { REDIS_URL: _r, ...rest } = TEST_ENV;
    expect(loadEnv({ ...rest, JOB_BACKEND: 'inline', RUN_JOBS_IN_API: 'true' }).REDIS_URL).toBeUndefined();
    expect(() => loadEnv({ ...rest, JOB_BACKEND: 'inline', RUN_JOBS_IN_API: 'false' })).toThrow(/RUN_JOBS_IN_API/);
  });

  it('builds its own database URL on a shared server from SHARED_PG_*', () => {
    const { DATABASE_URL: _d, ...rest } = TEST_ENV;
    const e = loadEnv({
      ...rest,
      SHARED_PG_HOST: 'dpg-1',
      SHARED_PG_USER: 'ws',
      SHARED_PG_PASSWORD: 'p@ss',
      SHARED_PG_DATABASE: 'worksphere',
    });
    expect(e.DATABASE_URL).toBe('postgres://ws:p%40ss@dpg-1:5432/marketsphere');
    expect(e.DATABASE_ADMIN_URL).toBe('postgres://ws:p%40ss@dpg-1:5432/worksphere');
  });
});
