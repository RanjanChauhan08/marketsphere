'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type ChangeEvent } from 'react';
import { useFieldArray, useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { PageHeader } from '@/components/layout/PageHeader';
import { ProductImage } from '@/components/store/ProductBits';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { QueryState } from '@/components/ui/QueryState';
import { btn, btnSecondary, LoadMore, Table } from '@/components/ui/Table';
import { ApiError, bff } from '@/lib/bff';
import { attrs, inr } from '@/lib/format';
import { useAction, useData, usePaged } from '@/lib/queries';
import type { Category } from '@/lib/types';
import { parseAttributes, productFormSchema, toCents } from '@/lib/validation/schemas';
import { useQueryClient } from '@tanstack/react-query';

interface Row {
  id: string;
  title: string;
  status: string;
  sku_count: number;
  available: number;
  min_price: number | null;
  category_name: string;
}
interface SellerSku {
  id: string;
  sku_code: string;
  attributes: Record<string, string>;
  price_cents: number;
  compare_at_cents: number | null;
  active: boolean;
  version: number;
  stock: { warehouseCode: string; onHand: number; reserved: number }[];
}
interface SellerProduct {
  id: string;
  title: string;
  brand: string | null;
  description: string;
  category_id: string;
  status: string;
  version: number;
  slug: string;
  skus: SellerSku[];
  images: { id: string; key: string; alt_text: string; position: number }[];
}

export function ProductList() {
  const [status, setStatus] = useState('');
  const products = usePaged<Row>(`seller/products${status ? `?status=${status}` : ''}`);
  const rows = products.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <div>
      <PageHeader
        title="Products"
        description="Your catalog. Only active products of approved sellers are visible in the store."
        actions={
          <Link href="/seller/products/new" className={btn}>
            New product
          </Link>
        }
      />
      <label className="mb-3 inline-flex items-center gap-2 text-sm">
        Status
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="rounded-md border border-slate-300 px-2 py-1">
          <option value="">All</option>
          <option value="active">Active</option>
          <option value="draft">Draft</option>
          <option value="archived">Archived</option>
        </select>
      </label>
      <QueryState isLoading={products.isLoading} error={products.error}>
        {rows.length ? (
          <>
            <Table caption="Your products" head={['Product', 'Category', 'Variants', 'From', 'Available', 'Status']}>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="px-3 py-2">
                    <Link href={`/seller/products/${p.id}`} className="font-medium text-indigo-700 hover:underline">
                      {p.title}
                    </Link>
                  </td>
                  <td className="px-3 py-2">{p.category_name}</td>
                  <td className="px-3 py-2">{p.sku_count}</td>
                  <td className="px-3 py-2">{inr(p.min_price)}</td>
                  <td className="px-3 py-2">{p.available}</td>
                  <td className="px-3 py-2">
                    <StatusBadge status={p.status} />
                  </td>
                </tr>
              ))}
            </Table>
            <LoadMore
              hasNext={Boolean(products.hasNextPage)}
              fetching={products.isFetchingNextPage}
              onClick={() => products.fetchNextPage()}
            />
          </>
        ) : (
          <EmptyState title="No products" description="Create your first product, or import a catalog feed." />
        )}
      </QueryState>
    </div>
  );
}

type FormValues = z.input<typeof productFormSchema>;

