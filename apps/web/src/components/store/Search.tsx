'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { inputClassName } from '@/components/forms/Field';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btnSecondary } from '@/components/ui/Table';
import { useData } from '@/lib/queries';
import type { Category, SearchResult } from '@/lib/types';
import { ProductGrid } from './ProductBits';

const SORTS = [
  ['relevance', 'Best match'],
  ['price_asc', 'Price: low to high'],
  ['price_desc', 'Price: high to low'],
  ['newest', 'Newest'],
  ['rating', 'Top rated'],
] as const;

export function Search() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const categories = useData<Category[]>('catalog/categories');
  const [minPrice, setMin] = useState(params.get('minPrice') ? String(Number(params.get('minPrice')) / 100) : '');
  const [maxPrice, setMax] = useState(params.get('maxPrice') ? String(Number(params.get('maxPrice')) / 100) : '');
  const [priceError, setPriceError] = useState<string | null>(null);

  const query = new URLSearchParams(params.toString());
  const result = useData<SearchResult>(`catalog/products?${query.toString()}`);
  const page = Number(params.get('page') ?? '1');

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!('page' in changes)) next.delete('page');
    router.push(`${pathname}?${next.toString()}`);
  }

  function applyPrice(e: FormEvent) {
    e.preventDefault();
    const lo = minPrice ? Number(minPrice) : null;
    const hi = maxPrice ? Number(maxPrice) : null;
    if ((lo !== null && (Number.isNaN(lo) || lo < 0)) || (hi !== null && (Number.isNaN(hi) || hi < 0)))
      return setPriceError('Enter amounts in rupees.');
    if (lo !== null && hi !== null && lo > hi) return setPriceError('Minimum must not exceed maximum.');
    setPriceError(null);
    update({ minPrice: lo !== null ? String(Math.round(lo * 100)) : null, maxPrice: hi !== null ? String(Math.round(hi * 100)) : null });
  }

  const q = params.get('q');
  return (
    <div className="gap-6 md:flex">
      <aside aria-label="Filters" className="mb-4 space-y-5 md:mb-0 md:w-56 md:shrink-0">
        <div>
          <h2 className="mb-2 text-sm font-semibold">Category</h2>
          <ul className="space-y-1 text-sm">
            <li>
              <button
                type="button"
                onClick={() => update({ category: null })}
                className={!params.get('category') ? 'font-semibold text-indigo-700' : 'hover:underline'}
              >
                All
              </button>
            </li>
            {categories.data?.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => update({ category: c.slug })}
                  aria-pressed={params.get('category') === c.slug}
                  className={params.get('category') === c.slug ? 'font-semibold text-indigo-700' : 'hover:underline'}
                >
                  {c.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <form onSubmit={applyPrice} className="space-y-2" aria-label="Price range">
          <h2 className="text-sm font-semibold">Price (₹)</h2>
          <div className="flex gap-2">
            <label className="sr-only" htmlFor="min-price">
              Minimum price
            </label>
            <input
              id="min-price"
              inputMode="decimal"
              placeholder="Min"
              value={minPrice}
              onChange={(e) => setMin(e.target.value)}
              className={inputClassName}
              aria-invalid={Boolean(priceError)}
            />
            <label className="sr-only" htmlFor="max-price">
              Maximum price
            </label>
            <input
              id="max-price"
              inputMode="decimal"
              placeholder="Max"
              value={maxPrice}
              onChange={(e) => setMax(e.target.value)}
              className={inputClassName}
              aria-invalid={Boolean(priceError)}
            />
          </div>
          {priceError && (
            <p role="alert" className="text-sm text-red-600">
              {priceError}
            </p>
          )}
          <button type="submit" className={btnSecondary}>
            Apply
          </button>
        </form>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={params.get('inStock') === 'true'}
            onChange={(e) => update({ inStock: e.target.checked ? 'true' : null })}
          />
          In stock only
        </label>
      </aside>
      <section className="min-w-0 flex-1" aria-labelledby="results-title">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h1 id="results-title" className="text-xl font-semibold">
            {q ? `Results for “${q}”` : 'All products'}
          </h1>
          <label className="flex items-center gap-2 text-sm">
            Sort
            <select
              value={params.get('sort') ?? 'relevance'}
              onChange={(e) => update({ sort: e.target.value })}
              className="rounded-md border border-slate-300 px-2 py-1"
            >
              {SORTS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        <QueryState isLoading={result.isLoading} error={result.error}>
          {result.data?.items.length ? (
            <>
              <ProductGrid items={result.data.items} label="Search results" />
              <nav aria-label="Pages" className="mt-6 flex items-center justify-center gap-3">
                <button type="button" disabled={page <= 1} onClick={() => update({ page: String(page - 1) })} className={btnSecondary}>
                  Previous
                </button>
                <span className="text-sm">Page {page}</span>
                <button
                  type="button"
                  disabled={!result.data.hasMore}
                  onClick={() => update({ page: String(page + 1) })}
                  className={btnSecondary}
                >
                  Next
                </button>
              </nav>
            </>
          ) : (
            <EmptyState title="No products found" description="Try a different word, another category or a wider price range." />
          )}
        </QueryState>
      </section>
    </div>
  );
}
