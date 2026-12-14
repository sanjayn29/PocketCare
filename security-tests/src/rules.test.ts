// Firestore security-rules tests (Firestore emulator, rules = ../firestore.rules)
import { after, before, beforeEach, describe, test } from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment,
} from '@firebase/rules-unit-testing'
import {
  collection, deleteDoc, doc, getDoc, getDocs, serverTimestamp, setDoc, updateDoc, type Firestore,
} from 'firebase/firestore'

const PROJECT_ID = 'demo-pocketcare'
const ALICE = { uid: 'user_alice', email: 'alice@example.com' }
const BOB = { uid: 'user_bob', email: 'bob@example.com' }

let env: RulesTestEnvironment

// Valid documents in the exact shape the app's services write.
const VALID: Record<string, (email: string, uid: string) => Record<string, unknown>> = {
  Tasks: () => ({ tasks: [{ id: 't1', title: 'Task' }] }),
  Notes: () => ({ notes: [{ id: 'n1', title: 'Note' }] }),
  Goals: () => ({ goals: [{ id: 'g1', title: 'Goal' }] }),
  Skills: () => ({ skills: [{ id: 's1', name: 'TS' }] }),
  Placements: () => ({ placements: [{ id: 'p1', company_name: 'Acme' }] }),
  schedules: () => ({ events: [{ id: 'e1', title: 'Event' }] }),
  calculator: () => ({ histories: [{ id: 'h1', title: 'Calc', entries: [] }] }),
  finance: () => ({ transactions: [], debts: [], goals: [], initial_balance: null }),
  health: () => ({ medical: [], food_diet: [], fitness: [] }),
  games: () => ({ memoryGame: { bestMoves: 10, bestTime: 30 }, lastUpdated: new Date().toISOString() }),
  UDB: (email, uid) => ({ email, clerkUserId: uid, firstName: 'A', lastName: 'B', imageUrl: '', provider: 'email', createdAt: serverTimestamp(), lastLoginAt: serverTimestamp() }),
}
const COLLECTIONS = Object.keys(VALID)

// Field to mutate on update, and an invalid-typed value for it.
const UPDATE_FIELD: Record<string, [string, unknown, unknown]> = {
  Tasks: ['tasks', [], 'not-a-list'],
  Notes: ['notes', [], 42],
  Goals: ['goals', [], {}],
  Skills: ['skills', [], 'x'],
  Placements: ['placements', [], 'x'],
  schedules: ['events', [], 'x'],
  calculator: ['histories', [], 'x'],
  finance: ['initial_balance', 500, 'lots'],
  health: ['fitness', [], 'x'],
  games: ['tapGame', { bestScore: 5 }, 5],
  UDB: ['pushToken', 'ExponentPushToken[abc]', undefined],
}

/** Signed in via the token-exchange worker (custom token with verified emails). */
const asUser = (u: { uid: string; email: string }, emails: string[] = [u.email]): Firestore =>
  env.authenticatedContext(u.uid, { emails, firebase: { sign_in_provider: 'custom' } } as any).firestore() as unknown as Firestore
const anon = (): Firestore => env.unauthenticatedContext().firestore() as unknown as Firestore
const withProvider = (u: { uid: string; email: string }, provider: string): Firestore =>
  env.authenticatedContext(u.uid, { emails: [u.email], email: u.email, email_verified: true, firebase: { sign_in_provider: provider } } as any).firestore() as unknown as Firestore

const seed = async (p: string, data: Record<string, unknown>) =>
  env.withSecurityRulesDisabled(async (ctx) => { await setDoc(doc(ctx.firestore() as any, p), data) })

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules: readFileSync(path.resolve(process.cwd(), '..', 'firestore.rules'), 'utf8'),
      host: '127.0.0.1',
      port: 8080,
    },
  })
})
beforeEach(async () => { await env.clearFirestore() })
after(async () => { await env.clearFirestore(); await env.cleanup() })

describe('Unauthenticated access is denied everywhere', () => {
  for (const c of COLLECTIONS) {
    test(`${c}: read / create / update / delete / list denied`, async () => {
      await seed(`${c}/${ALICE.email}`, VALID[c](ALICE.email, ALICE.uid))
      const db = anon()
      await assertFails(getDoc(doc(db, c, ALICE.email)))
      await assertFails(setDoc(doc(db, c, 'new@example.com'), VALID[c]('new@example.com', 'x')))
      await assertFails(updateDoc(doc(db, c, ALICE.email), { [UPDATE_FIELD[c][0]]: UPDATE_FIELD[c][1] }))
      await assertFails(deleteDoc(doc(db, c, ALICE.email)))
      await assertFails(getDocs(collection(db, c)))
    })
  }
  test('users/{email}/visits denied', async () => {
    await assertFails(getDocs(collection(anon(), 'users', ALICE.email, 'visits')))
    await assertFails(setDoc(doc(anon(), 'users', ALICE.email, 'visits', '2026-12-14'), { visited: true }))
  })
})

