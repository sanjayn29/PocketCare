// Integration + regression tests: the app's REAL service modules (lib/*.ts),
// signed in through the real token-exchange worker, against the emulators.
import './setup-env'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { initializeApp } from 'firebase/app'
import { inMemoryPersistence, initializeAuth, signOut } from 'firebase/auth'
import { disableNetwork, doc, enableNetwork, getDoc, setDoc, terminate } from 'firebase/firestore'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { auth, db } from './test-firebase-config'
import { FirebaseExchangeError, isEmailOwnedByCurrentUser, signInToFirebase, signOutOfFirebase } from '../../lib/firebase-auth'
import * as tasks from '../../lib/tasks-service'
import * as notes from '../../lib/notes-service'
import * as goals from '../../lib/goals-service'
import * as skills from '../../lib/skills-service'
import * as placement from '../../lib/placement-service'
import * as finance from '../../lib/finance-service'
import * as health from '../../lib/health-service'
import * as schedule from '../../lib/schedule-service'
import * as calculator from '../../lib/calculator-service'
import * as games from '../../lib/games-service'
import * as streak from '../../lib/streak-service'
import { saveUserToFirestore, savePushTokenToFirestore } from '../../lib/save-user'
import { downloadAllUserData } from '../../lib/download-service'
import { getAIReply } from '../../lib/ai-service'
import { ALICE, BOB, clerkUsers, makeFixtures, startWorkerServer } from './helpers'

let fx: Awaited<ReturnType<typeof makeFixtures>>
let server: Server
let env: RulesTestEnvironment
const today = new Date().toISOString().slice(0, 10)
const signIn = async (u: { id: string }) => signInToFirebase(u.id, () => fx.clerkToken(u.id))
const raw = (c: string, id: string) => getDoc(doc(db, c, id))

before(async () => {
  fx = await makeFixtures()
  server = await startWorkerServer(fx.env, fx.deps, 8787)
  env = await initializeTestEnvironment({
    projectId: 'demo-pocketcare',
    firestore: { rules: readFileSync(path.resolve(process.cwd(), '..', 'firestore.rules'), 'utf8'), host: '127.0.0.1', port: 8080 },
  })
  await env.clearFirestore()
  // Bob's pre-existing data (written before the security change)
  await env.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore() as any, 'Tasks', BOB.email), { tasks: [{ id: 'bob1', title: 'Bob private task', status: 'pending' }] })
    await setDoc(doc(ctx.firestore() as any, 'finance', BOB.email), { transactions: [{ id: 'tx', type: 'income', amount: 999, category: 'salary' }], debts: [], goals: [], initial_balance: null })
  })
})
after(async () => {
  await signOutOfFirebase()
  await env.clearFirestore()
  await env.cleanup()
  await new Promise(r => server.close(r))
  await terminate(db) // close Firestore streams so the process can exit
})

describe('Before sign-in (logged out)', () => {
  test('services cannot read or write anything', async () => {
    await assert.rejects(raw('Tasks', ALICE.email), /permission/i)
    assert.deepEqual(await tasks.getTasks(ALICE.email), [])
    assert.equal(await tasks.addTask(ALICE.email, 'x', 'y'), null)
  })
  test('AI assistant refuses without a Firebase session', async () => {
    const r = await getAIReply('hi', ALICE.email, [], () => fx.clerkToken(ALICE.id))
    assert.equal(r.ok, false)
  })
})

describe('Sign-in via token exchange', () => {
  test('Alice signs in; uid is her Clerk ID and her email is verified-owned', async () => {
    const user = await signIn(ALICE)
    assert.equal(user.uid, ALICE.id)
    assert.equal(await isEmailOwnedByCurrentUser(ALICE.email), true)
    assert.equal(await isEmailOwnedByCurrentUser(BOB.email), false)
  })
  test('signing in again as the same user is a no-op (no extra exchange)', async () => {
    const calls = fx.clerkApiCalls()
    await signIn(ALICE)
    assert.equal(fx.clerkApiCalls(), calls)
  })
})

