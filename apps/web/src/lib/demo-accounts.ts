/** Synthetic demo accounts (shown on the login page only when SHOW_DEMO_ACCOUNTS=true). */
export const DEMO_ACCOUNTS = [
  { email: 'asha@marketsphere.test', role: 'Customer' },
  { email: 'seller.techhaven@marketsphere.test', role: 'Seller (TechHaven)' },
  { email: 'seller.urbanthreads@marketsphere.test', role: 'Seller (Urban Threads)' },
  { email: 'warehouse.blr@marketsphere.test', role: 'Warehouse operator (BLR1, MUM1)' },
  { email: 'support@marketsphere.test', role: 'Support agent' },
  { email: 'admin@marketsphere.test', role: 'Marketplace administrator' },
] as const;
export const DEMO_PASSWORD = 'Password123!';
