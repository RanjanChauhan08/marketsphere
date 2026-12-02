import Link from 'next/link';
import { RegisterForm } from '@/components/auth/RegisterForm';
import { SimulatedBadge } from '@/components/ui/Badge';

export default function RegisterPage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center p-6">
      <div className="mb-6 text-center">
        <Link href="/" className="text-2xl font-bold">
          Market<span className="text-indigo-600">Sphere</span>
        </Link>
        <div className="mt-3">
          <SimulatedBadge />
        </div>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="mb-4 text-lg font-semibold">Create your account</h1>
        <RegisterForm />
        <p className="mt-4 text-center text-sm">
          Already have one?{' '}
          <Link href="/login" className="text-indigo-700 underline">
            Sign in
          </Link>
        </p>
      </div>
    </main>
  );
}
