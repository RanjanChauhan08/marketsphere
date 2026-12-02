'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { PageHeader } from '@/components/layout/PageHeader';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { QueryState } from '@/components/ui/QueryState';
import { ApiError } from '@/lib/bff';
import { applyFieldErrors } from '@/lib/form-errors';
import { inr } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';
import { onboardingSchema } from '@/lib/validation/schemas';

interface SellerProfile {
  id: string;
  display_name: string;
  legal_name: string;
  slug: string;
  gstin: string;
  support_email: string;
  status: string;
  status_reason: string | null;
  commission_rate_bps: number;
}
interface Dashboard {
  to_fulfil: number;
  returns_to_decide: number;
  active_products: number;
  low_stock: number;
  sales_30d_cents: number;
  unpaid_settlements_cents: number;
}

type Values = z.infer<typeof onboardingSchema>;

export function OnboardingForm({ profile }: { profile: SellerProfile | null }) {
  const apply = useAction('POST');
  const [error, setError] = useState<string | null>(null);
  const form = useForm<Values>({
    resolver: zodResolver(onboardingSchema),
    defaultValues: profile
      ? {
          legalName: profile.legal_name,
          displayName: profile.display_name,
          slug: profile.slug,
          gstin: profile.gstin,
          supportEmail: profile.support_email,
          payoutAccountLast4: '',
        }
      : { legalName: '', displayName: '', slug: '', gstin: '', supportEmail: '', payoutAccountLast4: '' },
  });
  async function submit(v: Values) {
    setError(null);
    try {
      await apply.mutateAsync({ path: 'seller/application', body: v });
    } catch (err) {
      if (err instanceof ApiError) {
        applyFieldErrors(form.setError, err.fields);
        setError(err.message);
      } else setError('Could not submit the application.');
    }
  }
  const fields: [keyof Values, string, string?][] = [
    ['legalName', 'Registered business name'],
    ['displayName', 'Shop name (shown to customers)'],
    ['slug', 'Shop address', 'Used in links, e.g. my-shop'],
    ['gstin', 'GSTIN', 'Synthetic only, e.g. 29AAACS1234F1Z5'],
    ['supportEmail', 'Customer support email'],
    ['payoutAccountLast4', 'Payout account (last 4 digits)', 'The full number stays with the payout provider'],
  ];
  return (
    <form onSubmit={form.handleSubmit(submit)} noValidate className="space-y-3" aria-label="Seller onboarding">
      <FormAlert message={error} />
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map(([name, text, hint]) => (
          <Field key={name} id={`ob-${name}`} label={text} hint={hint} error={form.formState.errors[name]?.message} required>
            {(p) => <input {...p} {...form.register(name)} className={inputClassName} />}
          </Field>
        ))}
      </div>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Submitting…" fullWidth={false}>
        Submit for review
      </SubmitButton>
    </form>
  );
}

export function SellerHome() {
  const profile = useData<SellerProfile | null>('seller/profile');
  const approved = profile.data?.status === 'approved';
  const dash = useData<Dashboard>(approved ? 'seller/dashboard' : null);
  return (
    <div>
      <PageHeader title={profile.data?.display_name ?? 'Become a seller'} description="Your shop at a glance." />
      <QueryState isLoading={profile.isLoading} error={profile.error}>
        {!approved ? (
          <Card title="Seller onboarding">
            {profile.data && (
              <p className="mb-3 text-sm">
                Application status: <StatusBadge status={profile.data.status} />{' '}
                {profile.data.status_reason && <span className="text-slate-600">— {profile.data.status_reason}</span>}
              </p>
            )}
            {profile.data?.status === 'pending' ? (
              <p className="text-sm text-slate-600">
                Thanks! An administrator is reviewing your application. You can publish products once it is approved.
              </p>
            ) : profile.data?.status === 'suspended' ? (
              <p className="text-sm text-slate-600">Your shop is suspended; your products are hidden. Contact marketplace support.</p>
            ) : (
              <OnboardingForm profile={profile.data ?? null} />
            )}
          </Card>
        ) : (
          <QueryState isLoading={dash.isLoading} error={dash.error}>
            {dash.data && (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {[
                  ['Orders to fulfil', dash.data.to_fulfil, '/seller/orders'],
                  ['Returns to decide', dash.data.returns_to_decide, '/seller/returns'],
                  ['Low-stock variants', dash.data.low_stock, '/seller/inventory'],
                  ['Active products', dash.data.active_products, '/seller/products'],
                  ['Sales, last 30 days', inr(dash.data.sales_30d_cents), '/seller/orders'],
                  ['Settlements not yet paid', inr(dash.data.unpaid_settlements_cents), '/seller/settlements'],
                ].map(([title, value, href]) => (
                  <Link
                    key={String(title)}
                    href={String(href)}
                    className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm hover:border-indigo-300"
                  >
                    <p className="text-sm text-slate-600">{title}</p>
                    <p className="mt-1 text-2xl font-semibold">{value}</p>
                  </Link>
                ))}
              </div>
            )}
            <p className="mt-4 text-sm text-slate-600">
              Commission rate: {((profile.data?.commission_rate_bps ?? 0) / 100).toFixed(2)}% (category overrides may apply).
            </p>
          </QueryState>
        )}
      </QueryState>
    </div>
  );
}
