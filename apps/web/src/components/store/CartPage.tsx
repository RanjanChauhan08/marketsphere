'use client';

import Link from 'next/link';
import { useState } from 'react';
import { FormAlert } from '@/components/forms/FormAlert';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { attrs, inr } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import type { Cart, Quote } from '@/lib/types';

export function QuoteSummary({ quote }: { quote: Quote }) {
  return (
    <dl className="space-y-1 text-sm">
      <div className="flex justify-between">
        <dt>Subtotal</dt>
        <dd>{inr(quote.subtotalCents)}</dd>
      </div>
      <div className="flex justify-between">
        <dt>Shipping</dt>
        <dd>{quote.shippingCents ? inr(quote.shippingCents) : 'Free'}</dd>
      </div>
      {quote.discountCents > 0 && (
        <div className="flex justify-between text-green-700">
          <dt>Discount{quote.discount ? ` (${quote.discount.code})` : ''}</dt>
          <dd>−{inr(quote.discountCents)}</dd>
        </div>
      )}
      <div className="flex justify-between border-t border-slate-200 pt-2 text-base font-semibold">
        <dt>Total</dt>
        <dd>{inr(quote.totalCents)}</dd>
      </div>
    </dl>
  );
}

export function CartPage() {
  const cart = useData<Cart>('cart');
  const setQty = useAction('PUT');
  const remove = useAction('DELETE');
  const [error, setError] = useState<string | null>(null);

  async function change(skuId: string, quantity: number) {
    setError(null);
    try {
      await setQty.mutateAsync({ path: 'cart/items', body: { skuId, quantity } });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update the cart.');
    }
  }

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Your cart</h1>
      <QueryState isLoading={cart.isLoading} error={cart.error}>
        {!cart.data?.items.length ? (
          <EmptyState title="Your cart is empty" description="Find something you like and add it here." />
        ) : (
          <div className="gap-6 md:flex">
            <div className="min-w-0 flex-1 space-y-3">
              <FormAlert message={error} />
              {cart.data.warnings.map((w) => (
                <p key={w} role="alert" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  {w}
                </p>
              ))}
              <ul className="space-y-3" aria-label="Cart items">
                {cart.data.items.map((i) => (
                  <li
                    key={i.skuId}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4"
                  >
                    <div>
                      <Link href={`/products/${i.productSlug}`} className="font-medium hover:underline">
                        {i.productTitle}
                      </Link>
                      <p className="text-xs text-slate-500">
                        {attrs(i.attributes) || i.skuCode} · sold by {i.sellerName}
                      </p>
                      <p className="text-sm">{inr(i.unitPriceCents)} each</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <label className="text-sm">
                        <span className="sr-only">Quantity of {i.productTitle}</span>
                        <select
                          value={i.quantity}
                          onChange={(e) => change(i.skuId, Number(e.target.value))}
                          className="rounded-md border border-slate-300 px-2 py-1"
                          disabled={!i.purchasable}
                        >
                          {Array.from({ length: 10 }, (_, n) => n + 1).map((n) => (
                            <option key={n}>{n}</option>
                          ))}
                        </select>
                      </label>
                      <button type="button" className={btnSecondary} onClick={() => remove.mutate({ path: `cart/items/${i.skuId}` })}>
                        Remove
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
            <aside className="mt-4 h-fit rounded-xl border border-slate-200 bg-white p-4 md:mt-0 md:w-72" aria-label="Order summary">
              {cart.data.quote ? (
                <QuoteSummary quote={cart.data.quote} />
              ) : (
                <p className="text-sm text-slate-600">Totals are confirmed at checkout.</p>
              )}
              <Link href="/checkout" className={`${btn} mt-4 block text-center`}>
                Go to checkout
              </Link>
            </aside>
          </div>
        )}
      </QueryState>
    </div>
  );
}
