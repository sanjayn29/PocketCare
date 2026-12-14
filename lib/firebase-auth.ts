import { auth, resetFirestore } from '@/firebaseConfig'
import { API_URL } from '@/lib/api-config'
import { signInWithCustomToken, signOut, type User } from 'firebase/auth'

/**
 * Clerk → Firebase session bridge.
 *
 * Exchanges the current Clerk session token for a Firebase custom token
 * (minted by server/firebase-token-worker) and signs in to Firebase Auth,
 * so Firestore security rules can identify the user.
 *
 * Tokens are never logged.
 */

const EXCHANGE_TIMEOUT_MS = 15000

export class FirebaseExchangeError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message)
    this.name = 'FirebaseExchangeError'
  }
}

// Sign-in / sign-out run strictly one at a time, so concurrent callers
// (e.g. an account switch racing an auth-state event) can never interleave
// sign-outs, cache resets and sign-ins.
let queue: Promise<unknown> = Promise.resolve()
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

/**
 * Signs in to Firebase as the given Clerk user.
 * @param clerkUserId   Clerk user ID (becomes the Firebase uid)
 * @param getClerkToken Clerk's getToken() — returns a fresh session JWT
 */
export function signInToFirebase(
  clerkUserId: string,
  getClerkToken: () => Promise<string | null>
): Promise<User> {
  return serialized(() => signInNow(clerkUserId, getClerkToken))
}

async function signInNow(
  clerkUserId: string,
  getClerkToken: () => Promise<string | null>
): Promise<User> {
  // Already signed in as this user — nothing to do.
  if (auth.currentUser?.uid === clerkUserId) return auth.currentUser

  // Signed in as someone else (account switch) — drop that session first.
  if (auth.currentUser) await signOut(auth)

  // A different user than last time: discard every cached document first.
  if (lastUid !== null && lastUid !== clerkUserId) await clearCachedUserData()

  if (!API_URL) {
    throw new FirebaseExchangeError('EXPO_PUBLIC_POCKETCARE_API_URL is not set', false)
  }

  const sessionToken = await getClerkToken()
  if (!sessionToken) throw new FirebaseExchangeError('No Clerk session token', true)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS)
  let response: Response
  try {
    response = await fetch(`${API_URL}/token`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken}` },
      signal: controller.signal,
    })
  } catch (e: any) {
    throw new FirebaseExchangeError(
      e?.name === 'AbortError' ? 'Token exchange timed out' : 'Token exchange network error',
      true
    )
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    let code = ''
    try { code = (await response.json())?.error ?? '' } catch {}
    // 5xx / 429 are transient; 401/403 mean the session/account isn't valid.
    const retryable = response.status >= 500 || response.status === 429 || response.status === 401
    throw new FirebaseExchangeError(`Token exchange failed: status=${response.status} ${code}`.trim(), retryable)
  }

  const { token } = (await response.json()) as { token?: string }
  if (!token) throw new FirebaseExchangeError('Token exchange returned no token', true)

  const credential = await signInWithCustomToken(auth, token)
  if (credential.user.uid !== clerkUserId) {
    await signOut(auth)
    await clearCachedUserData()
    throw new FirebaseExchangeError('Firebase uid does not match Clerk user', false)
  }
  lastUid = credential.user.uid
  return credential.user
}

/**
 * Signs out of Firebase (called whenever Clerk signs out or the session
 * expires) and discards all cached Firestore documents of that user.
 */
export function signOutOfFirebase(): Promise<void> {
  return serialized(async () => {
    if (auth.currentUser) await signOut(auth)
    if (lastUid !== null) await clearCachedUserData()
  })
}

// Last Firebase uid that signed in on this device (this app run).
let lastUid: string | null = null

async function clearCachedUserData(): Promise<void> {
  try {
    await resetFirestore()
  } catch (e: any) {
    console.warn('Could not reset Firestore cache:', e?.message ?? 'unknown')
  }
  lastUid = null
}

/**
 * Returns true if `email` is one of the verified emails in the signed-in
 * Firebase user's token — i.e. the caller is allowed to read that data.
 */
export async function isEmailOwnedByCurrentUser(email: string | undefined): Promise<boolean> {
  const user = auth.currentUser
  if (!user || !email) return false
  try {
    const { claims } = await user.getIdTokenResult()
    return Array.isArray(claims.emails) && (claims.emails as unknown[]).includes(email)
  } catch {
    return false
  }
}
