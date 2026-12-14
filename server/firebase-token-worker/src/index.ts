/**
 * PocketCare API Worker (Cloudflare Workers, free plan)
 *
 *   POST /token    Clerk session → Firebase custom token      (src/token.ts)
 *   POST /ai/chat  Authenticated, rate-limited Groq proxy     (src/ai.ts)
 *
 * Every route verifies the Clerk session first. Secrets (Clerk secret key,
 * Firebase service-account key, Groq key) live only in Worker secrets and
 * are never returned or logged.
 */
import { handleAiChat } from './ai'
import { json, type Deps, type Env } from './shared'
import { handleToken } from './token'

export type { Deps, Env } from './shared'

const ROUTES: Record<string, (request: Request, env: Env, deps: Deps) => Promise<Response>> = {
  '/token': handleToken,
  '/ai/chat': handleAiChat,
}

export async function handleRequest(request: Request, env: Env, deps: Deps = {}): Promise<Response> {
  const route = ROUTES[new URL(request.url).pathname]
  if (!route) return json(404, { error: 'not_found' })
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' })
  try {
    return await route(request, env, deps)
  } catch {
    console.error('Unhandled worker error')
    return json(500, { error: 'internal_error' })
  }
}

export default {
  fetch: (request: Request, env: Env) => handleRequest(request, env),
}
