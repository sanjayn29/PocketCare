const { initializeApp, cert, applicationDefault, getApp } = require('firebase-admin/app')
const { getFirestore, Timestamp, GeoPoint, DocumentReference } = require('firebase-admin/firestore')

function initAdmin() {
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    const projectId = process.env.GCLOUD_PROJECT || 'demo-pocketcare'
    initializeApp({ projectId })
    return { db: getFirestore(), projectId }
  }
  let credential
  let projectId
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
    if (typeof sa.private_key === 'string') sa.private_key = sa.private_key.replace(/\\n/g, '\n')
    credential = cert(sa)
    projectId = sa.project_id
  } else {
    credential = applicationDefault()
  }
  initializeApp({ credential, ...(projectId ? { projectId } : {}) })
  return { db: getFirestore(), projectId: getApp().options.projectId || process.env.GCLOUD_PROJECT || 'unknown-project' }
}

// Firestore values ↔ JSON with type tags (Timestamps, GeoPoints, refs, bytes)
function encode(v) {
  if (v === null || typeof v !== 'object') return v
  if (v instanceof Timestamp) return { __t: 'ts', s: v.seconds, n: v.nanoseconds }
  if (v instanceof GeoPoint) return { __t: 'geo', lat: v.latitude, lng: v.longitude }
  if (v instanceof DocumentReference) return { __t: 'ref', p: v.path }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { __t: 'bytes', b64: Buffer.from(v).toString('base64') }
  if (Array.isArray(v)) return v.map(encode)
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, encode(x)]))
}

function decode(v, db) {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(x => decode(x, db))
  switch (v.__t) {
    case 'ts': return new Timestamp(v.s, v.n)
    case 'geo': return new GeoPoint(v.lat, v.lng)
    case 'ref': return db.doc(v.p)
    case 'bytes': return Buffer.from(v.b64, 'base64')
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decode(x, db)]))
}

module.exports = { Timestamp, initAdmin, encode, decode }
