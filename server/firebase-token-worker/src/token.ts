/**
 * POST /token — Clerk session → Firebase custom token.
 *  1. verify the Clerk session JWT
 *  2. load the user from the Clerk Backend API (verified emails; reject banned/locked)
 *  3. sign a Firebase custom token: uid = Clerk user ID, claims.emails = verified emails
 */
import { importPKCS8, SignJWT } from 'jose'
import { json, missingEnv, rateLimit, verifyClerkSession, type Deps, type Env } from './shared'

const FIREBASE_AUDIENCE =
  'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit'
const MAX_EMAILS = 5
const CLAIMS_BYTE_LIMIT = 1000 // Firebase limit for custom claims

let signingKeyCache: { pem: string; key: CryptoKey } | null = null
const getSigningKey = async (pem: string): Promise<CryptoKey> => {
  const normalized = pem.replace(/\\n/g, '\n').trim()
  if (signingKeyCache?.pem === normalized) return signingKeyCache.key
  const key = await importPKCS8(normalized, 'RS256')
  signingKeyCache = { pem: normalized, key }
  return key
}

type ClerkEmail = { email_address: string; verification?: { status?: string } | null }
type ClerkUser = { id: string; banned?: boolean; locked?: boolean; email_addresses?: ClerkEmail[] }

export async function handleToken(request: Request, env: Env, deps: Deps): Promise<Response> {
  const misconfigured = missingEnv(env, ['CLERK_ISSUER', 'CLERK_SECRET_KEY', 'FIREBASE_CLIENT_EMAIL', 'FIREBASE_PRIVATE_KEY'])
  if (misconfigured) return misconfigured

  const userId = await verifyClerkSession(request, env, deps)
  if (userId instanceof Response) return userId

  // Per-user limit: each exchange calls the Clerk Backend API.
  const limited = await rateLimit(env, deps, `token:${userId}`, 'upstream_error')
  if (limited) return limited

  const doFetch = deps.fetch ?? fetch
  let user: ClerkUser
  try {
    const res = await doFetch(
      `${deps.clerkApiUrl ?? 'https://api.clerk.com'}/v1/users/${encodeURIComponent(userId)}`,
      { headers: { Authorization: `Bearer ${env.CLERK_SECRET_KEY}` } }
    )
    if (res.status === 404) return json(401, { error: 'invalid_session' })
    if (!res.ok) {
      console.error(`Clerk API error: status=${res.status}`)
      return json(502, { error: 'upstream_error' })
    }
    user = (await res.json()) as ClerkUser
  } catch {
    return json(502, { error: 'upstream_error' })
  }

  if (user.id !== userId) return json(401, { error: 'invalid_session' })
  if (user.banned || user.locked) return json(403, { error: 'account_disabled' })

  const emails: string[] = []
  for (const e of user.email_addresses ?? []) {
    if (e?.verification?.status === 'verified' && typeof e.email_address === 'string'
        && e.email_address.length <= 254 && !emails.includes(e.email_address)) {
      emails.push(e.email_address)
    }
  }
  if (!emails.length) return json(403, { error: 'no_verified_email' })

  let claims = { emails: emails.slice(0, MAX_EMAILS) }
  while (new TextEncoder().encode(JSON.stringify(claims)).length > CLAIMS_BYTE_LIMIT && claims.emails.length > 1) {
    claims = { emails: claims.emails.slice(0, -1) }
  }

  try {
    const key = await getSigningKey(env.FIREBASE_PRIVATE_KEY)
    const token = await new SignJWT({ uid: userId, claims })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(env.FIREBASE_CLIENT_EMAIL)
      .setSubject(env.FIREBASE_CLIENT_EMAIL)
      .setAudience(FIREBASE_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(key)
    return json(200, { token })
  } catch {
    console.error('Failed to sign Firebase custom token (check FIREBASE_PRIVATE_KEY)')
    return json(500, { error: 'signing_failed' })
  }
}
