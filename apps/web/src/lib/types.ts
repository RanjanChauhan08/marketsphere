/** Shapes returned by the API (only the fields the UI uses). Money is integer paise. */
export interface ProductCard {
  id: string;
  slug: string;
  title: string;
  brand?: string | null;
  rating_avg: number | null;
  rating_count: number;
  category?: string;
  category_name?: string;
  seller_name?: string;
  min_price: number;
  max_price?: number;
  compare_at?: number | null;
  available?: number;
  inStock?: boolean;
  image_key: string | null;
  reason?: string;
}
export interface SearchResult {
  items: ProductCard[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}
export interface Sku {
  id: string;
  sku_code: string;
  attributes: Record<string, string>;
  price_cents: number;
  compare_at_cents: number | null;
  available: number;
}
export interface ProductDetail {
  id: string;
  slug: string;
  title: string;
  brand: string | null;
  description: string;
  rating_avg: number | null;
  rating_count: number;
  category: string;
  category_name: string;
  seller_name: string;
  seller_slug: string;
  skus: Sku[];
  images: { id: string; key: string; alt_text: string }[];
}
export interface Category {
  id: string;
  slug: string;
  name: string;
  product_count: number;
}
export interface Quote {
  subtotalCents: number;
  discountCents: number;
  shippingCents: number;
  totalCents: number;
  discount: { code: string; applied: boolean; reason: string | null; amountCents: number } | null;
}
export interface Cart {
  id: string | null;
  items: {
    skuId: string;
    skuCode: string;
    attributes: Record<string, string>;
    productTitle: string;
    productSlug: string;
    sellerName: string;
    unitPriceCents: number;
    quantity: number;
    available: number;
    purchasable: boolean;
  }[];
  quote: Quote | null;
  discountError: { code: string; message: string } | null;
  warnings: string[];
}
export interface OrderItem {
  id: string;
  seller_order_id: string;
  product_title: string;
  product_slug: string;
  sku_code: string;
  seller_name: string;
  quantity: number;
  unit_price_cents: number;
  discount_cents: number;
  line_total_cents: number;
  shipped_qty: number;
  returned_qty: number;
  reviewed: boolean;
  delivered: boolean;
}
export interface Order {
  id: string;
  number: string;
  status: string;
  customer_id: string;
  subtotal_cents: number;
  discount_cents: number;
  shipping_cents: number;
  total_cents: number;
  created_at: string;
  payment_expires_at: string;
  cancel_reason: string | null;
  shipping_address: Record<string, string>;
  items: OrderItem[];
  sellerOrders: { id: string; seller_name: string; status: string }[];
  payment: { status: string; amount_cents: number; refunded_cents: number; failure_code: string | null } | null;
  shipments: {
    id: string;
    status: string;
    tracking_number: string | null;
    created_at: string;
    events: { status: string; description: string; occurredAt: string }[];
    items: { orderItemId: string; quantity: number }[];
  }[];
  refunds: { id: string; amount_cents: number; status: string; reason: string; created_at: string }[];
  returns: { id: string; number: string; order_item_id: string; quantity: number; status: string; refund_cents: number | null }[];
}
