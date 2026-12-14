import { auth } from '@/firebaseConfig'
import { FirebaseExchangeError, signInToFirebase, signOutOfFirebase } from '@/lib/firebase-auth'
import { useAuth } from '@clerk/expo'
import { onAuthStateChanged } from 'firebase/auth'
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

/**
 * Keeps Firebase Auth in sync with Clerk:
 *  - Clerk signed in  → exchange for a Firebase session (uid = Clerk user ID)
 *  - Clerk signed out / session expired → Firebase sign-out
 *  - Account switch   → old Firebase session dropped, new one created
 *  - App restart      → Firebase session is in-memory only, so it is
 *                        re-derived from the persisted Clerk session
 *  - Firebase session lost while Clerk is signed in → re-exchange
 *
 * status:
 *  'loading'    waiting for Clerk / first exchange
 *  'ready'      Firestore requests carry this user's identity
 *  'error'      exchange failed after retries (retried on foreground / timer)
 *  'signed-out' no Clerk session
 */
export type FirebaseAuthStatus = 'loading' | 'ready' | 'error' | 'signed-out'

const FirebaseAuthContext = createContext<{ status: FirebaseAuthStatus }>({ status: 'loading' })

const RETRY_DELAYS_MS = [1000, 3000, 7000]
const BACKGROUND_RETRY_MS = 30000

export function FirebaseAuthProvider({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth()
  const [status, setStatus] = useState<FirebaseAuthStatus>('loading')
  const runId = useRef(0)
  const getTokenRef = useRef(getToken)
  getTokenRef.current = getToken

  const sync = useCallback(async () => {
    const id = ++runId.current
    const stale = () => id !== runId.current

    if (!isLoaded) {
      setStatus('loading')
      return
    }
    if (!isSignedIn || !userId) {
      await signOutOfFirebase().catch(() => {})
      if (!stale()) setStatus('signed-out')
      return
    }
    if (auth.currentUser?.uid === userId) {
      setStatus('ready')
      return
    }

    // New/different user: screens wait (and later remount) instead of
    // showing or requesting data while the session is being switched.
    setStatus('loading')
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        await signInToFirebase(userId, () => getTokenRef.current())
        if (!stale()) setStatus('ready')
        return
      } catch (e) {
        if (stale()) return
        const err = e as FirebaseExchangeError
        console.warn(`Firebase sign-in failed (attempt ${attempt + 1}): ${err?.message ?? 'unknown'}`)
        if (err?.retryable === false || attempt === RETRY_DELAYS_MS.length) break
        await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt]))
        if (stale()) return
      }
    }
    if (!stale()) setStatus('error')
  }, [isLoaded, isSignedIn, userId])

  // React to Clerk session changes (login, logout, expiry, account switch).
  useEffect(() => {
    sync()
  }, [sync])

  // Firebase session lost while still signed in to Clerk → re-establish it.
  // Ignored while the session is being changed on purpose (status 'loading').
  useEffect(() => {
    return onAuthStateChanged(auth, (fbUser) => {
      if (!fbUser && isLoaded && isSignedIn && status === 'ready' && auth.currentUser === null) sync()
    })
  }, [isLoaded, isSignedIn, status, sync])

  // Recover from 'error' when the app returns to the foreground or periodically.
  useEffect(() => {
    if (status !== 'error') return
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') sync() })
    const timer = setInterval(sync, BACKGROUND_RETRY_MS)
    return () => { sub.remove(); clearInterval(timer) }
  }, [status, sync])

  return <FirebaseAuthContext.Provider value={{ status }}>{children}</FirebaseAuthContext.Provider>
}

export const useFirebaseAuth = () => useContext(FirebaseAuthContext)
