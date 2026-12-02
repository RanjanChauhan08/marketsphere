import { AccountNav } from '@/components/store/Account';
import { CaseThread } from '@/components/shared/Cases';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return (
    <div>
      <AccountNav />
      <CaseThread id={(await params).id} agent={false} />
    </div>
  );
}
