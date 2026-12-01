import { AccountNav } from '@/components/store/Account';
import { MySupport } from '@/components/shared/Cases';

export default function Page() {
  return (
    <div>
      <h1 className="mb-2 text-2xl font-semibold">Help &amp; support</h1>
      <AccountNav />
      <MySupport />
    </div>
  );
}
