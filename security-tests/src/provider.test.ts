// Tests the REAL React provider (context/FirebaseAuthContext.tsx) with
// react-test-renderer: Clerk state changes → Firebase session, through the
// real token-exchange Worker and the Auth/Firestore emulators.
import './setup-env'
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import React, { act } from 'react'
import TestRenderer, { type ReactTestRenderer } from 'react-test-renderer'
import { signOut } from 'firebase/auth'
import { doc, getDoc, terminate } from 'firebase/firestore'
import { auth, db } from './test-firebase-config'
import { FirebaseAuthProvider, useFirebaseAuth } from '../../context/FirebaseAuthContext'
import { __setClerkAuth } from './mocks/clerk-expo'
import { __emitAppState } from './mocks/react-native'
import { ALICE, BOB, clerkUsers, makeFixtures, startWorkerServer } from './helpers'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

let fx: Awaited<ReturnType<typeof makeFixtures>>
let server: Server | null = null
let renderer: ReactTestRenderer | null = null
let status = 'unset'
const seen: string[] = []

function Probe() {
  status = useFirebaseAuth().status
  if (seen.at(-1) !== status) seen.push(status)
  return null
}

const mount = async () => {
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(FirebaseAuthProvider, null, React.createElement(Probe)))
  })
}
const unmount = async () => { await act(async () => { renderer?.unmount() }); renderer = null }

/** Let effects / async work run inside act until `cond` holds. */
async function waitFor(cond: () => boolean, timeoutMs = 8000, label = 'condition') {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`Timed out waiting for ${label} (status=${status}, seen=${seen.join('>')})`)
    await act(async () => { await new Promise(r => setTimeout(r, 50)) })
  }
}

const signedInAs = (u: { id: string }) =>
  __setClerkAuth({ isLoaded: true, isSignedIn: true, userId: u.id, getToken: () => fx.clerkToken(u.id) })

before(async () => {
  fx = await makeFixtures()
  server = await startWorkerServer(fx.env, fx.deps, 8787)
  await signOut(auth).catch(() => {})
})
after(async () => {
  await unmount()
  await signOut(auth).catch(() => {})
  if (server) await new Promise(r => server!.close(r))
  await terminate(db)
})

describe('FirebaseAuthProvider (real component)', () => {
  test('Clerk still loading → status "loading", no Firebase session', async () => {
    __setClerkAuth({ isLoaded: false, isSignedIn: false, userId: null })
    await mount()
    assert.equal(status, 'loading')
    assert.equal(auth.currentUser, null)
  })

  test('Clerk loaded, signed out → "signed-out"', async () => {
    await act(async () => __setClerkAuth({ isLoaded: true, isSignedIn: false, userId: null }))
    await waitFor(() => status === 'signed-out', 3000, 'signed-out')
  })

  test('login → "ready" as the Clerk user; own data readable, others not', async () => {
    await act(async () => signedInAs(ALICE))
    await waitFor(() => status === 'ready', 8000, 'ready')
    assert.equal(auth.currentUser?.uid, ALICE.id)
    await getDoc(doc(db, 'Tasks', ALICE.email)) // allowed (may not exist)
    await assert.rejects(getDoc(doc(db, 'Tasks', BOB.email)), /permission/i)
  })

  test('Firebase session lost while Clerk signed in → re-established automatically', async () => {
    await act(async () => { await signOut(auth) })
    await waitFor(() => auth.currentUser?.uid === ALICE.id && status === 'ready', 8000, 're-sign-in')
  })

  test('account switch → old session dropped, new user active', async () => {
    await act(async () => signedInAs(BOB))
    await waitFor(() => auth.currentUser?.uid === BOB.id && status === 'ready', 8000, 'switch to Bob')
    await assert.rejects(getDoc(doc(db, 'Tasks', ALICE.email)), /permission/i)
  })

  test('logout / Clerk session expired → "signed-out" and Firebase signed out', async () => {
    await act(async () => __setClerkAuth({ isSignedIn: false, userId: null, getToken: async () => null }))
    await waitFor(() => status === 'signed-out' && auth.currentUser === null, 5000, 'signed-out')
    await assert.rejects(getDoc(doc(db, 'Tasks', BOB.email)), /permission/i)
  })

  test('app restart → session rebuilt from the persisted Clerk session', async () => {
    await unmount()
    await signOut(auth).catch(() => {}) // new process: in-memory Firebase session is gone
    signedInAs(ALICE)                   // Clerk session restored from secure storage
    seen.length = 0
    await mount()
    await waitFor(() => status === 'ready' && auth.currentUser?.uid === ALICE.id, 8000, 'ready after restart')
    assert.equal(seen[0], 'loading')
  })

  test('permanent failure (account disabled) → "error" without long retries', async () => {
    clerkUsers.set('user_banned_p', { id: 'user_banned_p', banned: true, email_addresses: [{ email_address: 'bp@example.com', verification: { status: 'verified' } }] })
    const t0 = Date.now()
    await act(async () => signedInAs({ id: 'user_banned_p' }))
    await waitFor(() => status === 'error', 5000, 'error')
    assert.ok(Date.now() - t0 < 4000, 'non-retryable errors must not wait for retries')
    assert.equal(auth.currentUser, null)
  })

  test('API unreachable → retries then "error"; recovers when the app returns to foreground', async () => {
    await new Promise(r => server!.close(r)); server = null
    await act(async () => __setClerkAuth({ isSignedIn: false, userId: null }))
    await waitFor(() => status === 'signed-out', 3000, 'reset')
    await act(async () => signedInAs(ALICE))
    await waitFor(() => status === 'error', 20000, 'error after retries')
    assert.equal(auth.currentUser, null)

    server = await startWorkerServer(fx.env, fx.deps, 8787)
    await act(async () => __emitAppState('active'))
    await waitFor(() => status === 'ready' && auth.currentUser?.uid === ALICE.id, 8000, 'recovery')
  })
})
