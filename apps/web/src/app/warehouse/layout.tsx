import type { ReactNode } from 'react';
import { AppShell } from '@/components/layout/AppShell';
import { requireRole } from '@/lib/auth/server-session';

export const dynamic = 'force-dynamic';

export default async function Layout({ children }: { children: ReactNode }) {
  const session = await requireRole('warehouse_operator', 'marketplace_admin');
  return <AppShell session={session}>{children}</AppShell>;
}
