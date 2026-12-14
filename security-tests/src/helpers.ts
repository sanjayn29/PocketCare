// Shared test fixtures: a fake Clerk (signing keys, JWKS, Backend API) and
// a throwaway "service account" key for the worker. No real secrets.
import { createServer, type Server } from 'node:http'
import { createLocalJWKSet, exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose'
import { handleRequest, type Env } from '../../server/firebase-token-worker/src/index'

export const CLERK_ISSUER = 'https://clerk.pocketcare.test'
export const SA_EMAIL = 'firebase-adminsdk-test@demo-pocketcare.iam.gserviceaccount.com'
export const FIREBASE_AUD =
  'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit'

export const GROQ_URL = 'https://groq.test/openai/v1/chat/completions' // never the real API
export const ALICE = { id: 'user_alice', email: 'alice@example.com' }
export const BOB = { id: 'user_bob', email: 'bob@example.com' }

type FakeUser = { id: string; banned?: boolean; locked?: boolean; email_addresses: Array<{ email_address: string; verification: { status: string } | null }> }

export const clerkUsers = new Map<string, FakeUser>([
  [ALICE.id, { id: ALICE.id, email_addresses: [{ email_address: ALICE.email, verification: { status: 'verified' } }] }],
  [BOB.id, { id: BOB.id, email_addresses: [{ email_address: BOB.email, verification: { status: 'verified' } }] }],
])

export async function makeFixtures() {
  const clerk = await generateKeyPair('RS256', { extractable: true })
  const rogue = await generateKeyPair('RS256', { extractable: true })
  const sa = await generateKeyPair('RS256', { extractable: true })
  const jwk = { ...(await exportJWK(clerk.publicKey)), kid: 'clerk-k1', alg: 'RS256' }
  const jwks = createLocalJWKSet({ keys: [jwk] })
  const pem = await exportPKCS8(sa.privateKey)

  const env: Env = {
    CLERK_ISSUER,
    CLERK_SECRET_KEY: 'sk_test_fake_for_tests',
    FIREBASE_CLIENT_EMAIL: SA_EMAIL,
    // Stored the way it usually arrives from an env var: with literal \n
    FIREBASE_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
    GROQ_API_KEY: 'gsk_test_fake_groq_key_for_tests',
  }

  // Fake Groq endpoint: tests set `groq.handler` and inspect `groq.calls`.
  const groq = {
    calls: [] as Array<{ auth: string | null; body: any }>,
    handler: (_body: any): Response | Promise<Response> =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'Test reply.' } }] }), { status: 200 }),
  }

  let clerkApiCalls = 0
  const clerkFetch = (async (url: string, init?: RequestInit) => {
    if (String(url).startsWith(GROQ_URL)) {
      const body = JSON.parse(String(init?.body))
      groq.calls.push({ auth: new Headers(init?.headers).get('Authorization'), body })
      if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      return await Promise.race([
        Promise.resolve(groq.handler(body)),
        new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
      ])
    }
    clerkApiCalls++
    const auth = new Headers(init?.headers).get('Authorization')
    if (auth !== `Bearer ${env.CLERK_SECRET_KEY}`) return new Response('{}', { status: 401 })
    const id = decodeURIComponent(String(url).split('/v1/users/')[1] ?? '')
    if (id === 'user_api_down') return new Response('{}', { status: 500 })
    const user = clerkUsers.get(id)
    return user ? new Response(JSON.stringify(user), { status: 200 }) : new Response('{}', { status: 404 })
  }) as unknown as typeof fetch

  const deps = { jwks, fetch: clerkFetch, groqApiUrl: GROQ_URL }

  /** A Clerk-style session token (what getToken() returns in the app). */
  const clerkToken = (sub: string, o: { exp?: string | number; iss?: string; key?: CryptoKey; azp?: string } = {}) =>
    new SignJWT({ sid: 'sess_test', ...(o.azp ? { azp: o.azp } : {}) })
      .setProtectedHeader({ alg: 'RS256', kid: 'clerk-k1' })
      .setIssuer(o.iss ?? CLERK_ISSUER)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(o.exp ?? '60s')
      .sign(o.key ?? clerk.privateKey)

  return { env, deps, groq, clerkToken, saPublicKey: sa.publicKey, roguePrivateKey: rogue.privateKey, clerkApiCalls: () => clerkApiCalls }
}

/** Runs the worker on a local HTTP port (stands in for the deployed Worker). */
export function startWorkerServer(env: Env, deps: any, port: number): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const request = new Request(`http://127.0.0.1:${port}${req.url}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
    })
    const response = await handleRequest(request, env, deps)
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(await response.text())
  })
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)))
}
