// Emulator-only replacement for firebaseConfig.ts (wired in by build.mjs).
// Mirrors the real config: in-memory auth, Firestore as a live binding that
// resetFirestore() replaces (same implementation as firebaseConfig.ts).
import { initializeApp } from 'firebase/app'
import { connectAuthEmulator, inMemoryPersistence, initializeAuth } from 'firebase/auth'
import {
  clearIndexedDbPersistence, connectFirestoreEmulator, initializeFirestore, terminate, type Firestore,
} from 'firebase/firestore'

export const PROJECT_ID = 'demo-pocketcare'

const app = initializeApp({ projectId: PROJECT_ID, apiKey: 'demo-api-key', appId: 'demo-app' }, 'app-under-test')

export const auth = initializeAuth(app, { persistence: inMemoryPersistence })
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true })

const createFirestore = (): Firestore => {
  const f = initializeFirestore(app, {})
  connectFirestoreEmulator(f, '127.0.0.1', 8080)
  return f
}

export let db: Firestore = createFirestore()

export async function resetFirestore(): Promise<void> {
  const old = db
  await terminate(old)
  await clearIndexedDbPersistence(old).catch(() => {})
  db = createFirestore()
}

export const storage = {}
export default app
