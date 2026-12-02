import Link from 'next/link';
import { inr } from '@/lib/format';
import type { ProductCard } from '@/lib/types';

const PALETTE = [
  'from-indigo-100 to-indigo-200',
  'from-amber-100 to-amber-200',
  'from-emerald-100 to-emerald-200',
  'from-rose-100 to-rose-200',
  'from-sky-100 to-sky-200',
];

/** Product photo from object storage, or a generated placeholder (seed products ship without photos). */
export function ProductImage({
  imageKey,
  title,
  className = '',
}: {
  imageKey: string | null | undefined;
  title: string;
  className?: string;
}) {
  if (imageKey) {
    // eslint-disable-next-line @next/next/no-img-element -- served by the API from object storage, already immutable/cacheable
    return <img src={`/api/bff/media/${imageKey}`} alt={title} className={`aspect-square w-full rounded-lg object-cover ${className}`} />;
  }
  const tone = PALETTE[[...title].reduce((n, c) => n + c.charCodeAt(0), 0) % PALETTE.length];
  const initials = title
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('');
  return (
    <div
      role="img"
      aria-label={title}
      className={`flex aspect-square w-full items-center justify-center rounded-lg bg-gradient-to-br ${tone} ${className}`}
    >
      <span className="text-3xl font-semibold text-slate-600" aria-hidden="true">
        {initials}
      </span>
    </div>
  );
}

export function Stars({ value, count }: { value: number | null; count?: number }) {
  if (!value) return <span className="text-xs text-slate-500">No reviews yet</span>;
  return (
    <span className="text-xs text-slate-600" aria-label={`Rated ${value.toFixed(1)} out of 5${count ? ` from ${count} reviews` : ''}`}>
      <span aria-hidden="true" className="text-amber-500">
        {'★'.repeat(Math.round(value))}
        {'☆'.repeat(5 - Math.round(value))}
      </span>{' '}
      {value.toFixed(1)}
      {count !== undefined && ` (${count})`}
    </span>
  );
}

export function Price({ cents, compareAt }: { cents: number; compareAt?: number | null }) {
  return (
    <span>
      <span className="font-semibold">{inr(cents)}</span>
      {compareAt && compareAt > cents ? (
        <>
          {' '}
          <s className="text-sm text-slate-500" aria-label={`was ${inr(compareAt)}`}>
            {inr(compareAt)}
          </s>
        </>
      ) : null}
    </span>
  );
}

export function ProductTile({ p }: { p: ProductCard }) {
  return (
    <li className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm transition hover:shadow-md">
      <Link href={`/products/${p.slug}`} className="block focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
        <ProductImage imageKey={p.image_key} title={p.title} />
        <h3 className="mt-2 line-clamp-2 text-sm font-medium">{p.title}</h3>
      </Link>
      {p.seller_name && <p className="text-xs text-slate-500">by {p.seller_name}</p>}
      <div className="mt-1">
        <Stars value={p.rating_avg} count={p.rating_count} />
      </div>
      <div className="mt-1 flex items-center justify-between gap-2">
        <Price cents={p.min_price} compareAt={p.compare_at} />
        {p.inStock === false && <span className="text-xs font-medium text-red-600">Out of stock</span>}
      </div>
      {p.reason && <p className="mt-1 text-xs text-indigo-700">{p.reason}</p>}
    </li>
  );
}

export function ProductGrid({ items, label }: { items: ProductCard[]; label: string }) {
  return (
    <ul aria-label={label} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      {items.map((p) => (
        <ProductTile key={p.id} p={p} />
      ))}
    </ul>
  );
}
