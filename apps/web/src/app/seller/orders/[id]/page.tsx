import { SellerOrderDetail } from '@/components/seller/SellerPages';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <SellerOrderDetail id={(await params).id} />;
}
