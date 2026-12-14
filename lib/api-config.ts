/**
 * Base URL of the PocketCare API Worker (server/firebase-token-worker):
 *   POST /token    Clerk → Firebase session exchange
 *   POST /ai/chat  AI assistant (Groq proxy)
 * Public, non-secret value. No API keys belong in EXPO_PUBLIC_* variables.
 */
export const API_URL = (process.env.EXPO_PUBLIC_POCKETCARE_API_URL?.trim() ?? '').replace(/\/$/, '')

export const isApiConfigured = () => API_URL.length > 0
