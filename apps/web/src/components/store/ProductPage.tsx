'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { FormAlert } from '@/components/forms/FormAlert';
import { useOptionalSession } from '@/components/providers/SessionContext';
import { QueryState } from '@/components/ui/QueryState';
import { btn } from '@/components/ui/Table';
import { ApiError } from '@/lib/bff';
import { attrs, formatDate } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import type { ProductCard, ProductDetail } from '@/lib/types';
import { Price, ProductGrid, ProductImage, Stars } from './ProductBits';

interface Review {
  id: string;
  rating: number;
  title: string;
  body: string;
  author: string;
  seller_reply: string | null;
  created_at: string;
}

export function ProductPage({ slug }: { slug: string }) {
  const router = useRouter();
  const session = useOptionalSession();
  const product = useData<ProductDetail>(`catalog/products/${encodeURIComponent(slug)}`);
  const p = product.data;
  const reviews = useData<Review[]>(p ? `catalog/products/${p.id}/reviews` : null);
  const recs = useData<{ source: string; items: ProductCard[] }>(p ? `catalog/products/${p.id}/recommendations?limit=4` : null);
  const [skuId, setSkuId] = useState<string | null>(null);
  const [qty, setQty] = useState(1);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const add = useAction('PUT');

  const selected = p?.skus.find((s) => s.id === (skuId ?? p.skus.find((x) => x.available > 0)?.id ?? p.skus[0]?.id));

  async function addToCart() {
    if (!session) return router.push(`/login?next=/products/${slug}`);
    if (!selected) return;
    setError(null);
    setMessage(null);
    try {
      await add.mutateAsync({ path: 'cart/items', body: { skuId: selected.id, quantity: qty } });
      setMessage('Added to your cart.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add to cart.');
    }
  }

  return (
    <QueryState isLoading={product.isLoading} error={product.error}>
      {p && (
        <div className="space-y-10">
          <nav aria-label="Breadcrumb" className="text-sm text-slate-500">
            <Link href="/" className="hover:underline">
              Home
            </Link>{' '}
            /{' '}
            <Link href={`/search?category=${p.category}`} className="hover:underline">
              {p.category_name}
            </Link>
          </nav>
          <div className="grid gap-8 md:grid-cols-2">
            <ProductImage imageKey={p.images[0]?.key} title={p.images[0]?.alt_text ?? p.title} />
            <div className="space-y-4">
              <div>
                <h1 className="text-2xl font-semibold">{p.title}</h1>
                <p className="text-sm text-slate-600">
                  {p.brand && <>{p.brand} · </>}sold by{' '}
                  <Link href={`/search?seller=${p.seller_slug}`} className="text-indigo-700 hover:underline">
                    {p.seller_name}
                  </Link>
                </p>
                <Stars value={p.rating_avg} count={p.rating_count} />
              </div>
              {selected && (
                <div className="text-2xl">
                  <Price cents={selected.price_cents} compareAt={selected.compare_at_cents} />
                </div>
              )}
              {p.skus.length > 1 && (
                <fieldset>
                  <legend className="mb-2 text-sm font-medium">Choose a variant</legend>
                  <div className="flex flex-wrap gap-2">
                    {p.skus.map((s) => (
                      <label
                        key={s.id}
                        className={`cursor-pointer rounded-md border px-3 py-2 text-sm ${selected?.id === s.id ? 'border-indigo-600 bg-indigo-50' : 'border-slate-300'} ${s.available === 0 ? 'opacity-50' : ''}`}
                      >
                        <input
                          type="radio"
                          name="variant"
                          value={s.id}
                          checked={selected?.id === s.id}
                          onChange={() => setSkuId(s.id)}
                          className="sr-only"
                        />
                        {attrs(s.attributes) || s.sku_code}
                        {s.available === 0 && ' (sold out)'}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {selected && (
                <p
                  className={`text-sm font-medium ${selected.available === 0 ? 'text-red-600' : selected.available <= 3 ? 'text-amber-700' : 'text-green-700'}`}
                  role="status"
                >
                  {selected.available === 0 ? 'Out of stock' : selected.available <= 3 ? `Only ${selected.available} left` : 'In stock'}
                </p>
              )}
              {session && session.role !== 'customer' ? (
                <p className="text-sm text-slate-600">Sign in with a customer account to buy.</p>
              ) : (
                <div className="flex items-end gap-3">
                  <label className="text-sm">
                    Quantity
                    <select
                      value={qty}
                      onChange={(e) => setQty(Number(e.target.value))}
                      className="ml-2 rounded-md border border-slate-300 px-2 py-1.5"
                      disabled={!selected || selected.available === 0}
                    >
                      {Array.from({ length: Math.min(10, Math.max(1, selected?.available ?? 1)) }, (_, i) => i + 1).map((n) => (
                        <option key={n}>{n}</option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    onClick={addToCart}
                    disabled={!selected || selected.available === 0 || add.isPending}
                    className={btn}
                  >
                    {add.isPending ? 'Adding…' : 'Add to cart'}
                  </button>
                </div>
              )}
              {message && (
                <p role="status" className="text-sm text-green-700">
                  {message}{' '}
                  <Link href="/cart" className="underline">
                    View cart
                  </Link>
                </p>
              )}
              <FormAlert message={error} />
              <div className="prose prose-sm max-w-none whitespace-pre-line text-slate-700">{p.description}</div>
            </div>
          </div>
          {recs.data && recs.data.items.length > 0 && (
            <section aria-labelledby="similar">
              <h2 id="similar" className="mb-3 text-lg font-semibold">
                You may also like
              </h2>
              <ProductGrid items={recs.data.items} label="Similar products" />
            </section>
          )}
          <section aria-labelledby="reviews">
            <h2 id="reviews" className="mb-3 text-lg font-semibold">
              Reviews from verified buyers
            </h2>
            {reviews.data?.length ? (
              <ul className="space-y-3">
                {reviews.data.map((r) => (
                  <li key={r.id} className="rounded-xl border border-slate-200 bg-white p-4">
                    <Stars value={r.rating} />
                    <h3 className="mt-1 font-medium">{r.title}</h3>
                    <p className="text-sm text-slate-700">{r.body}</p>
                    <p className="mt-1 text-xs text-slate-500">
                      {r.author} · {formatDate(r.created_at)}
                    </p>
                    {r.seller_reply && <p className="mt-2 rounded-md bg-slate-50 p-2 text-sm">Seller reply: {r.seller_reply}</p>}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate-600">No reviews yet.</p>
            )}
          </section>
        </div>
      )}
    </QueryState>
  );
}
