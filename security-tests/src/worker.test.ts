// Token-exchange worker tests (unit + end-to-end through the Auth emulator)
import { before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeJwt, jwtVerify } from 'jose'
import { deleteApp, initializeApp } from 'firebase/app'
import { connectAuthEmulator, getAuth, signInWithCustomToken, signOut } from 'firebase/auth'
import { connectFirestoreEmulator, doc, getDoc, getFirestore, setDoc, terminate } from 'firebase/firestore'
import { handleRequest } from '../../server/firebase-token-worker/src/index'
import { ALICE, BOB, clerkUsers, FIREBASE_AUD, makeFixtures, SA_EMAIL } from './helpers'

let fx: Awaited<ReturnType<typeof makeFixtures>>
const call = (token?: string, init: { method?: string; path?: string } = {}, env = fx.env, deps: any = fx.deps) =>
  handleRequest(
    new Request(`https://worker.test${init.path ?? '/token'}`, {
      method: init.method ?? 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
    env,
    deps
  )

before(async () => {
  fx = await makeFixtures()
  clerkUsers.set('user_banned', { id: 'user_banned', banned: true, email_addresses: [{ email_address: 'banned@example.com', verification: { status: 'verified' } }] })
  clerkUsers.set('user_locked', { id: 'user_locked', locked: true, email_addresses: [{ email_address: 'locked@example.com', verification: { status: 'verified' } }] })
  clerkUsers.set('user_unverified', { id: 'user_unverified', email_addresses: [{ email_address: 'unverified@example.com', verification: { status: 'unverified' } }] })
  clerkUsers.set('user_mixed', { id: 'user_mixed', email_addresses: [
    { email_address: 'mixed@example.com', verification: { status: 'verified' } },
    { email_address: 'attacker-claimed@example.com', verification: { status: 'unverified' } },
    { email_address: 'mixed.work@example.com', verification: { status: 'verified' } },
  ] })
})

describe('Valid exchange', () => {
  test('returns a correctly signed Firebase custom token', async () => {
    const res = await call(await fx.clerkToken(ALICE.id))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('Cache-Control'), 'no-store')
    const { token } = await res.json() as { token: string }
    const { payload } = await jwtVerify(token, fx.saPublicKey, { issuer: SA_EMAIL, subject: SA_EMAIL, audience: FIREBASE_AUD })
    assert.equal(payload.uid, ALICE.id)
    assert.deepEqual((payload.claims as any).emails, [ALICE.email])
    assert.ok((payload.exp as number) - (payload.iat as number) <= 3600)
  })
  test('only verified emails are included in the claims', async () => {
    const res = await call(await fx.clerkToken('user_mixed'))
    const { token } = await res.json() as { token: string }
    assert.deepEqual((decodeJwt(token).claims as any).emails, ['mixed@example.com', 'mixed.work@example.com'])
  })
})

describe('Rejected requests', () => {
  test('missing Authorization header → 401', async () => assert.equal((await call()).status, 401))
  test('garbage token → 401', async () => assert.equal((await call('not.a.jwt')).status, 401))
  test('expired Clerk session token → 401', async () => {
    const t = await fx.clerkToken(ALICE.id, { exp: Math.floor(Date.now() / 1000) - 60 })
    assert.equal((await call(t)).status, 401)
  })
  test('token signed by an unknown key → 401', async () => {
    assert.equal((await call(await fx.clerkToken(ALICE.id, { key: fx.roguePrivateKey }))).status, 401)
  })
  test('token from another issuer → 401', async () => {
    assert.equal((await call(await fx.clerkToken(ALICE.id, { iss: 'https://evil.example.com' }))).status, 401)
  })
  test('unknown / deleted Clerk user → 401', async () => {
    assert.equal((await call(await fx.clerkToken('user_deleted'))).status, 401)
  })
  test('banned or locked user → 403', async () => {
    assert.equal((await call(await fx.clerkToken('user_banned'))).status, 403)
    assert.equal((await call(await fx.clerkToken('user_locked'))).status, 403)
  })
  test('user without a verified email → 403', async () => {
    assert.equal((await call(await fx.clerkToken('user_unverified'))).status, 403)
  })
  test('disallowed azp (when an allowlist is configured) → 401', async () => {
    const env = { ...fx.env, CLERK_AUTHORIZED_PARTIES: 'https://pocketcare.app' }
    assert.equal((await call(await fx.clerkToken(ALICE.id, { azp: 'https://evil.example.com' }), {}, env)).status, 401)
    assert.equal((await call(await fx.clerkToken(ALICE.id, { azp: 'https://pocketcare.app' }), {}, env)).status, 200)
  })
  test('wrong method / path', async () => {
    assert.equal((await call(await fx.clerkToken(ALICE.id), { method: 'GET' })).status, 405)
    assert.equal((await call(await fx.clerkToken(ALICE.id), { path: '/admin' })).status, 404)
  })
  test('Clerk API outage → 502 (no token issued)', async () => {
    clerkUsers.set('user_api_down', { id: 'user_api_down', email_addresses: [] })
    assert.equal((await call(await fx.clerkToken('user_api_down'))).status, 502)
  })
  test('missing worker secret → 500 without leaking details', async () => {
    const res = await call(await fx.clerkToken(ALICE.id), {}, { ...fx.env, FIREBASE_PRIVATE_KEY: '' })
    assert.equal(res.status, 500)
    assert.deepEqual(await res.json(), { error: 'server_misconfigured' })
  })
  test('error responses never echo secrets', async () => {
    const bodies = await Promise.all([call(), call('x'), call(await fx.clerkToken('user_banned'))].map(async p => (await p).text()))
    for (const b of bodies) {
      assert.ok(!b.includes(fx.env.CLERK_SECRET_KEY))
      assert.ok(!b.includes('PRIVATE KEY'))
    }
  })
})

describe('Per-user rate limit on /token', () => {
  test('10 exchanges/min per user, then 429 without calling the Clerk API', async () => {
    const id = `user_rl_${Date.now()}`
    clerkUsers.set(id, { id, email_addresses: [{ email_address: `${id}@example.com`, verification: { status: 'verified' } }] })
    for (let i = 0; i < 10; i++) assert.equal((await call(await fx.clerkToken(id))).status, 200)
    const before = fx.clerkApiCalls()
    const limited = await call(await fx.clerkToken(id))
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('Retry-After'), '60')
    assert.equal(fx.clerkApiCalls(), before)
  })
  test('binding is keyed separately from AI requests ("token:<userId>")', async () => {
    const keys: string[] = []
    const binding = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true } } }
    assert.equal((await call(await fx.clerkToken(BOB.id), {}, { ...fx.env, AI_RATE_LIMITER: binding })).status, 200)
    assert.deepEqual(keys, [`token:${BOB.id}`])
  })
  test('invalid sessions never consume a quota', async () => {
    const keys: string[] = []
    const binding = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true } } }
    await call('garbage', {}, { ...fx.env, AI_RATE_LIMITER: binding })
    assert.deepEqual(keys, [])
  })
})

