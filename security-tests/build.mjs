// Bundles the test files (and the real app services / worker they import)
// into .out/. The app's Firebase config is swapped for an emulator-only
// config, so tests can never touch the production project.
import { build } from 'esbuild'
import { readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1')
const root = path.resolve(here, '..')
const testConfig = path.join(here, 'src', 'test-firebase-config.ts')

const swapFirebaseConfig = {
  name: 'swap-firebase-config',
  setup(b) {
    // '@/firebaseConfig' and '../firebaseConfig' → emulator config
    b.onResolve({ filter: /(^@\/firebaseConfig$|\/firebaseConfig$)/ }, () => ({ path: testConfig }))
    // Native-only modules → node test doubles (React provider tests)
    b.onResolve({ filter: /^@clerk\/expo$/ }, () => ({ path: path.join(here, 'src', 'mocks', 'clerk-expo.ts') }))
    b.onResolve({ filter: /^react-native$/ }, () => ({ path: path.join(here, 'src', 'mocks', 'react-native.ts') }))
    // '@/x' → <root>/x
    b.onResolve({ filter: /^@\// }, async (args) => {
      const r = await b.resolve('./' + args.path.slice(2), { resolveDir: root, kind: args.kind })
      return { path: r.path }
    })
  },
}

rmSync(path.join(here, '.out'), { recursive: true, force: true })
const entries = readdirSync(path.join(here, 'src')).filter(f => f.endsWith('.test.ts')).map(f => path.join(here, 'src', f))

await build({
  entryPoints: entries,
  outdir: path.join(here, '.out'),
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  packages: 'external', // one shared copy of firebase/jose from security-tests/node_modules
  plugins: [swapFirebaseConfig],
  logLevel: 'warning',
})
console.log(`Built ${entries.length} test files`)
