'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { inputClassName } from '@/components/forms/Field';
import { useData } from '@/lib/queries';
import type { Cart } from '@/lib/types';

export function SearchBox() {
  const router = useRouter();
  const params = useSearchParams();
  const [q, setQ] = useState(params.get('q') ?? '');
  function submit(e: FormEvent) {
    e.preventDefault();
    router.push(`/search?q=${encodeURIComponent(q.trim())}`);
  }
  return (
    <form role="search" onSubmit={submit} className="flex gap-2">
      <label htmlFor="site-search" className="sr-only">
        Search products
      </label>
      <input
        id="site-search"
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search headphones, jeans, skillets…"
        className={inputClassName}
      />
      <button type="submit" className="rounded-md bg-slate-800 px-3 py-2 text-sm font-medium text-white hover:bg-slate-900">
        Search
      </button>
    </form>
  );
}

export function CartLink() {
  const cart = useData<Cart>('cart');
  const count = cart.data?.items.reduce((n, i) => n + i.quantity, 0) ?? 0;
  return (
    <Link
      href="/cart"
      className="relative rounded-md border border-slate-300 px-3 py-1.5 hover:bg-slate-100"
      aria-label={`Cart, ${count} item${count === 1 ? '' : 's'}`}
    >
      Cart
      {count > 0 && <span className="ml-1 rounded-full bg-indigo-600 px-1.5 text-xs font-semibold text-white">{count}</span>}
    </Link>
  );
}
