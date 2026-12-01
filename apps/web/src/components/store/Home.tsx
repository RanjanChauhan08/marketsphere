'use client';

import Link from 'next/link';
import { useOptionalSession } from '@/components/providers/SessionContext';
import { QueryState } from '@/components/ui/QueryState';
import { useData } from '@/lib/queries';
import type { Category, ProductCard, SearchResult } from '@/lib/types';
import { ProductGrid } from './ProductBits';

export function Home() {
  const session = useOptionalSession();
  const categories = useData<Category[]>('catalog/categories');
  const fresh = useData<SearchResult>('catalog/products?sort=newest&pageSize=8');
  const top = useData<SearchResult>('catalog/products?sort=rating&pageSize=8&inStock=true');
  const recs = useData<{ source: string; items: ProductCard[] }>(session?.role === 'customer' ? 'account/recommendations?limit=8' : null);
  return (
    <div className="space-y-10">
      <section className="rounded-2xl bg-gradient-to-r from-indigo-600 to-violet-600 p-8 text-white">
        <h1 className="text-3xl font-bold">Shop independent sellers, all in one place</h1>
        <p className="mt-2 max-w-xl text-indigo-100">
          Fashion, gadgets, home and outdoor gear from verified sellers. Every order is protected: stock is held while you pay and refunds
          are automatic.
        </p>
        <p className="mt-4 text-sm text-indigo-100">
          New here? Use code <strong className="rounded bg-white/20 px-1">WELCOME10</strong> for 10% off orders over ₹500.
        </p>
      </section>
      <section aria-labelledby="cats">
        <h2 id="cats" className="mb-3 text-lg font-semibold">
          Shop by category
        </h2>
        <QueryState isLoading={categories.isLoading} error={categories.error}>
          <ul className="flex flex-wrap gap-2">
            {categories.data
              ?.filter((c) => c.product_count > 0)
              .map((c) => (
                <li key={c.id}>
                  <Link
                    href={`/search?category=${c.slug}`}
                    className="inline-block rounded-full border border-slate-300 bg-white px-4 py-2 text-sm hover:border-indigo-400 hover:text-indigo-700"
                  >
                    {c.name} <span className="text-slate-400">({c.product_count})</span>
                  </Link>
                </li>
              ))}
          </ul>
        </QueryState>
      </section>
      {recs.data && recs.data.items.length > 0 && (
        <section aria-labelledby="recs">
          <h2 id="recs" className="mb-3 text-lg font-semibold">
            Recommended for you
          </h2>
          <ProductGrid items={recs.data.items} label="Recommended for you" />
        </section>
      )}
      <section aria-labelledby="top">
        <h2 id="top" className="mb-3 text-lg font-semibold">
          Top rated, in stock
        </h2>
        <QueryState isLoading={top.isLoading} error={top.error}>
          <ProductGrid items={top.data?.items ?? []} label="Top rated" />
        </QueryState>
      </section>
      <section aria-labelledby="new">
        <h2 id="new" className="mb-3 text-lg font-semibold">
          New arrivals
        </h2>
        <QueryState isLoading={fresh.isLoading} error={fresh.error}>
          <ProductGrid items={fresh.data?.items ?? []} label="New arrivals" />
        </QueryState>
      </section>
    </div>
  );
}
