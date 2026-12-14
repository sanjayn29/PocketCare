#!/usr/bin/env node
/**
 * Restore a backup made by backup.js.
 *
 * SAFE BY DEFAULT: without --apply it is a dry run that only reports what
 * would change. With --apply it overwrites each backed-up document with its
 * backed-up contents. It NEVER deletes documents that are not in the backup.
 *
 * Usage:
 *   node restore.js <backup.json>                       # dry run
 *   node restore.js <backup.json> --apply               # write
 *   node restore.js <backup.json> --apply --only=Tasks,finance
 * Credentials: same as backup.js.
 */
const fs = require('fs')
const { initAdmin, decode, encode } = require('./common')

async function main() {
  const file = process.argv[2]
  const apply = process.argv.includes('--apply')
  const onlyArg = process.argv.find(a => a.startsWith('--only='))
  const only = onlyArg ? new Set(onlyArg.slice(7).split(',')) : null
  if (!file) throw new Error('Usage: node restore.js <backup.json> [--apply] [--only=A,B]')

  const backup = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { db, projectId } = initAdmin()
  if (backup.meta?.projectId && backup.meta.projectId !== projectId && !process.argv.includes('--allow-other-project')) {
    throw new Error(`Backup is from project "${backup.meta.projectId}" but target is "${projectId}" (pass --allow-other-project to override)`)
  }

  const stats = { unchanged: 0, changed: 0, missing: 0 }
  let batch = db.batch()
  let pending = 0
  const flush = async () => { if (apply && pending) { await batch.commit(); batch = db.batch(); pending = 0 } }

  async function walk(colPath, docs) {
    for (const [id, entry] of Object.entries(docs)) {
      const ref = db.collection(colPath).doc(id)
      if (entry.data) {
        const current = await ref.get()
        const same = current.exists && JSON.stringify(encode(current.data())) === JSON.stringify(entry.data)
        if (same) stats.unchanged++
        else {
          current.exists ? stats.changed++ : stats.missing++
          if (apply) { batch.set(ref, decode(entry.data, db)); if (++pending >= 400) await flush() }
        }
      }
      for (const [sub, subDocs] of Object.entries(entry.subcollections || {})) {
        await walk(`${colPath}/${id}/${sub}`, subDocs)
      }
    }
  }

  for (const [col, docs] of Object.entries(backup.collections)) {
    if (only && !only.has(col)) continue
    await walk(col, docs)
  }
  await flush()
  console.log(`${apply ? 'RESTORED' : 'DRY RUN (nothing written)'} — project ${projectId}`)
  console.log(`  identical: ${stats.unchanged}, differ: ${stats.changed}, missing: ${stats.missing}`)
  if (!apply && stats.changed + stats.missing) console.log('  Re-run with --apply to restore these documents.')
}

main().catch((e) => { console.error('Restore failed:', e.message); process.exit(1) })
