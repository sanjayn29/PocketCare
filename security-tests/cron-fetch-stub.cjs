// Preloaded (--require) into scripts/send-cron-notifications.js during tests.
// Captures Expo push requests instead of sending them, and blocks every other
// external request, so tests can never notify real users.
const fs = require('fs')
const capture = process.env.CRON_CAPTURE_FILE
const realFetch = globalThis.fetch

globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  if (u.startsWith('https://exp.host/')) {
    const chunk = JSON.parse(init.body)
    fs.appendFileSync(capture, JSON.stringify(chunk) + '\n')
    return new Response(JSON.stringify({ data: chunk.map(() => ({ status: 'ok', id: 'test-ticket' })) }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return realFetch(url, init)
  throw new Error(`Blocked external request during test: ${u}`)
}
