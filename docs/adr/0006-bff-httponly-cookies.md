# ADR-0006 — Next.js BFF with httpOnly cookies

**Status:** accepted

**Decision.** The browser talks only to Next.js. Route handlers (`/api/auth/*`, `/api/bff/*`) keep the access and
refresh tokens in httpOnly, SameSite=Lax, Secure cookies, add the bearer token server-side, refresh it shortly before
expiry, enforce same-origin on writes and forward only an allow-listed set of API prefixes. Public catalog GETs are
forwarded without a token so the storefront works signed-out.

**Consequences.** XSS cannot read tokens; CSRF is blocked by the origin check + SameSite. One extra hop per call
(same host, negligible). The API remains a normal bearer-token API for Postman/other clients.
