import { SupportOrder } from '@/components/support/Support';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <SupportOrder id={(await params).id} />;
}
