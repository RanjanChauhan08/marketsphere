import { NextResponse, type NextRequest } from 'next/server';
import { finishSignIn } from '@/lib/auth/finish';
import { apiError, readJson } from '@/lib/http';
import { callApi, unavailable, type TokenPair } from '@/lib/upstream';
import { signUpSchema } from '@/lib/validation/schemas';

/** Sign-up for customers and sellers; on success the user is signed in with httpOnly cookies. */
export async function POST(req: NextRequest) {
  const parsedBody = await readJson(req);
  if (!parsedBody.ok) return apiError(400, 'INVALID_JSON', 'Request body must be valid JSON.');
  const parsed = signUpSchema.safeParse(parsedBody.body);
  if (!parsed.success) return apiError(400, 'VALIDATION_ERROR', 'Please check the highlighted fields.', parsed.error.flatten().fieldErrors);
  let upstream: Response;
  try {
    upstream = await callApi('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': req.headers.get('x-forwarded-for') ?? '' },
      body: JSON.stringify(parsed.data),
    });
  } catch {
    return unavailable();
  }
  const body = await upstream.json().catch(() => null);
  if (!upstream.ok)
    return NextResponse.json(body ?? { error: { code: 'UNKNOWN_ERROR', message: 'Something went wrong. Please try again.' } }, {
      status: upstream.status,
    });
  return finishSignIn(body.data as TokenPair);
}
