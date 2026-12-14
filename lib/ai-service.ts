
import { db } from '@/firebaseConfig'
import { API_URL, isApiConfigured } from '@/lib/api-config'
import { isEmailOwnedByCurrentUser } from '@/lib/firebase-auth'
import { doc, getDoc } from 'firebase/firestore'

// Trim free-text values before they are sent to the AI provider.
const clip = (v: unknown, max = 60) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

// The AI provider (Groq) is called only by the PocketCare API Worker
// (server/firebase-token-worker, POST /ai/chat). No AI API key exists in the app.
const AI_TIMEOUT_MS = 30000
const MAX_MESSAGE_CHARS = 1000
const MAX_CONTEXT_CHARS = 4000

// Worker error code → the same user-facing messages the chat used before.
const describeAiError = (status: number, code: string, retryAfter: string | null): string => {
  console.warn(`AI request failed: status=${status}${code ? ` code=${code}` : ''}`)
  if (code === 'rate_limited' || code === 'ai_busy' || status === 429) {
    const s = Number(retryAfter)
    const wait = Number.isFinite(s) && s > 0 ? ` in ${Math.ceil(s)}s` : ' in a moment'
    return `I'm getting too many requests right now 😅 Please try again${wait}.`
  }
  if (status === 401 || code === 'invalid_session' || code === 'missing_token') {
    return 'Please sign in again to use the AI assistant.'
  }
  if (code === 'message_too_long') return `Your message is too long (max ${MAX_MESSAGE_CHARS} characters).`
  if (code === 'ai_timeout' || status === 504) {
    return 'The AI took too long to respond. Please check your connection and try again.'
  }
  if (code === 'empty_reply') return "I couldn't put together an answer. Please try rephrasing."
  if (code === 'ai_unavailable' || code === 'server_misconfigured' || status === 503) {
    return 'The AI assistant is temporarily unavailable. Please try again later.'
  }
  if (status >= 500) return 'The AI service is having trouble right now. Please try again shortly.'
  return 'Something went wrong. Please try again.'
}


/**
 * Fetches ALL user data from every Firestore collection using CORRECT paths.
 * Each service uses a single doc keyed by email with a sub-array inside.
 */
