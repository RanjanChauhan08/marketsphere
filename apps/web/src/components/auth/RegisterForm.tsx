'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { Field, inputClassName } from '@/components/forms/Field';
import { FormAlert } from '@/components/forms/FormAlert';
import { SubmitButton } from '@/components/forms/SubmitButton';
import { postJson } from '@/lib/api-client';
import { signUpSchema } from '@/lib/validation/schemas';

type Values = z.infer<typeof signUpSchema>;

export function RegisterForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<Values>({
    resolver: zodResolver(signUpSchema),
    defaultValues: { name: '', email: '', password: '', accountType: 'customer' },
  });
  async function submit(values: Values) {
    setError(null);
    const res = await postJson<{ redirectTo: string }>('/api/auth/register', values);
    if (!res.ok) {
      for (const [f, m] of Object.entries(res.error.fields ?? {}))
        if (m?.[0] && f in values) form.setError(f as keyof Values, { message: m[0] });
      setError(res.error.message);
      return;
    }
    router.replace(res.data.redirectTo);
  }
  return (
    <form onSubmit={form.handleSubmit(submit)} noValidate className="space-y-4" aria-label="Create account">
      <FormAlert message={error} />
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">I want to</legend>
        <label className="mr-4 text-sm">
          <input type="radio" value="customer" {...form.register('accountType')} /> Shop
        </label>
        <label className="text-sm">
          <input type="radio" value="seller" {...form.register('accountType')} /> Sell on MarketSphere
        </label>
      </fieldset>
      <Field id="reg-name" label="Name" error={form.formState.errors.name?.message} required>
        {(p) => <input {...p} {...form.register('name')} autoComplete="name" className={inputClassName} />}
      </Field>
      <Field id="reg-email" label="Email" error={form.formState.errors.email?.message} required>
        {(p) => <input {...p} {...form.register('email')} type="email" autoComplete="email" className={inputClassName} />}
      </Field>
      <Field
        id="reg-password"
        label="Password"
        hint="12+ characters with upper and lower case letters and a number."
        error={form.formState.errors.password?.message}
        required
      >
        {(p) => <input {...p} {...form.register('password')} type="password" autoComplete="new-password" className={inputClassName} />}
      </Field>
      <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Creating account…">
        Create account
      </SubmitButton>
    </form>
  );
}
