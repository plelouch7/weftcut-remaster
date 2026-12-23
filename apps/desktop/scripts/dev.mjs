// Builds the app with its developer checks and shortcuts and starts it. There is
// no hot reload: run it again after a change.
import { execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const env = { ...process.env, NODE_ENV: 'development', WEFTCUT_DEV: '1' }
const run = command => execSync(command, { cwd, env, stdio: 'inherit' })
for (const script of ['build:wasm', 'build:app', 'build:cli', 'build:skills', 'stage']) run(`npm run ${script}`)
run('npx tauri build --debug --no-bundle')
run('src-tauri\\target\\debug\\WeftCut.exe')
