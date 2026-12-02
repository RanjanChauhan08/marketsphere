import Link from 'next/link';
import type { ReactNode } from 'react';
import { LogoutButton } from '@/components/auth/LogoutButton';
import { ReauthProvider } from '@/components/providers/ReauthProvider';
import { SessionProvider } from '@/components/providers/SessionContext';
import { SimulatedBadge } from '@/components/ui/Badge';
import { getSession } from '@/lib/auth/server-session';
import { homeFor, ROLE_LABELS } from '@/lib/auth/roles';
import { CartLink, SearchBox } from './HeaderControls';

/** Storefront chrome (server component). Anyone can browse; signing in is needed to buy. */
export async function StoreShell({ children }: { children: ReactNode }) {
  const session = await getSession();
  return (
    <SessionProvider value={session ? { userId: session.userId, name: session.name, role: session.role } : null}>
      <ReauthProvider>
        <div className="min-h-screen">
          <a
            href="#main"
            className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2"
          >
            Skip to main content
          </a>
          <header className="border-b border-slate-200 bg-white">
            <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3 px-4 py-3">
              <Link href="/" className="text-xl font-bold tracking-tight">
                Market<span className="text-indigo-600">Sphere</span>
              </Link>
              <SimulatedBadge />
              <div className="order-last w-full sm:order-none sm:w-auto sm:flex-1">
                <SearchBox />
              </div>
              <nav aria-label="Account" className="flex items-center gap-3 text-sm">
                {!session && (
                  <>
                    <Link href="/login" className="hover:underline">
                      Sign in
                    </Link>
                    <Link href="/register" className="rounded-md bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700">
                      Create account
                    </Link>
                  </>
                )}
                {session?.role === 'customer' && (
                  <>
                    <Link href="/account" className="hover:underline">
                      My orders
                    </Link>
                    <CartLink />
                  </>
                )}
                {session && session.role !== 'customer' && (
                  <Link href={homeFor(session.role)} className="rounded-md bg-indigo-50 px-3 py-1.5 font-medium text-indigo-700">
                    {ROLE_LABELS[session.role]} portal
                  </Link>
                )}
                {session && <LogoutButton />}
              </nav>
            </div>
          </header>
          <main id="main" tabIndex={-1} className="mx-auto max-w-6xl px-4 py-6">
            {children}
          </main>
          <footer className="border-t border-slate-200 bg-white py-6 text-center text-xs text-slate-500">
            MarketSphere is an educational project. All sellers, products and orders are synthetic; payments (SandPay) and shipping
            (SandShip) are sandboxes.
          </footer>
        </div>
      </ReauthProvider>
    </SessionProvider>
  );
}
