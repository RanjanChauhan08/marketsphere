import type { ReactNode } from 'react';
import { StoreShell } from '@/components/store/StoreShell';

export const dynamic = 'force-dynamic';

export default function StoreLayout({ children }: { children: ReactNode }) {
  return <StoreShell>{children}</StoreShell>;
}
