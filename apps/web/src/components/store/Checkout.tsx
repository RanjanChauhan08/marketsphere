'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btnSecondary } from '@/components/ui/Table';
import { ApiError, bff, newIdempotencyKey } from '@/lib/bff';
import { applyFieldErrors } from '@/lib/form-errors';
import { inr } from '@/lib/format';
import { useData } from '@/lib/queries';
import type { Cart, Order } from '@/lib/types';
import { addressSchema } from '@/lib/validation/schemas';
import { QuoteSummary } from './CartPage';

type Address = z.infer<typeof addressSchema>;
const FIELDS: [keyof Address, string, string][] = [
  ['name', 'Full name', 'name'],
  ['line1', 'Address line 1', 'address-line1'],
  ['line2', 'Address line 2 (optional)', 'address-line2'],
  ['city', 'City', 'address-level2'],
  ['state', 'State', 'address-level1'],
  ['pincode', 'PIN code', 'postal-code'],
  ['phone', 'Phone', 'tel'],
];

export function Checkout() {
  const router = useRouter();
  const qc = useQueryClient();
  const [code, setCode] = useState('');
  const [applied, setApplied] = useState<string | undefined>();
  const cart = useData<Cart>(`cart${applied ? `?discountCode=${encodeURIComponent(applied)}` : ''}`);
  const [error, setError] = useState<string | null>(null);
  // One key per checkout attempt: a double click or a network retry can never place two orders.
  const key = useRef(newIdempotencyKey());
  const form = useForm<Address>({
    resolver: zodResolver(addressSchema),
    defaultValues: { name: '', line1: '', line2: '', city: '', state: '', pincode: '', phone: '+91' },
  });

  async function place(values: Address) {
    setError(null);
    try {
      const res = await bff<{ data: Order }>('checkout', {
        method: 'POST',
        idempotencyKey: key.current,
        body: {
          address: { ...values, line2: values.line2 || undefined },
          discountCode: applied,
          expectedTotalCents: cart.data?.quote?.totalCents,
        },
      });
      await qc.invalidateQueries();
      router.push(`/account/orders/${res.data.id}`);
    } catch (err) {
      if (err instanceof ApiError) {
        applyFieldErrors(form.setError, err.fields, 'address.');
        setError(err.message);
        if (err.code === 'PRICE_CHANGED' || err.code === 'OUT_OF_STOCK') {
          key.current = newIdempotencyKey();
          void cart.refetch();
        }
      } else setError('Could not place the order. Please try again.');
    }
  }

  const quote = cart.data?.quote;
  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Checkout</h1>
      <QueryState isLoading={cart.isLoading} error={cart.error}>
        {!cart.data?.items.length ? (
          <EmptyState title="Nothing to check out" description="Your cart is empty." />
        ) : (
          <div className="gap-6 md:flex">
            <form
              onSubmit={form.handleSubmit(place)}
              noValidate
              className="min-w-0 flex-1 space-y-4 rounded-xl border border-slate-200 bg-white p-5"
              aria-label="Delivery address"
            >
              <h2 className="font-semibold">Delivery address</h2>
              <FormAlert message={error} />
              <div className="grid gap-3 sm:grid-cols-2">
                {FIELDS.map(([name, labelText, autoComplete]) => (
                  <Field
                    key={name}
                    id={`addr-${name}`}
                    label={labelText}
                    error={form.formState.errors[name]?.message}
                    required={name !== 'line2'}
                  >
                    {(p) => <input {...p} {...form.register(name)} autoComplete={autoComplete} className={inputClassName} />}
                  </Field>
                ))}
              </div>
              <p className="text-xs text-slate-500">Stock is held for you for 15 minutes after you place the order, while you pay.</p>
              <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Placing order…">
                Place order{quote ? ` · ${inr(quote.totalCents)}` : ''}
              </SubmitButton>
            </form>
            <aside
              className="mt-4 h-fit space-y-4 rounded-xl border border-slate-200 bg-white p-4 md:mt-0 md:w-80"
              aria-label="Order summary"
            >
              <ul className="space-y-1 text-sm">
                {cart.data.items.map((i) => (
                  <li key={i.skuId} className="flex justify-between gap-2">
                    <span>
                      {i.quantity} × {i.productTitle}
                    </span>
                    <span>{inr(i.unitPriceCents * i.quantity)}</span>
                  </li>
                ))}
              </ul>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setApplied(code.trim() || undefined);
                }}
                className="space-y-1"
              >
                <label htmlFor="discount" className="text-sm font-medium">
                  Discount code
                </label>
                <div className="flex gap-2">
                  <input id="discount" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} className={inputClassName} />
                  <button type="submit" className={btnSecondary}>
                    Apply
                  </button>
                </div>
                {cart.data.discountError && (
                  <p role="alert" className="text-sm text-red-600">
                    {cart.data.discountError.message}
                  </p>
                )}
                {quote?.discount && !quote.discount.applied && (
                  <p role="alert" className="text-sm text-amber-700">
                    {quote.discount.reason}
                  </p>
                )}
              </form>
              {quote ? (
                <QuoteSummary quote={quote} />
              ) : (
                <p className="text-sm text-slate-600">Totals will be confirmed when you place the order.</p>
              )}
            </aside>
          </div>
        )}
      </QueryState>
    </div>
  );
}