describe('Owner can create, read, update and delete own data', () => {
  for (const c of COLLECTIONS) {
    test(`${c}: full CRUD as owner`, async () => {
      const db = asUser(ALICE)
      const ref = doc(db, c, ALICE.email)
      await assertSucceeds(setDoc(ref, VALID[c](ALICE.email, ALICE.uid)))
      await assertSucceeds(getDoc(ref))
      await assertSucceeds(updateDoc(ref, { [UPDATE_FIELD[c][0]]: UPDATE_FIELD[c][1] }))
      await assertSucceeds(deleteDoc(ref))
    })
  }
  test('visits: create, list, update, delete own', async () => {
    const db = asUser(ALICE)
    const ref = doc(db, 'users', ALICE.email, 'visits', '2026-12-14')
    await assertSucceeds(setDoc(ref, { visited: true }, { merge: true }))
    await assertSucceeds(getDocs(collection(db, 'users', ALICE.email, 'visits')))
    await assertSucceeds(setDoc(ref, { visited: true }, { merge: true }))
    await assertSucceeds(deleteDoc(ref))
  })
  test('user with two verified emails can access both docs', async () => {
    const db = asUser(ALICE, [ALICE.email, 'alice.work@example.com'])
    await assertSucceeds(setDoc(doc(db, 'Tasks', 'alice.work@example.com'), { tasks: [] }))
    await assertSucceeds(getDoc(doc(db, 'Tasks', ALICE.email)))
  })
})

describe('Cross-user access is denied', () => {
  for (const c of COLLECTIONS) {
    test(`${c}: Bob cannot read / overwrite / update / delete Alice's doc`, async () => {
      await seed(`${c}/${ALICE.email}`, VALID[c](ALICE.email, ALICE.uid))
      const db = asUser(BOB)
      const ref = doc(db, c, ALICE.email)
      await assertFails(getDoc(ref))
      await assertFails(setDoc(ref, VALID[c](ALICE.email, BOB.uid)))
      await assertFails(updateDoc(ref, { [UPDATE_FIELD[c][0]]: UPDATE_FIELD[c][1] }))
      await assertFails(deleteDoc(ref))
    })
    test(`${c}: listing the whole collection is denied, even for an owner`, async () => {
      await seed(`${c}/${ALICE.email}`, VALID[c](ALICE.email, ALICE.uid))
      await assertFails(getDocs(collection(asUser(ALICE), c)))
    })
  }
  test("visits: Bob cannot list or write Alice's visits", async () => {
    await assertFails(getDocs(collection(asUser(BOB), 'users', ALICE.email, 'visits')))
    await assertFails(setDoc(doc(asUser(BOB), 'users', ALICE.email, 'visits', '2026-12-14'), { visited: true }))
  })
  test('email match is exact (case-variant doc ID is a different owner)', async () => {
    await assertFails(getDoc(doc(asUser(ALICE), 'Tasks', 'Alice@Example.com')))
  })
})

describe('Only worker-issued identities are accepted', () => {
  for (const provider of ['anonymous', 'password', 'google.com']) {
    test(`sign_in_provider=${provider} is denied even with a matching emails claim`, async () => {
      await assertFails(getDoc(doc(withProvider(ALICE, provider), 'Tasks', ALICE.email)))
    })
  }
  test('custom token without an emails claim is denied', async () => {
    const db = env.authenticatedContext(ALICE.uid, { email: ALICE.email, firebase: { sign_in_provider: 'custom' } } as any).firestore() as unknown as Firestore
    await assertFails(getDoc(doc(db, 'Tasks', ALICE.email)))
  })
  test('emails claim that is not a list is denied', async () => {
    const db = env.authenticatedContext(ALICE.uid, { emails: ALICE.email, firebase: { sign_in_provider: 'custom' } } as any).firestore() as unknown as Firestore
    await assertFails(getDoc(doc(db, 'Tasks', ALICE.email)))
  })
})

