// Scheduled notifications (scripts/send-cron-notifications.js) against the
// Firestore emulator, with Expo push delivery captured (never sent).
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing'
import { doc, setDoc } from 'firebase/firestore'
import { exportPKCS8, generateKeyPair } from 'jose'

const here = process.cwd() // security-tests
const root = path.resolve(here, '..')
const SCRIPT = path.join(root, 'scripts', 'send-cron-notifications.js')
const STUB = path.join(here, 'cron-fetch-stub.cjs')
const CAPTURE = path.join(here, '.out', 'cron-capture.jsonl')
const ADMIN_V13 = path.join(here, 'cron-admin-v13', 'node_modules') // = version pinned in the workflow
const ADMIN_V14 = path.join(here, 'node_modules')
const OLD_V13 = path.join(here, 'cron-admin-v13', 'old-cron.js')
const OLD_V14 = path.join(here, '.out', 'old-cron.cjs') // .cjs: this package is ESM

let env: RulesTestEnvironment
let serviceAccountJson = ''

// Same date logic as the script (IST)
const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)

function run(script: string, mode: string, nodePath: string) {
  writeFileSync(CAPTURE, '')
  const r = spawnSync(process.execPath, ['--require', STUB, script, mode], {
    env: {
      ...process.env,
      NODE_PATH: nodePath,
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      FIREBASE_PROJECT_ID: 'demo-pocketcare',
      FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
      EXPO_PUSH_ACCESS_TOKEN: '',
      CRON_CAPTURE_FILE: CAPTURE,
    },
    encoding: 'utf8',
    timeout: 60000,
  })
  const messages = readFileSync(CAPTURE, 'utf8').split('\n').filter(Boolean).flatMap(l => JSON.parse(l))
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), messages }
}

before(async () => {
  const { privateKey } = await generateKeyPair('RS256', { extractable: true })
  serviceAccountJson = JSON.stringify({
    type: 'service_account', project_id: 'demo-pocketcare', private_key_id: 'test',
    private_key: await exportPKCS8(privateKey), client_email: 'cron-test@demo-pocketcare.iam.gserviceaccount.com', client_id: '1',
  })

  env = await initializeTestEnvironment({ projectId: 'demo-pocketcare', firestore: { host: '127.0.0.1', port: 8080 } })
  await env.clearFirestore()
  await env.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore() as any
    const put = (p: string, d: object) => setDoc(doc(db, p), d)
    await put('UDB/alice@example.com', { email: 'alice@example.com', pushToken: 'ExponentPushToken[alice]' })
    await put('UDB/bob@example.com', { email: 'bob@example.com', pushToken: 'ExponentPushToken[bob]' })
    await put('UDB/carol@example.com', { email: 'carol@example.com' }) // no push token
    await put('Goals/alice@example.com', { goals: [
      { id: 'g1', title: 'Finish course', status: 'active', deadline: todayIST },
      { id: 'g2', title: 'Done goal', status: 'achieved', deadline: todayIST },
      { id: 'g3', title: 'Later', status: 'active', deadline: tomorrow },
    ] })
    await put('Goals/carol@example.com', { goals: [{ id: 'c1', title: 'No token', status: 'active', deadline: todayIST }] })
    await put('Tasks/alice@example.com', { tasks: [
      { id: 't1', title: 'Report', status: 'pending', due_date: todayIST },
      { id: 't2', title: 'Slides', status: 'pending', due_date: todayIST },
      { id: 't3', title: 'Old', status: 'completed', due_date: todayIST },
    ] })
    await put('Tasks/bob@example.com', { tasks: [{ id: 'b1', title: 'Bob task', status: 'pending', due_date: todayIST }] })
    await put('Placements/bob@example.com', { placements: [
      { id: 'p1', company_name: 'Acme', status: 'applied', date: todayIST, rounds: [] },
      { id: 'p2', company_name: 'Nope', status: 'rejected', date: todayIST, rounds: [] },
    ] })
    await put('finance/alice@example.com', { transactions: [], goals: [], debts: [
      { id: 'd1', to_whom: 'Charlie', amount: 300, due_date: todayIST, given_back: false },
      { id: 'd2', to_whom: 'Dana', amount: 100, due_date: todayIST, given_back: true },
    ] })
  })

  // The pre-change script, for a before/after comparison
  const old = execSync('git show HEAD:scripts/send-cron-notifications.js', { cwd: root, encoding: 'utf8' })
  writeFileSync(OLD_V13, old)
  writeFileSync(OLD_V14, old)
})

after(async () => {
  for (const f of [OLD_V13, OLD_V14, CAPTURE]) if (existsSync(f)) rmSync(f)
  await env.clearFirestore()
  await env.cleanup()
})

const EXPECTED: Record<string, number> = { daily: 2, goals: 1, tasks: 2, placements: 1, debts: 1, deadlines: 5, all: 7 }

describe('Scheduled notifications — pinned firebase-admin 13.10.0 (as in the workflow)', () => {
  for (const [mode, count] of Object.entries(EXPECTED)) {
    test(`mode=${mode}: ${count} notification(s), only to valid push tokens`, () => {
      const r = run(SCRIPT, mode, ADMIN_V13)
      assert.equal(r.code, 0, r.out)
      assert.equal(r.messages.length, count, r.out)
      for (const m of r.messages) assert.match(m.to, /^ExponentPushToken\[(alice|bob)\]$/)
      assert.match(r.out, new RegExp(`sent=${count} \\| failed=0`))
    })
  }
  test('content: achieved goals, completed tasks, rejected drives, repaid debts and tokenless users are skipped', () => {
    const titles = run(SCRIPT, 'all', ADMIN_V13).messages.map((m: any) => m.title).join(' | ')
    assert.match(titles, /2 Tasks Due Today/)
    assert.match(titles, /Task Due Today: Bob task/)
    assert.match(titles, /Placement Drive Today: Acme/)
    for (const skipped of ['Done goal', 'Old', 'Nope', 'Dana', 'No token', 'Later']) assert.ok(!titles.includes(skipped), skipped)
  })
  test('invalid mode exits with usage error', () => {
    const r = run(SCRIPT, 'bogus', ADMIN_V13)
    assert.notEqual(r.code, 0)
    assert.match(r.out, /Usage/)
  })
})

describe('Forward compatibility and the original bug', () => {
  test('migrated (modular) script also works on firebase-admin 14', () => {
    const r = run(SCRIPT, 'all', ADMIN_V14)
    assert.equal(r.code, 0, r.out)
    assert.equal(r.messages.length, EXPECTED.all)
  })
  test('original script works on v13 …', () => {
    const r = run(OLD_V13, 'all', ADMIN_V13)
    assert.equal(r.code, 0, r.out)
    assert.equal(r.messages.length, EXPECTED.all)
  })
  test('… but fails on v14 (what the unpinned workflow would install)', () => {
    const r = run(OLD_V14, 'daily', ADMIN_V14)
    assert.notEqual(r.code, 0)
    assert.match(r.out, /Cron push failed: TypeError/) // namespaced admin.credential / admin.firestore are gone in v14
    assert.equal(r.messages.length, 0)
  })
})
