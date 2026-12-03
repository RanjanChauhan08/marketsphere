/**
 * Role-based access (least privilege). This answers "may this ROLE ever do X?". Whether the user may do
 * it to THIS seller's product or THIS customer's order is decided separately by lib/ownership.ts.
 */
export const ROLES = ['customer', 'seller', 'warehouse_operator', 'support_agent', 'marketplace_admin'] as const;
export type Role = (typeof ROLES)[number];
export const OPERATOR_ROLES: Role[] = ['warehouse_operator', 'support_agent', 'marketplace_admin'];

const PERMISSIONS = {
  // Shopping
  'cart:use': ['customer'],
  'orders:place': ['customer'],
  'orders:read_own': ['customer'],
  'returns:request': ['customer'],
  'reviews:write': ['customer'],
  'support:open': ['customer'],
  // Selling (always limited to the seller's own catalog, stock and orders)
  'seller:apply': ['seller'],
  'catalog:manage_own': ['seller'],
  'inventory:read_own': ['seller'],
  'seller_orders:manage_own': ['seller'],
  'returns:decide_own': ['seller'],
  'discounts:manage_own': ['seller'],
  'settlements:read_own': ['seller'],
  'feeds:import': ['seller'],
  'reviews:reply_own': ['seller'],
  // Warehouse (operators: only the warehouses they are assigned to; admins: every warehouse, e.g. cover)
  'inventory:adjust': ['warehouse_operator', 'marketplace_admin'],
  'fulfilment:pick_pack': ['warehouse_operator', 'marketplace_admin'],
  'returns:receive': ['warehouse_operator', 'marketplace_admin'],
  // Support
  'orders:read_any': ['support_agent', 'marketplace_admin'],
  'support:handle': ['support_agent', 'marketplace_admin'],
  'refunds:issue': ['support_agent', 'marketplace_admin'],
  'reviews:moderate': ['support_agent', 'marketplace_admin'],
  // Administration
  'sellers:manage': ['marketplace_admin'],
  'discounts:manage_platform': ['marketplace_admin'],
  'disputes:resolve': ['marketplace_admin'],
  'settlements:manage': ['marketplace_admin'],
  'categories:manage': ['marketplace_admin'],
  'users:manage': ['marketplace_admin'],
  'audit:read': ['marketplace_admin'],
  'reports:read': ['marketplace_admin'],
  'jobs:manage': ['marketplace_admin'],
  'webhooks:read': ['marketplace_admin', 'support_agent'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

export const isOperator = (role: Role) => OPERATOR_ROLES.includes(role);
export const permissionMatrix = () => PERMISSIONS;
