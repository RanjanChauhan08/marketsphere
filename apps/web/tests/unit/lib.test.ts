import { describe, expect, it } from 'vitest';
import { safeNext } from '@/components/auth/LoginForm';
import { canAccess, homeFor, isProtectedPath } from '@/lib/auth/roles';
import { attrs, inr, label } from '@/lib/format';
import { cardSchema, discountFormSchema, parseAttributes, signUpSchema, stockMoveSchema, toCents } from '@/lib/validation/schemas';

describe('money and labels', () => {
  it('formats paise as rupees and converts back without float drift', () => {
    expect(inr(129900)).toContain('1,299');
    expect(inr(null)).toBe('—');
    expect(toCents(19.99)).toBe(1999);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(label('partially_shipped')).toBe('Partially shipped');
    expect(attrs({ color: 'Black', size: 'M' })).toContain('Black');
  });
  it('parses "key: value" attribute lists', () => {
    expect(parseAttributes('color: Black, size: M')).toEqual({ color: 'Black', size: 'M' });
    expect(parseAttributes('')).toEqual({});
  });
});

describe('form schemas (fast feedback only; the API re-validates)', () => {
  it('accepts only 16-digit sandbox test card numbers', () => {
    expect(cardSchema.safeParse({ cardNumber: '4242 4242 4242 4242', expMonth: 12, expYear: 2030, cvc: '123' }).success).toBe(true);
    expect(cardSchema.safeParse({ cardNumber: '4242', expMonth: 12, expYear: 2030, cvc: '123' }).success).toBe(false);
  });
  it('caps percent discounts at 90% and requires ₹1+ for fixed ones', () => {
    const base = { code: 'SAVE10', description: 'Ten off', minSubtotal: 0 };
    expect(discountFormSchema.safeParse({ ...base, kind: 'percent', value: 95 }).success).toBe(false);
    expect(discountFormSchema.safeParse({ ...base, kind: 'percent', value: 10 }).success).toBe(true);
    expect(discountFormSchema.safeParse({ ...base, kind: 'fixed', value: 0.5 }).success).toBe(false);
    expect(discountFormSchema.safeParse({ ...base, code: 'x', kind: 'free_shipping', value: 0 }).success).toBe(false);
  });
  it('requires strong passwords at sign-up', () => {
    expect(signUpSchema.safeParse({ name: 'Asha', email: 'a@b.test', password: 'short', accountType: 'customer' }).success).toBe(false);
    expect(signUpSchema.safeParse({ name: 'Asha', email: 'a@b.test', password: 'LongEnough123', accountType: 'seller' }).success).toBe(
      true,
    );
  });
  it('rejects zero-unit stock movements', () => {
    expect(stockMoveSchema.safeParse({ kind: 'adjust', quantity: 0, reason: 'count' }).success).toBe(false);
    expect(stockMoveSchema.safeParse({ kind: 'receive', quantity: 5, reason: 'DN-001' }).success).toBe(true);
  });
});

describe('routing helpers', () => {
  it('only follows same-site relative "next" paths after sign-in', () => {
    expect(safeNext('/checkout')).toBe('/checkout');
    expect(safeNext('/products/x?sku=1')).toBe('/products/x?sku=1');
    expect(safeNext('//evil.test')).toBeNull();
    expect(safeNext('https://evil.test')).toBeNull();
    expect(safeNext(null)).toBeNull();
  });
  it('maps roles to areas and blocks cross-role pages', () => {
    expect(homeFor('customer')).toBe('/');
    expect(homeFor('warehouse_operator')).toBe('/warehouse');
    expect(isProtectedPath('/products/abc')).toBe(false);
    expect(canAccess('seller', '/seller/products')).toBe(true);
    expect(canAccess('seller', '/checkout')).toBe(false);
    expect(canAccess('marketplace_admin', '/support/orders')).toBe(true);
    expect(canAccess('support_agent', '/admin')).toBe(false);
  });
});
