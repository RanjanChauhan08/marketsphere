export const ROLES = ['customer', 'seller', 'warehouse_operator', 'support_agent', 'marketplace_admin'] as const;
export type Role = (typeof ROLES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}

export const ROLE_LABELS: Record<Role, string> = {
  customer: 'Customer',
  seller: 'Seller',
  warehouse_operator: 'Warehouse operator',
  support_agent: 'Support agent',
  marketplace_admin: 'Marketplace administrator',
};

/** Where each role lands after signing in. Customers shop in the storefront. */
export const AREA: Record<Role, string> = {
  customer: '/',
  seller: '/seller',
  warehouse_operator: '/warehouse',
  support_agent: '/support',
  marketplace_admin: '/admin',
};
export const homeFor = (role: Role) => AREA[role];

/**
 * Protected areas and who may open them. The API enforces the same rules (plus ownership) on every
 * request, so hiding a page is a convenience, never the control.
 */
const PROTECTED: { prefix: string; roles: Role[] }[] = [
  { prefix: '/cart', roles: ['customer'] },
  { prefix: '/checkout', roles: ['customer'] },
  { prefix: '/account', roles: ['customer'] },
  { prefix: '/seller', roles: ['seller'] },
  { prefix: '/warehouse', roles: ['warehouse_operator', 'marketplace_admin'] },
  { prefix: '/support', roles: ['support_agent', 'marketplace_admin'] },
  { prefix: '/admin', roles: ['marketplace_admin'] },
];
const matches = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
export const isProtectedPath = (pathname: string) => PROTECTED.some((a) => matches(pathname, a.prefix));

export function canAccess(role: Role, pathname: string): boolean {
  const area = PROTECTED.find((a) => matches(pathname, a.prefix));
  return !area || area.roles.includes(role);
}
