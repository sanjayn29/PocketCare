import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface Env {
  // Clerk
  CLERK_ISSUER: string              // var: Clerk Frontend API URL
  CLERK_SECRET_KEY: string          // secret
  CLERK_AUTHORIZED_PARTIES?: string // var: optional azp allowlist
  // Firebase custom tokens
  FIREBASE_CLIENT_EMAIL: string     // secret
  FIREBASE_PRIVATE_KEY: string      // secret
  // Groq (AI proxy)
  GROQ_API_KEY?: string             // secret
  GROQ_MODEL?: string               // var (default openai/gpt-oss-20b)
  AI_RATE_LIMITER?: RateLimitBinding // optional Cloudflare rate-limit binding
}

export interface Deps {
  fetch?: typeof fetch
  jwks?: JWTVerifyGetKey
  clerkApiUrl?: string
  groqApiUrl?: string
  rateLimiter?: RateLimitBinding
  aiTimeoutMs?: number
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })

const jwksCache = new Map<string, JWTVerifyGetKey>()
const getJwks = (issuer: string): JWTVerifyGetKey => {
  let set = jwksCache.get(issuer)
  if (!set) {
    set = createRemoteJWKSet(new URL(`${issuer.replace(/\/$/, '')}/.well-known/jwks.json`))
    jwksCache.set(issuer, set)
  }
  return set
}

/**
 * Verifies the Clerk session JWT in the Authorization header.
 * Returns the Clerk user ID, or an error Response (401).
 * Clerk session tokens live ~60s; 5s clock tolerance.
 */
export async function verifyClerkSession(request: Request, env: Env, deps: Deps): Promise<string | Response> {
  const auth = request.headers.get('Authorization') || ''
  const sessionToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!sessionToken) return json(401, { error: 'missing_token' })
  try {
    const { payload } = await jwtVerify(sessionToken, deps.jwks ?? getJwks(env.CLERK_ISSUER), {
      issuer: env.CLERK_ISSUER.replace(/\/$/, ''),
      algorithms: ['RS256'],
      clockTolerance: 5,
    })
    if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('no sub')
    const allowed = (env.CLERK_AUTHORIZED_PARTIES || '').split(',').map(s => s.trim()).filter(Boolean)
    if (allowed.length && payload.azp && !allowed.includes(String(payload.azp))) throw new Error('azp')
    return payload.sub
  } catch {
    return json(401, { error: 'invalid_session' })
  }
}

export function missingEnv(env: Env, names: (keyof Env)[]): Response | null {
  for (const name of names) {
    if (!env[name]) {
      console.error(`Worker misconfigured: missing ${String(name)}`)
      return json(500, { error: 'server_misconfigured' })
    }
  }
  return null
}

// ── Per-user rate limiting ─────────────────────────────────────────────────
export const RATE_LIMIT = { requests: 10, windowSeconds: 60 }

// Fallback limiter (per Worker isolate — best effort) when no binding is configured.
const fallbackHits = new Map<string, number[]>()
export const fallbackRateLimiter: RateLimitBinding = {
  async limit({ key }) {
    const now = Date.now()
    const windowMs = RATE_LIMIT.windowSeconds * 1000
    const hits = (fallbackHits.get(key) ?? []).filter(t => now - t < windowMs)
    if (hits.length >= RATE_LIMIT.requests) {
      fallbackHits.set(key, hits)
      return { success: false }
    }
    hits.push(now)
    fallbackHits.set(key, hits)
    if (fallbackHits.size > 5000) fallbackHits.clear() // bound memory
    return { success: true }
  },
}

/**
 * Applies the per-user limit for `key` (e.g. "ai:<userId>", "token:<userId>").
 * Returns a 429 Response when limited, a 503 if the limiter itself fails
 * (fail closed), or null when the request may proceed.
 */
export async function rateLimit(env: Env, deps: Deps, key: string, outageError: string): Promise<Response | null> {
  const limiter = deps.rateLimiter ?? env.AI_RATE_LIMITER ?? fallbackRateLimiter
  try {
    const { success } = await limiter.limit({ key })
    if (!success) return json(429, { error: 'rate_limited' }, { 'Retry-After': String(RATE_LIMIT.windowSeconds) })
    return null
  } catch {
    return json(503, { error: outageError })
  }
}
