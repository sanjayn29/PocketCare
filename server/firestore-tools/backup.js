#!/usr/bin/env node
/**
 * Read-only Firestore backup → local JSON (works on the Spark plan; managed
 * `gcloud firestore export` needs Blaze).
 *
 * Exports every top-level collection and all subcollections (e.g.
 * users/{email}/visits). Timestamps are preserved with type tags so
 * restore.js can write them back exactly.
 *
 * Usage:
 *   FIREBASE_SERVICE_ACCOUNT_JSON="$(cat service-account.json)" node backup.js [outFile]
 *   (or GOOGLE_APPLICATION_CREDENTIALS=path/to/key.json)
 *   Emulator: FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 GCLOUD_PROJECT=demo-pocketcare node backup.js
 *
 * The output contains ALL users' personal data: keep it private, never commit
 * it (backups/ is git-ignored), delete it when no longer needed.
 * Cost: one document read per document (Spark: 50k reads/day free).
 */
const fs = require('fs')
const path = require('path')
const { initAdmin, encode } = require('./common')

async function dumpCollection(colRef) {
  const out = {}
  const snap = await colRef.get()
  for (const d of snap.docs) {
    const entry = { data: encode(d.data()) }
    const subs = await d.ref.listCollections()
    if (subs.length) {
      entry.subcollections = {}
      for (const s of subs) entry.subcollections[s.id] = await dumpCollection(s)
    }
    out[d.id] = entry
  }
  // Documents that only exist as parents of subcollections (e.g. users/{email})
  const refs = await colRef.listDocuments()
  for (const ref of refs) {
    if (out[ref.id]) continue
    const subs = await ref.listCollections()
    if (!subs.length) continue
    const entry = { data: null, subcollections: {} }
    for (const s of subs) entry.subcollections[s.id] = await dumpCollection(s)
    out[ref.id] = entry
  }
  return out
}

const countDocs = (col) => Object.values(col).reduce(
  (n, e) => n + (e.data ? 1 : 0) + Object.values(e.subcollections || {}).reduce((m, s) => m + countDocs(s), 0), 0)

async function main() {
  const { db, projectId } = initAdmin()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outFile = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'backups', `firestore-${projectId}-${stamp}.json`))

  const backup = { meta: { projectId, createdAt: new Date().toISOString(), format: 1 }, collections: {} }
  for (const col of await db.listCollections()) {
    backup.collections[col.id] = await dumpCollection(col)
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(backup))
  const summary = Object.fromEntries(Object.entries(backup.collections).map(([k, v]) => [k, countDocs(v)]))
  console.log('Backup written:', outFile)
  console.log('Documents per collection:', summary)
}

main().catch((e) => { console.error('Backup failed:', e.message); process.exit(1) })