describe('Regression: every module works for the signed-in owner', () => {
  test('Tasks CRUD', async () => {
    const t = await tasks.addTask(ALICE.email, 'Finish report', 'desc', 'pending', 'high', today)
    assert.ok(t)
    assert.ok(await tasks.updateTask(ALICE.email, t!.id, { status: 'completed' }))
    assert.equal((await tasks.getTasks(ALICE.email)).find(x => x.id === t!.id)?.status, 'completed')
    const t2 = await tasks.addTask(ALICE.email, 'Keep me', 'desc')
    assert.ok(await tasks.deleteTask(ALICE.email, t!.id))
    assert.deepEqual((await tasks.getTasks(ALICE.email)).map(x => x.id), [t2!.id])
  })
  test('Notes CRUD', async () => {
    const n = await notes.addNote(ALICE.email, 'Secret note title', 'content')
    assert.ok(n)
    assert.ok(await notes.updateNote(ALICE.email, n!.id, { title: 'Secret note title' }))
    const n2 = await notes.addNote(ALICE.email, 'Second note', 'c')
    assert.ok(await notes.deleteNote(ALICE.email, n2!.id))
    assert.equal((await notes.getNotes(ALICE.email)).length, 1)
  })
  test('Goals CRUD', async () => {
    const g = await goals.addGoal(ALICE.email, 'Run 50km', 'd', 'health', 50, 'km')
    assert.ok(g)
    assert.ok(await goals.updateGoal(ALICE.email, g!.id, { current_value: 20 }))
    assert.equal((await goals.getGoals(ALICE.email))[0].current_value, 20)
    const g2 = await goals.addGoal(ALICE.email, 'Temp', 'd', 'personal', 1, 'x')
    assert.ok(await goals.deleteGoal(ALICE.email, g2!.id))
  })
  test('Skills CRUD', async () => {
    const s = await skills.addSkill(ALICE.email, 'TypeScript')
    assert.ok(s)
    assert.ok(await skills.updateSkill(ALICE.email, s!.id, { level: 'intermediate' }))
    const s2 = await skills.addSkill(ALICE.email, 'Temp')
    assert.ok(await skills.deleteSkill(ALICE.email, s2!.id))
    assert.equal((await skills.getSkills(ALICE.email)).length, 1)
  })
  test('Placement CRUD', async () => {
    const p = await placement.addPlacement(ALICE.email, 'Acme Corp')
    assert.ok(p)
    assert.ok(await placement.updatePlacement(ALICE.email, p!.id, { status: 'offer' } as any))
    const p2 = await placement.addPlacement(ALICE.email, 'Temp Inc')
    assert.ok(await placement.deletePlacement(ALICE.email, p2!.id))
    assert.equal((await placement.getPlacements(ALICE.email)).length, 1)
  })
  test('Finance: balance, transactions, debts, goals', async () => {
    assert.ok(await finance.setInitialBalance(ALICE.email, 1000))
    assert.ok(await finance.addTransaction(ALICE.email, 'income', 5000, 'stipend', 'n', today))
    assert.ok(await finance.addTransaction(ALICE.email, 'expense', 1200, 'food', 'n', today))
    let data: any = await finance.getFinanceData(ALICE.email)
    assert.equal(data.transactions.length, 2)
    assert.ok(await finance.updateTransaction(ALICE.email, data.transactions[1].id, { amount: 1200 }))
    assert.ok(await finance.addDebt(ALICE.email, 'Charlie Lender', 300, 'loan', today, today, 'none', 0))
    data = await finance.getFinanceData(ALICE.email)
    assert.ok(await finance.updateDebt(ALICE.email, data.debts[0].id, { amount: 300 }))
    assert.ok(await finance.addFinanceGoal(ALICE.email, 'Laptop', 'd', 50000))
    data = await finance.getFinanceData(ALICE.email)
    assert.ok(await finance.updateFinanceGoal(ALICE.email, data.goals[0].id, { current_amount: 100 } as any))
    assert.ok(await finance.addTransaction(ALICE.email, 'expense', 1, 'tmp', '', today))
    data = await finance.getFinanceData(ALICE.email)
    assert.ok(await finance.deleteTransaction(ALICE.email, data.transactions[2].id))
    assert.equal(((await finance.getFinanceData(ALICE.email)) as any).initial_balance, 1000)
  })
  test('Health: medical, diet, fitness', async () => {
    assert.ok(await health.addMedical(ALICE.email, 'Sensitive condition', 'details', today, today))
    assert.ok(await health.addDiet(ALICE.email, 'Low sugar', 'd', today, today))
    assert.ok(await health.addFitness(ALICE.email, 'Morning run', 'd', today, today))
    let h = await health.getHealthData(ALICE.email)
    assert.ok(await health.toggleDietDate(ALICE.email, h.food_diet[0].id, today))
    assert.ok(await health.toggleFitnessDate(ALICE.email, h.fitness[0].id, today))
    assert.ok(await health.updateMedical(ALICE.email, h.medical[0].id, { description: 'updated' }))
    assert.ok(await health.addMedical(ALICE.email, 'Temp', 'x', today, today))
    h = await health.getHealthData(ALICE.email)
    assert.ok(await health.deleteMedical(ALICE.email, h.medical[1].id))
    assert.equal((await health.getHealthData(ALICE.email)).medical.length, 1)
  })
  test('Schedule CRUD + auto-complete', async () => {
    const id = await schedule.addScheduleEvent(ALICE.email, 'Interview prep', 'p', today, '23:58', '23:59', 'Home', 'High', 'Upcoming', false)
    assert.ok(id)
    await schedule.updateScheduleEvent(ALICE.email, id, 'Interview prep', 'p2', today, '23:58', '23:59', 'Home', 'High', 'Upcoming', false)
    await schedule.autoCompletePastScheduleEvents(ALICE.email)
    const id2 = await schedule.addScheduleEvent(ALICE.email, 'Temp', 'p', today, '23:58', '23:59', '', 'Low', 'Upcoming', false)
    await schedule.deleteScheduleEvent(ALICE.email, id2)
    assert.deepEqual((await schedule.getScheduleEvents(ALICE.email)).map(e => e.id), [id])
  })
  test('Calculator history', async () => {
    assert.ok(await calculator.createOrAppendCalculation(ALICE.email, 'Loan', { type: 'simple_interest', principal: 1000, rate: 5, time: 2, interest: 100, total_amount: 1100 }))
    const hist = await calculator.getCalculationHistory(ALICE.email)
    assert.equal(hist.length, 1)
    assert.ok(await calculator.updateCalculationHistoryTitle(ALICE.email, hist[0].id, 'Loan 2'))
    assert.ok(await calculator.deleteCalculationEntry(ALICE.email, hist[0].id, hist[0].entries[0].id))
  })
  test('Games scores', async () => {
    await games.saveMemoryGameScore(ALICE.email, 12, 40)
    await games.saveTapGameScore(ALICE.email, 55)
    await games.saveMathGameScore(ALICE.email, 7)
    const s = await games.getGameScores(ALICE.email)
    assert.equal(s?.tapGame?.bestScore, 55)
    assert.equal(s?.mathGame?.bestScore, 7)
  })
  test('Streak visits', async () => {
    assert.equal(await streak.recordVisit(ALICE.email), true)
    assert.ok((await streak.getAllVisitDates(ALICE.email)).length >= 1)
    assert.ok((await streak.getStreakData(ALICE.email)).currentStreak >= 1)
  })
  test('User profile + push token (UDB)', async () => {
    await saveUserToFirestore({ email: ALICE.email, firstName: 'Alice', lastName: 'A', imageUrl: '', clerkUserId: ALICE.id, provider: 'email' })
    await savePushTokenToFirestore(ALICE.email, 'ExponentPushToken[test]')
    const u = (await raw('UDB', ALICE.email)).data()
    assert.equal(u?.clerkUserId, ALICE.id)
    assert.equal(u?.pushToken, 'ExponentPushToken[test]')
  })
  test('Data export (profile download)', async () => {
    const d = await downloadAllUserData(ALICE.email)
    assert.ok(d?.tasks?.length && d?.finance && d?.health && d?.notes?.length)
  })
})

