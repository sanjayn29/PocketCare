import { initializeApp, getApps, getApp } from 'firebase/app'
import { getAuth, inMemoryPersistence, initializeAuth, type Auth } from 'firebase/auth'
import {
  clearIndexedDbPersistence,
  getFirestore,
  initializeFirestore,
  terminate,
  type Firestore,
} from 'firebase/firestore'
import { getStorage } from 'firebase/storage'

const firebaseConfig = {
  apiKey: 'AIzaSyDhaES2k1M9ZXqy6u04FO1Xkobs-bOEIA0',
  authDomain: 'pocketcare-personalcare.firebaseapp.com',
  projectId: 'pocketcare-personalcare',
  storageBucket: 'pocketcare-personalcare.firebasestorage.app',
  messagingSenderId: '744023236008',
  appId: '1:744023236008:web:985106624fc8e0e45b919d',
}

// Prevent double initialization (hot reload safe)
const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp()

// Use long polling for React Native compatibility
const createFirestore = (): Firestore => {
  try {
    return initializeFirestore(app, {
      experimentalForceLongPolling: true,
    })
  } catch {
    return getFirestore(app)
  }
}

// `db` is a live binding: importers always see the current instance.
let db: Firestore = createFirestore()

/**
 * Discards the Firestore instance and its in-memory document cache, then
 * starts a fresh one. Called whenever the signed-in user changes or signs out
 * (lib/firebase-auth.ts), so one user's cached documents can never be served
 * to the next user on the same device (e.g. while offline).
 */
export async function resetFirestore(): Promise<void> {
  const old = db
  await terminate(old)
  await clearIndexedDbPersistence(old).catch(() => {})
  db = createFirestore()
}

// Firebase Auth identifies the Clerk user to Firestore security rules.
// In-memory persistence: no Firebase credentials are stored on the device;
// on every app start the session is re-derived from the Clerk session
// (see lib/firebase-auth.ts).
let auth: Auth
try {
  auth = initializeAuth(app, { persistence: inMemoryPersistence })
} catch {
  auth = getAuth(app)
}

export const storage = getStorage(app)
export { auth, db }
export default app