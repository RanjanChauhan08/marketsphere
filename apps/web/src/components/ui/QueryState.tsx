import type { ReactNode } from 'react';
import { ApiError } from '@/lib/bff';
import { FormAlert } from '@/components/forms/FormAlert';

/** Uniform loading and error states for data-driven sections. */
export function QueryState({ isLoading, error, children }: { isLoading: boolean; error: unknown; children: ReactNode }) {
  if (isLoading) {
    return (
      <div role="status" className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">
        Loading…
      </div>
    );
  }
  if (error) return <FormAlert message={error instanceof ApiError ? error.message : 'Something went wrong. Please try again.'} />;
  return <>{children}</>;
}