describe('Cross-user protection through the app services', () => {
  test("Alice cannot read Bob's data", async () => {
    assert.deepEqual(await tasks.getTasks(BOB.email), [])
    await assert.rejects(raw('Tasks', BOB.email), /permission/i)
    await assert.rejects(raw('finance', BOB.email), /permission/i)
  })
  test("Alice cannot write to Bob's documents", async () => {
    assert.equal(await tasks.addTask(BOB.email, 'injected', 'x'), null)
    assert.equal(await finance.addTransaction(BOB.email, 'expense', 1, 'x', '', today), false)
    await assert.rejects(setDoc(doc(db, 'Tasks', BOB.email), { tasks: [] }), /permission/i)
    await env.withSecurityRulesDisabled(async (ctx) => {
      const bobTasks = (await getDoc(doc(ctx.firestore() as any, 'Tasks', BOB.email))).data()
      assert.deepEqual(bobTasks?.tasks.map((t: any) => t.id), ['bob1'])
    })
  })
})

describe('AI assistant: own data only, minimal data to Groq', () => {
  const aliceToken = () => fx.clerkToken(ALICE.id)

  test('app → Worker → Groq: own data only, Groq key only server-side', async () => {
    fx.groq.calls.length = 0
    fx.groq.handler = () => new Response(JSON.stringify({ choices: [{ message: { content: 'You have 1 pending task.' } }] }), { status: 200 })
    const history = [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello! How can I help?' },
    ]
    const r = await getAIReply('How many tasks are pending?', ALICE.email, history, aliceToken)
    assert.deepEqual(r, { text: 'You have 1 pending task.', ok: true })
    assert.equal(fx.groq.calls.length, 1)
    const { auth: groqAuth, body } = fx.groq.calls[0]
    assert.equal(groqAuth, `Bearer ${fx.env.GROQ_API_KEY}`) // key added by the Worker
    const prompt: string = body.messages[0].content
    assert.equal(body.messages[0].role, 'system')
    assert.match(prompt, /Keep me/)              // own task title is used
    assert.match(prompt, /balance=₹3800/)        // own finance data
    assert.match(prompt, /Morning run/)          // active fitness plan
    assert.match(prompt, /1 unpaid, total ₹300/) // debts as amounts only
    for (const leaked of [ALICE.email, 'Charlie Lender', 'Secret note title', 'Sensitive condition', 'Bob private task', '999']) {
      assert.ok(!prompt.includes(leaked), `prompt must not contain: ${leaked}`)
    }
    // conversation history preserved, user message last
    assert.deepEqual(body.messages.slice(1).map((m: any) => m.role), ['user', 'assistant', 'user'])
    assert.equal(body.messages.at(-1).content, 'How many tasks are pending?')
    assert.equal(body.model, 'openai/gpt-oss-20b')
  })

  test("another user's email is refused before anything is sent", async () => {
    fx.groq.calls.length = 0
    const blocked = await getAIReply("What are Bob's tasks?", BOB.email, [], aliceToken)
    assert.equal(blocked.ok, false)
    assert.equal(fx.groq.calls.length, 0)
  })

  test('no Clerk session → AI refused; expired Clerk token → Worker rejects (401)', async () => {
    fx.groq.calls.length = 0
    assert.equal((await getAIReply('hi', ALICE.email, [], async () => null)).ok, false)
    const expired = await getAIReply('hi', ALICE.email, [], () => fx.clerkToken(ALICE.id, { exp: Math.floor(Date.now() / 1000) - 120 }))
    assert.deepEqual(expired, { text: 'Please sign in again to use the AI assistant.', ok: false })
    assert.equal((await getAIReply('hi', ALICE.email, [])).ok, false) // no getToken at all
    assert.equal(fx.groq.calls.length, 0)
  })

  test('Worker/Groq failures map to the same friendly chat messages', async () => {
    const cases: Array<[() => Response, RegExp]> = [
      [() => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }), /too many requests.*in 7s/],
      [() => new Response(JSON.stringify({ error: { code: 'invalid_api_key' } }), { status: 401 }), /temporarily unavailable/],
      [() => new Response(JSON.stringify({ error: { code: 'model_not_found' } }), { status: 404 }), /temporarily unavailable/],
      [() => new Response('{}', { status: 500 }), /having trouble/],
      [() => new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), { status: 200 }), /couldn't put together/],
    ]
    for (const [handler, expected] of cases) {
      fx.groq.handler = handler
      const r = await getAIReply('hi', ALICE.email, [], aliceToken)
      assert.equal(r.ok, false)
      assert.match(r.text, expected)
    }
    fx.groq.handler = () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
  })

  test('over-long message is rejected client-side without a request', async () => {
    fx.groq.calls.length = 0
    const r = await getAIReply('x'.repeat(1001), ALICE.email, [], aliceToken)
    assert.match(r.text, /too long/)
    assert.equal(fx.groq.calls.length, 0)
  })
})

