import { Suspense } from 'react';
import { Search } from '@/components/store/Search';

export default function Page() {
  return (
    <Suspense>
      <Search />
    </Suspense>
  );
}