const getUserContext = async (email: string): Promise<string> => {
  const parts: string[] = []

  // ── Tasks → collection: 'Tasks', doc: email, field: tasks[] ─────────────
  try {
    const snap = await getDoc(doc(db, 'Tasks', email))
    if (snap.exists()) {
      const tasks: any[] = snap.data().tasks || []
      const pending = tasks
        .filter(t => t.status !== 'completed')
        .slice(0, 8)
        .map(t => `${clip(t.title)}(${t.priority},due:${t.due_date || 'none'})`)
      const done = tasks.filter(t => t.status === 'completed').length
      parts.push(`TASKS: pending=${pending.length}[${pending.join(', ')}] completed=${done}`)
    }
  } catch {}

  // ── Goals → collection: 'Goals', doc: email, field: goals[] ─────────────
  try {
    const snap = await getDoc(doc(db, 'Goals', email))
    if (snap.exists()) {
      const goals: any[] = snap.data().goals || []
      const active = goals
        .filter(g => g.status === 'active')
        .slice(0, 5)
        .map(g => `${clip(g.title)}(${g.current_value}/${g.target_value} ${clip(g.unit, 15)}, ${clip(g.category, 20)})`)
      const achieved = goals.filter(g => g.status === 'achieved').length
      parts.push(`GOALS: active=${active.length}[${active.join(', ')}] achieved=${achieved}`)
    }
  } catch {}

  // ── Finance → collection: 'finance', doc: email ──────────────────────────
  try {
    const snap = await getDoc(doc(db, 'finance', email))
    if (snap.exists()) {
      const data = snap.data()
      const txs: any[] = data.transactions || []
      const debts: any[] = data.debts || []
      const fGoals: any[] = data.goals || []

      const income = txs.filter(t => t.type === 'income').reduce((s, t) => s + Number(t.amount), 0)
      const expense = txs.filter(t => t.type === 'expense').reduce((s, t) => s + Number(t.amount), 0)
      const balance = income - expense
      const recentTxs = txs
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 4)
        .map(t => `${t.type}:₹${t.amount}(${clip(t.category, 20)})`)

      // Debts: amounts only — the other person's name is not shared with the AI provider.
      const unpaidDebts = debts.filter(d => !d.given_back)
      const unpaidTotal = unpaidDebts.reduce((s, d) => s + Number(d.amount || 0), 0)
      const unpaid = unpaidDebts.length
        ? [`${unpaidDebts.length} unpaid, total ₹${unpaidTotal.toFixed(0)}`]
        : []

      const savingsGoals = fGoals
        .slice(0, 3)
        .map(g => `${clip(g.title)}:₹${g.current_amount}/₹${g.target_amount}`)

      parts.push(`FINANCE: income=₹${income.toFixed(0)}, expense=₹${expense.toFixed(0)}, balance=₹${balance.toFixed(0)}`)
      parts.push(`RECENT_TXS: ${recentTxs.join(', ') || 'none'}`)
      if (unpaid.length) parts.push(`DEBTS_UNPAID: ${unpaid.join(', ')}`)
      if (savingsGoals.length) parts.push(`SAVING_GOALS: ${savingsGoals.join(', ')}`)
    }
  } catch {}

  // ── Health → collection: 'health', doc: email ────────────────────────────
  try {
    const snap = await getDoc(doc(db, 'health', email))
    if (snap.exists()) {
      // Matches the real health schema (food_diet / fitness plans).
      // Medical records are sensitive and are never sent to the AI provider.
      const h = snap.data()
      const todayStr = new Date().toISOString().slice(0, 10)
      const activePlans = (list: any[] = []) => list
        .filter(p => (!p.start_date || p.start_date <= todayStr) && (!p.end_date || p.end_date >= todayStr))
        .slice(0, 3)
        .map(p => `${clip(p.name, 40)}(${(p.completed_dates || []).includes(todayStr) ? 'done today' : 'not done today'})`)
      const diet = activePlans(h.food_diet)
      const fitness = activePlans(h.fitness)
      parts.push(`HEALTH: active_diet_plans=[${diet.join(', ')}], active_fitness_plans=[${fitness.join(', ')}]`)
    }
  } catch {}

  // ── Notes → collection: 'Notes', doc: email, field: notes[] ─────────────
  try {
    const snap = await getDoc(doc(db, 'Notes', email))
    if (snap.exists()) {
      // Notes are private free text: only the count is shared.
      const notes: any[] = snap.data().notes || []
      if (notes.length) parts.push(`NOTES: ${notes.length} total`)
    }
  } catch {}

  // ── Schedule → collection: 'schedules', doc: email, field: events[] ──────
  try {
    const snap = await getDoc(doc(db, 'schedules', email))
    if (snap.exists()) {
      const events: any[] = snap.data().events || []
      const todayStr = (() => {
        const n = new Date()
        return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,'0')}-${String(n.getDate()).padStart(2,'0')}`
      })()
      const upcoming = events
        .filter(e => e.date >= todayStr && e.status === 'Upcoming')
        .slice(0, 5)
        .map(e => `${clip(e.title)}(${e.date} ${e.startTime}, ${e.priority})`)
      if (upcoming.length) parts.push(`SCHEDULE_UPCOMING: ${upcoming.join(', ')}`)
    }
  } catch {}

  // ── Placement → collection: 'Placements', doc: email, field: placements[] ─
  try {
    const snap = await getDoc(doc(db, 'Placements', email))
    if (snap.exists()) {
      const placements: any[] = snap.data().placements || []
      const list = placements
        .slice(0, 6)
        .map(p => {
          const rounds = (p.rounds || []).length
          const cleared = (p.rounds || []).filter((r: any) => r.result === 'success').length
          return `${clip(p.company_name, 40)}(status:${p.status},company:${p.company_status || 'N/A'},rounds:${cleared}/${rounds})`
        })
      const offers = placements.filter(p => p.status === 'offer').length
      const rejected = placements.filter(p => p.status === 'rejected').length
      parts.push(`PLACEMENTS(${placements.length} total, ${offers} offers, ${rejected} rejected): ${list.join(', ')}`)
    }
  } catch {}

  // ── Skills → collection: 'Skills', doc: email, field: skills[] ──────────
  try {
    const snap = await getDoc(doc(db, 'Skills', email))
    if (snap.exists()) {
      const skills: any[] = snap.data().skills || []
      const list = skills
        .slice(0, 6)
        .map(s => {
          const done = (s.progress || []).filter((t: any) => t.completed).length
          const total = (s.progress || []).length
          return `${clip(s.name, 40)}(${s.level},${done}/${total} tasks)`
        })
      if (list.length) parts.push(`SKILLS: ${list.join(', ')}`)
    }
  } catch {}

  return parts.length ? parts.join('\n') : 'No data available yet.'
}

export type ChatHistoryItem = { role: string; content: string }
export type AIResult = { text: string; ok: boolean }
export type GetClerkToken = () => Promise<string | null>

/** Keeps only real user/assistant turns with content, most recent 10. */
const sanitizeHistory = (history: ChatHistoryItem[]): ChatHistoryItem[] =>
  history
    .filter(m => (m.role === 'user' || m.role === 'assistant') && m.content?.trim())
    .slice(-10)
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }))

/**
 * Gets AI response — short, data-accurate, concise replies only.
 * `ok` is false when the text is an error/status message (so callers can
 * keep it out of the conversation history sent back to the model).
 *
 * @param getClerkToken Clerk's getToken(): a fresh session token proves the
 *                      user's identity to the API Worker on every request.
 */
export const getAIReply = async (
  userMessage: string,
  email: string | undefined,
  conversationHistory: ChatHistoryItem[] = [],
  getClerkToken?: GetClerkToken
): Promise<AIResult> => {
  const fail = (text: string): AIResult => ({ text, ok: false })

  if (!email || !getClerkToken) return fail('Please log in to use the AI assistant.')
  if (!isApiConfigured()) {
    console.warn('AI not configured: set EXPO_PUBLIC_POCKETCARE_API_URL and restart Expo.')
    return fail('AI is not configured yet.')
  }

  // Only the signed-in user's own data may be loaded (Firestore rules enforce
  // this too; checking here avoids sending anything for a mismatched email).
  if (!(await isEmailOwnedByCurrentUser(email))) {
    console.warn('AI request blocked: no authenticated Firebase session for this user')
    return fail('Please sign in again to use the AI assistant.')
  }

  const message = userMessage.trim()
  if (!message) return fail('Please type a message.')
  if (message.length > MAX_MESSAGE_CHARS) return fail(`Your message is too long (max ${MAX_MESSAGE_CHARS} characters).`)

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  try {
    const context = (await getUserContext(email)).slice(0, MAX_CONTEXT_CHARS)
    const sessionToken = await getClerkToken()
    if (!sessionToken) return fail('Please sign in again to use the AI assistant.')

    // Timeout covers only the AI call, not the Firestore reads above.
    const controller = new AbortController()
    timeoutId = setTimeout(() => controller.abort(), AI_TIMEOUT_MS)

    const response = await fetch(`${API_URL}/ai/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessionToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, history: sanitizeHistory(conversationHistory), context }),
      signal: controller.signal,
    })

    if (!response.ok) {
      let code = ''
      try { code = (await response.json())?.error ?? '' } catch {}
      return fail(describeAiError(response.status, code, response.headers.get('retry-after')))
    }

    const data = await response.json()
    const text = typeof data?.reply === 'string' ? data.reply.trim() : ''
    if (!text) return fail("I couldn't put together an answer. Please try rephrasing.")
    return { text, ok: true }
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      console.warn('AI request timed out')
      return fail('The AI took too long to respond. Please check your connection and try again.')
    }
    if (error instanceof TypeError || /network/i.test(error?.message ?? '')) {
      console.warn('AI network error:', error?.message)
      return fail("I can't reach the AI service. Please check your internet connection.")
    }
    console.warn('AI error:', error?.message ?? 'unknown')
    return fail('Sorry, I encountered an error. Please try again.')
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

/** Backwards-compatible wrapper: returns only the reply text. */
export const getAIResponse = async (
  userMessage: string,
  email: string | undefined,
  conversationHistory: ChatHistoryItem[] = [],
  getClerkToken?: GetClerkToken
): Promise<string> => (await getAIReply(userMessage, email, conversationHistory, getClerkToken)).text