describe('Ownership manipulation is blocked (UDB profile)', () => {
  test('create with email field different from doc ID is denied', async () => {
    await assertFails(setDoc(doc(asUser(ALICE), 'UDB', ALICE.email), { ...VALID.UDB(ALICE.email, ALICE.uid), email: BOB.email }))
  })
  test('create with another clerkUserId is denied', async () => {
    await assertFails(setDoc(doc(asUser(ALICE), 'UDB', ALICE.email), VALID.UDB(ALICE.email, BOB.uid)))
  })
  test('changing clerkUserId on update is denied', async () => {
    await seed(`UDB/${ALICE.email}`, { email: ALICE.email, clerkUserId: ALICE.uid })
    await assertFails(updateDoc(doc(asUser(ALICE), 'UDB', ALICE.email), { clerkUserId: BOB.uid }))
  })
  test('changing the email field on update is denied', async () => {
    await seed(`UDB/${ALICE.email}`, { email: ALICE.email, clerkUserId: ALICE.uid })
    await assertFails(updateDoc(doc(asUser(ALICE), 'UDB', ALICE.email), { email: BOB.email }))
  })
  test('profile bound to another Clerk account cannot be taken over or deleted', async () => {
    await seed(`UDB/${ALICE.email}`, { email: ALICE.email, clerkUserId: 'user_old_account' })
    const db = asUser(ALICE)
    await assertFails(updateDoc(doc(db, 'UDB', ALICE.email), { clerkUserId: ALICE.uid }))
    await assertFails(setDoc(doc(db, 'UDB', ALICE.email), { pushToken: 'x' }, { merge: true }))
    await assertFails(deleteDoc(doc(db, 'UDB', ALICE.email)))
  })
  test('legacy profile without clerkUserId can be bound to its owner (no data loss)', async () => {
    await seed(`UDB/${ALICE.email}`, { email: ALICE.email, firstName: 'Legacy' })
    await assertSucceeds(setDoc(doc(asUser(ALICE), 'UDB', ALICE.email), { clerkUserId: ALICE.uid, lastLoginAt: serverTimestamp() }, { merge: true }))
  })
  test('push-token merge write (existing app flow) succeeds', async () => {
    await assertSucceeds(setDoc(doc(asUser(ALICE), 'UDB', ALICE.email), { email: ALICE.email, pushToken: 'ExponentPushToken[x]', pushTokenUpdatedAt: serverTimestamp() }, { merge: true }))
  })
})

describe('Data validation', () => {
  for (const c of COLLECTIONS) {
    test(`${c}: unknown top-level field rejected on create and update`, async () => {
      const db = asUser(ALICE)
      await assertFails(setDoc(doc(db, c, ALICE.email), { ...VALID[c](ALICE.email, ALICE.uid), isAdmin: true }))
      await seed(`${c}/${ALICE.email}`, VALID[c](ALICE.email, ALICE.uid))
      await assertFails(updateDoc(doc(db, c, ALICE.email), { isAdmin: true }))
    })
    if (UPDATE_FIELD[c][2] !== undefined) {
      test(`${c}: wrong type for ${UPDATE_FIELD[c][0]} rejected`, async () => {
        await seed(`${c}/${ALICE.email}`, VALID[c](ALICE.email, ALICE.uid))
        await assertFails(updateDoc(doc(asUser(ALICE), c, ALICE.email), { [UPDATE_FIELD[c][0]]: UPDATE_FIELD[c][2] }))
      })
    }
  }
  test('legacy fields in existing docs do not block normal updates (no data loss)', async () => {
    await seed(`Tasks/${ALICE.email}`, { tasks: [], legacy_field: 'kept' })
    const db = asUser(ALICE)
    await assertSucceeds(updateDoc(doc(db, 'Tasks', ALICE.email), { tasks: [{ id: 'x' }] }))
    await assertFails(updateDoc(doc(db, 'Tasks', ALICE.email), { legacy_field: 'changed' }))
  })
  test('visits: invalid date ID, extra fields and non-bool rejected', async () => {
    const db = asUser(ALICE)
    await assertFails(setDoc(doc(db, 'users', ALICE.email, 'visits', 'not-a-date'), { visited: true }))
    await assertFails(setDoc(doc(db, 'users', ALICE.email, 'visits', '2026-12-14'), { visited: true, extra: 1 }))
    await assertFails(setDoc(doc(db, 'users', ALICE.email, 'visits', '2026-12-14'), { visited: 'yes' }))
  })
})

describe('Default deny and data preservation', () => {
  test('unknown collections are denied even for signed-in users', async () => {
    const db = asUser(ALICE)
    await assertFails(getDoc(doc(db, 'admin', 'config')))
    await assertFails(setDoc(doc(db, 'secrets', ALICE.email), { a: 1 }))
  })
  test('existing documents remain readable by their owner, unchanged', async () => {
    const original = { tasks: [{ id: 'old', title: 'Created before the rules change', status: 'pending' }] }
    await seed(`Tasks/${ALICE.email}`, original)
    const snap = await getDoc(doc(asUser(ALICE), 'Tasks', ALICE.email))
    if (JSON.stringify(snap.data()) !== JSON.stringify(original)) throw new Error('data changed')
  })
})