describe('End-to-end: worker token → Firebase Auth emulator → Firestore rules', () => {
  test('signed-in user gets uid + emails claim and can reach only their own data', async () => {
    const app = initializeApp({ projectId: 'demo-pocketcare', apiKey: 'demo-api-key' }, 'worker-e2e')
    const auth = getAuth(app)
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })
    const db = getFirestore(app)
    connectFirestoreEmulator(db, '127.0.0.1', 8080)

    const { token } = await (await call(await fx.clerkToken(ALICE.id))).json() as { token: string }
    const cred = await signInWithCustomToken(auth, token)
    assert.equal(cred.user.uid, ALICE.id)
    const idt = await cred.user.getIdTokenResult()
    assert.deepEqual(idt.claims.emails, [ALICE.email])
    assert.equal(idt.signInProvider, 'custom')

    await setDoc(doc(db, 'Tasks', ALICE.email), { tasks: [{ id: 'e2e', title: 'from e2e' }] })
    assert.equal((await getDoc(doc(db, 'Tasks', ALICE.email))).data()?.tasks[0].id, 'e2e')
    await assert.rejects(getDoc(doc(db, 'Tasks', BOB.email)), /permission/i)

    await signOut(auth)
    await assert.rejects(getDoc(doc(db, 'Tasks', ALICE.email)), /permission/i)
    await terminate(db)
    await deleteApp(app)
  })
})