export function NewProduct() {
  const router = useRouter();
  const categories = useData<Category[]>('catalog/categories');
  const create = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<FormValues>({
    resolver: zodResolver(productFormSchema),
    defaultValues: {
      title: '',
      brand: '',
      categoryId: '',
      description: '',
      skus: [{ skuCode: '', price: '' as unknown as number, attributes: '' }],
    },
  });
  const skus = useFieldArray({ control: form.control, name: 'skus' });

  async function submit(values: FormValues) {
    setError(null);
    const v = productFormSchema.parse(values);
    try {
      const res = (await create.mutateAsync({
        path: 'seller/products',
        body: {
          title: v.title,
          brand: v.brand || undefined,
          categoryId: v.categoryId,
          description: v.description ?? '',
          skus: v.skus.map((s) => ({ skuCode: s.skuCode, priceCents: toCents(s.price), attributes: parseAttributes(s.attributes) })),
        },
      })) as { data: { id: string } };
      router.push(`/seller/products/${res.data.id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create the product.');
    }
  }

  return (
    <div>
      <PageHeader title="New product" description="Products start as drafts. Add stock through a warehouse, then publish." />
      <form onSubmit={form.handleSubmit(submit)} noValidate className="space-y-4" aria-label="New product">
        <FormAlert message={error} />
        <Card title="Details">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="p-title" label="Title" error={form.formState.errors.title?.message} required>
              {(p) => <input {...p} {...form.register('title')} className={inputClassName} />}
            </Field>
            <Field id="p-brand" label="Brand" error={form.formState.errors.brand?.message}>
              {(p) => <input {...p} {...form.register('brand')} className={inputClassName} />}
            </Field>
            <Field id="p-cat" label="Category" error={form.formState.errors.categoryId?.message} required>
              {(p) => (
                <select {...p} {...form.register('categoryId')} className={inputClassName}>
                  <option value="">Choose…</option>
                  {categories.data?.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
          <div className="mt-3">
            <Field id="p-desc" label="Description" error={form.formState.errors.description?.message}>
              {(p) => <textarea {...p} {...form.register('description')} rows={4} className={inputClassName} />}
            </Field>
          </div>
        </Card>
        <Card title="Variants">
          {form.formState.errors.skus?.message && <p className="text-sm text-red-600">{form.formState.errors.skus.message}</p>}
          <div className="space-y-3">
            {skus.fields.map((f, i) => (
              <fieldset key={f.id} className="grid gap-2 rounded-md border border-slate-200 p-3 sm:grid-cols-4">
                <legend className="px-1 text-xs text-slate-500">Variant {i + 1}</legend>
                <Field id={`s-code-${i}`} label="SKU code" error={form.formState.errors.skus?.[i]?.skuCode?.message} required>
                  {(p) => <input {...p} {...form.register(`skus.${i}.skuCode`)} className={inputClassName} />}
                </Field>
                <Field id={`s-price-${i}`} label="Price (₹)" error={form.formState.errors.skus?.[i]?.price?.message} required>
                  {(p) => <input {...p} {...form.register(`skus.${i}.price`)} inputMode="decimal" className={inputClassName} />}
                </Field>
                <Field id={`s-attr-${i}`} label="Attributes" hint="e.g. color: Black, size: M">
                  {(p) => <input {...p} {...form.register(`skus.${i}.attributes`)} className={inputClassName} />}
                </Field>
                <div className="flex items-end">
                  {skus.fields.length > 1 && (
                    <button type="button" className={btnSecondary} onClick={() => skus.remove(i)}>
                      Remove
                    </button>
                  )}
                </div>
              </fieldset>
            ))}
          </div>
          <button
            type="button"
            className={`${btnSecondary} mt-3`}
            onClick={() => skus.append({ skuCode: '', price: '' as unknown as number, attributes: '' })}
          >
            Add variant
          </button>
        </Card>
        <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Saving…" fullWidth={false}>
          Create draft
        </SubmitButton>
      </form>
    </div>
  );
}

function SkuRow({ sku }: { sku: SellerSku }) {
  const patch = useAction('PATCH');
  const [price, setPrice] = useState(String(sku.price_cents / 100));
  const [error, setError] = useState<string | null>(null);
  async function save(body: Record<string, unknown>) {
    setError(null);
    try {
      await patch.mutateAsync({ path: `seller/skus/${sku.id}`, body, ifMatch: sku.version });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }
  const valid = Number(price) > 0;
  return (
    <tr>
      <td className="px-3 py-2">
        <code>{sku.sku_code}</code>
        <span className="block text-xs text-slate-500">{attrs(sku.attributes)}</span>
      </td>
      <td className="px-3 py-2">
        <label className="sr-only" htmlFor={`price-${sku.id}`}>
          Price for {sku.sku_code}
        </label>
        <div className="flex gap-1">
          <input
            id={`price-${sku.id}`}
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            inputMode="decimal"
            aria-invalid={!valid}
            className={`${inputClassName} w-28`}
          />
          <button
            type="button"
            className={btnSecondary}
            disabled={!valid || toCents(Number(price)) === sku.price_cents}
            onClick={() => save({ priceCents: toCents(Number(price)) })}
          >
            Save
          </button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-red-600">
            {error}
          </p>
        )}
      </td>
      <td className="px-3 py-2 text-xs">
        {sku.stock.length
          ? sku.stock.map((s) => `${s.warehouseCode}: ${s.onHand - s.reserved} free (${s.reserved} held)`).join(' · ')
          : 'No stock yet'}
      </td>
      <td className="px-3 py-2">
        <button type="button" className={btnSecondary} onClick={() => save({ active: !sku.active })}>
          {sku.active ? 'Deactivate' : 'Activate'}
        </button>
      </td>
    </tr>
  );
}

export function EditProduct({ id }: { id: string }) {
  const qc = useQueryClient();
  const product = useData<SellerProduct>(`seller/products/${id}`);
  const categories = useData<Category[]>('catalog/categories');
  const patch = useAction('PATCH');
  const add = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newSku, setNewSku] = useState({ code: '', price: '' });
  const p = product.data;

  async function update(body: Record<string, unknown>) {
    setError(null);
    setNotice(null);
    try {
      await patch.mutateAsync({ path: `seller/products/${id}`, body, ifMatch: p!.version });
      setNotice('Saved.');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save.');
    }
  }

  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) return setError('Choose a PNG, JPEG or WebP image.');
    if (file.size > 5 * 1024 * 1024) return setError('Images can be at most 5 MB.');
    try {
      const up = await bff<{ data: { id: string } }>('seller/uploads', {
        method: 'POST',
        file: { body: file, contentType: file.type, name: file.name },
      });
      await bff(`seller/products/${id}/images`, {
        method: 'POST',
        body: { uploadId: up.data.id, altText: p!.title, position: p!.images.length },
      });
      await qc.invalidateQueries();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Upload failed.');
    }
  }

  async function addSku() {
    setError(null);
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,39}$/.test(newSku.code) || !(Number(newSku.price) > 0))
      return setError('Enter a SKU code and a price.');
    try {
      await add.mutateAsync({
        path: `seller/products/${id}/skus`,
        body: { skuCode: newSku.code.toUpperCase(), priceCents: toCents(Number(newSku.price)) },
      });
      setNewSku({ code: '', price: '' });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not add the variant.');
    }
  }

  return (
    <QueryState isLoading={product.isLoading} error={product.error}>
      {p && (
        <div className="space-y-6">
          <PageHeader
            title={p.title}
            description={`Version ${p.version}`}
            actions={
              <div className="flex gap-2">
                <StatusBadge status={p.status} />
                {p.status !== 'active' && (
                  <button type="button" className={btn} onClick={() => update({ status: 'active' })}>
                    Publish
                  </button>
                )}
                {p.status === 'active' && (
                  <Link href={`/products/${p.slug}`} className={btnSecondary}>
                    View in store
                  </Link>
                )}
                {p.status !== 'archived' && (
                  <button type="button" className={btnSecondary} onClick={() => update({ status: 'archived' })}>
                    Archive
                  </button>
                )}
              </div>
            }
          />
          <FormAlert message={error} />
          {notice && (
            <p role="status" className="text-sm text-green-700">
              {notice}
            </p>
          )}
          <Card title="Details">
            <form
              className="grid gap-3 sm:grid-cols-2"
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void update({
                  title: String(f.get('title')),
                  brand: String(f.get('brand')) || null,
                  categoryId: String(f.get('categoryId')),
                  description: String(f.get('description')),
                });
              }}
            >
              <Field id="e-title" label="Title" required>
                {(pp) => <input {...pp} name="title" defaultValue={p.title} minLength={3} className={inputClassName} />}
              </Field>
              <Field id="e-brand" label="Brand">
                {(pp) => <input {...pp} name="brand" defaultValue={p.brand ?? ''} className={inputClassName} />}
              </Field>
              <Field id="e-cat" label="Category">
                {(pp) => (
                  <select {...pp} name="categoryId" defaultValue={p.category_id} className={inputClassName}>
                    {categories.data?.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <div className="sm:col-span-2">
                <Field id="e-desc" label="Description">
                  {(pp) => <textarea {...pp} name="description" defaultValue={p.description} rows={4} className={inputClassName} />}
                </Field>
              </div>
              <div>
                <button type="submit" className={btn} disabled={patch.isPending}>
                  Save details
                </button>
              </div>
            </form>
          </Card>
          <Card title="Variants and prices">
            <Table caption="Variants" head={['SKU', 'Price (₹)', 'Stock', '']}>
              {p.skus.map((s) => (
                <SkuRow key={`${s.id}-${s.version}`} sku={s} />
              ))}
            </Table>
            <div className="mt-3 flex flex-wrap items-end gap-2">
              <label className="text-sm">
                New SKU code
                <input value={newSku.code} onChange={(e) => setNewSku({ ...newSku, code: e.target.value })} className={inputClassName} />
              </label>
              <label className="text-sm">
                Price (₹)
                <input
                  value={newSku.price}
                  onChange={(e) => setNewSku({ ...newSku, price: e.target.value })}
                  inputMode="decimal"
                  className={inputClassName}
                />
              </label>
              <button type="button" className={btnSecondary} onClick={addSku}>
                Add variant
              </button>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              Stock is received by the warehouse team. Price changes apply to new orders only and are recorded in the audit trail.
            </p>
          </Card>
          <Card title="Images">
            <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
              {p.images.map((img) => (
                <ProductImage key={img.id} imageKey={img.key} title={img.alt_text} />
              ))}
            </div>
            <label className="mt-3 block text-sm">
              Upload an image (PNG, JPEG or WebP, up to 5 MB)
              <input type="file" accept="image/png,image/jpeg,image/webp" onChange={upload} className="mt-1 block text-sm" />
            </label>
          </Card>
        </div>
      )}
    </QueryState>
  );
}
