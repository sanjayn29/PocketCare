// Minimal react-native stub for node tests: only AppState is used by the provider.
type Listener = (state: string) => void
const listeners = new Set<Listener>()

export const AppState = {
  currentState: 'active',
  addEventListener(_type: 'change', l: Listener) {
    listeners.add(l)
    return { remove: () => { listeners.delete(l) } }
  },
}

/** Test helper: simulate the app returning to the foreground. */
export function __emitAppState(state: string) {
  AppState.currentState = state
  listeners.forEach(l => l(state))
}
