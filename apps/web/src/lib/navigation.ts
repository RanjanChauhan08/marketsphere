import type { Role } from './auth/roles';

export interface NavItem {
  href: string;
  label: string;
}

const NAV: Record<Exclude<Role, 'customer'>, NavItem[]> = {
  seller: [
    { href: '/seller', label: 'Dashboard' },
    { href: '/seller/products', label: 'Products' },
    { href: '/seller/inventory', label: 'Inventory' },
    { href: '/seller/orders', label: 'Orders' },
    { href: '/seller/returns', label: 'Returns' },
    { href: '/seller/discounts', label: 'Discounts' },
    { href: '/seller/feeds', label: 'Bulk feeds' },
    { href: '/seller/settlements', label: 'Settlements' },
    { href: '/seller/reviews', label: 'Reviews' },
  ],
  warehouse_operator: [
    { href: '/warehouse', label: 'Pick & pack' },
    { href: '/warehouse/stock', label: 'Stock' },
    { href: '/warehouse/shipments', label: 'Shipments' },
    { href: '/warehouse/returns', label: 'Returns in' },
  ],
  support_agent: [
    { href: '/support', label: 'Cases' },
    { href: '/support/orders', label: 'Order lookup' },
    { href: '/support/reviews', label: 'Review moderation' },
  ],
  marketplace_admin: [
    { href: '/admin', label: 'Reports' },
    { href: '/admin/sellers', label: 'Sellers' },
    { href: '/admin/discounts', label: 'Discounts' },
    { href: '/admin/disputes', label: 'Disputes' },
    { href: '/admin/settlements', label: 'Settlements' },
    { href: '/admin/users', label: 'Operators' },
    { href: '/admin/audit', label: 'Audit trail' },
    { href: '/admin/operations', label: 'Operations' },
    { href: '/support', label: 'Support desk' },
    { href: '/warehouse', label: 'Warehouses' },
  ],
};

export function navFor(role: Role): NavItem[] {
  return role === 'customer' ? [] : NAV[role];
}