describe('Session lifecycle', () => {
  test('logout: Firebase session ends and data is no longer reachable', async () => {
    await signOutOfFirebase()
    assert.equal(auth.currentUser, null)
    await assert.rejects(raw('Tasks', ALICE.email), /permission/i)
    assert.equal((await getAIReply('hi', ALICE.email, [], () => fx.clerkToken(ALICE.id))).ok, false)
  })
  test('login again restores access to existing data (nothing lost)', async () => {
    await signIn(ALICE)
    assert.equal((await tasks.getTasks(ALICE.email))[0].title, 'Keep me')
  })
  test('account switch: Bob replaces Alice, Alice data no longer reachable', async () => {
    const user = await signIn(BOB)
    assert.equal(user.uid, BOB.id)
    await assert.rejects(raw('Tasks', ALICE.email), /permission/i)
    assert.equal((await tasks.getTasks(BOB.email))[0].id, 'bob1')
  })
  test("account switch: Alice's cached docs are not served to Bob while offline", async () => {
    await disableNetwork(db)
    let leaked = false
    try {
      const snap = await getDoc(doc(db, 'Tasks', ALICE.email))
      leaked = snap.exists()
    } catch { /* unavailable offline = no leak */ }
    await enableNetwork(db)
    assert.equal(leaked, false, "previous user's cached data must not be readable after an account switch")
  })
  test('Firebase session lost, then a different user signs in → cache still cleared', async () => {
    await signIn(ALICE)
    assert.ok((await raw('Tasks', ALICE.email)).exists()) // Alice's doc now cached
    await signOut(auth)                                     // session lost (not a normal logout)
    await signIn(BOB)
    await disableNetwork(db)
    let leaked = false
    try { leaked = (await getDoc(doc(db, 'Tasks', ALICE.email))).exists() } catch { /* no cache */ }
    await enableNetwork(db)
    assert.equal(leaked, false)
  })
  test('concurrent sign-in / sign-out calls run in order (no interleaving)', async () => {
    const results = await Promise.allSettled([signIn(ALICE), signIn(BOB), signOutOfFirebase(), signIn(ALICE)])
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'])
    assert.equal(auth.currentUser?.uid, ALICE.id) // last call wins
    assert.equal((await tasks.getTasks(ALICE.email))[0].title, 'Keep me')
    await assert.rejects(raw('Tasks', BOB.email), /permission/i)
  })
  test('app restart: no Firebase session is persisted on the device', async () => {
    const fresh = initializeAuth(initializeApp({ projectId: 'demo-pocketcare', apiKey: 'demo-api-key' }, 'restart-sim'), { persistence: inMemoryPersistence })
    assert.equal(fresh.currentUser, null)
  })
  test('expired Clerk session: exchange fails (retryable), no Firebase session created', async () => {
    await signOutOfFirebase()
    await assert.rejects(
      signInToFirebase(ALICE.id, () => fx.clerkToken(ALICE.id, { exp: Math.floor(Date.now() / 1000) - 120 })),
      (e: any) => e instanceof FirebaseExchangeError && e.retryable && /401/.test(e.message)
    )
    assert.equal(auth.currentUser, null)
  })
  test('account disabled in Clerk: exchange fails permanently', async () => {
    clerkUsers.set('user_banned2', { id: 'user_banned2', banned: true, email_addresses: [{ email_address: 'b2@example.com', verification: { status: 'verified' } }] })
    await assert.rejects(
      signInToFirebase('user_banned2', () => fx.clerkToken('user_banned2')),
      (e: any) => e instanceof FirebaseExchangeError && e.retryable === false
    )
  })
  test('no Clerk token available: exchange fails cleanly', async () => {
    await assert.rejects(signInToFirebase(ALICE.id, async () => null), FirebaseExchangeError)
  })
  test('token server unreachable: retryable network error', async () => {
    await new Promise(r => server.close(r))
    await assert.rejects(
      signIn(ALICE),
      (e: any) => e instanceof FirebaseExchangeError && e.retryable && /network/i.test(e.message)
    )
    server = await startWorkerServer(fx.env, fx.deps, 8787)
    assert.equal((await signIn(ALICE)).uid, ALICE.id)
  })
})
