import { ProductPage } from '@/components/store/ProductPage';

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  return <ProductPage slug={(await params).slug} />;
}
