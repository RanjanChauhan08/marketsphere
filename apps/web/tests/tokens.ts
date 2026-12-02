import { SignJWT } from 'jose';

/** Signs a token shaped exactly like the API's access tokens. */
export function accessToken(opts: { role?: string; expSeconds?: number; secret?: string; issuer?: string } = {}) {
  return new SignJWT({ sid: 'session-1', email: 'asha@marketsphere.test', name: 'Asha Iyer', role: opts.role ?? 'customer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject('user-1')
    .setIssuer(opts.issuer ?? 'marketsphere-api')
    .setAudience('marketsphere')
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + (opts.expSeconds ?? 900))
    .sign(new TextEncoder().encode(opts.secret ?? process.env.JWT_ACCESS_SECRET));
}
