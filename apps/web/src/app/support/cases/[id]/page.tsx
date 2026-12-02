import { AgentCase } from '@/components/support/Support';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <AgentCase id={(await params).id} />;
}
