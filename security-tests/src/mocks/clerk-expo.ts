// Controllable stand-in for @clerk/expo's useAuth (wired in by build.mjs).
import { useSyncExternalStore } from 'react'

type AuthState = {
  isLoaded: boolean
  isSignedIn: boolean
  userId: string | null
  getToken: () => Promise<string | null>
}

let state: AuthState = { isLoaded: false, isSignedIn: false, userId: null, getToken: async () => null }
const listeners = new Set<() => void>()

export function __setClerkAuth(patch: Partial<AuthState>) {
  state = { ...state, ...patch }
  listeners.forEach(l => l())
}

export function useAuth() {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l) } },
    () => state
  )
}

export function useUser() {
  return { user: null }
}
