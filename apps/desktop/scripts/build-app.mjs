// Builds the page, its preload scripts and the host process into out/. `web`,
// `host` or `all`.
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { build } from 'vite'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const main = file => path.join(ROOT, 'src/main', file)
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
let commit = process.env.GITHUB_SHA ?? 'unknown'
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim() }
catch { /* Source archives have no .git directory. */ }
/** A build with the seams the E2E suite drives; a shipped one folds them away. */
const e2e = JSON.stringify(process.env.VITE_WEFTCUT_E2E === '1' ? '1' : '0')
const what = process.argv[2] ?? 'all'

// The page loads no remote content. The policy blocks the real XSS vector (inline
// and remote scripts) and still allows wasm (mediabunny), blob workers (export)
// and the loopback server that carries media and Motifs. Its port is not known
// until the app runs; its secret paths are what keep other programs' pages out.
//
// `'unsafe-eval'`: PixiJS generates shader code with `new Function()`, and
// WebGPU filters render empty with its no-eval polyfill. `frame-src` admits one
// thing, a Motif's own `params.html`, sandboxed and under its own policy. See
// docs/security.md.
const LOOPBACK = 'http://127.0.0.1:*'
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${LOOPBACK}`,
  "font-src 'self' data:",
  `media-src 'self' blob: data: ${LOOPBACK}`,
  `connect-src 'self' blob: data: ${LOOPBACK} ws://127.0.0.1:*`,
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  `frame-src ${LOOPBACK}`,
].join('; ')

const web = () => build({
  configFile: false,
  root: path.join(ROOT, 'src/renderer'),
  // Relative: the pages name `./icons/…`.
  base: './',
  plugins: [react(), tailwindcss(), {
    name: 'weftcut-csp-meta',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }],
  }],
  define: {
    'import.meta.env.VITE_WEFTCUT_EDIT_TRACE': JSON.stringify(process.env.WEFTCUT_EDIT_TRACE === '1' ? '1' : '0'),
    'import.meta.env.VITE_WEFTCUT_E2E': e2e,
  },
  resolve: { alias: { '@': path.join(ROOT, 'src/renderer') } },
  build: {
    target: 'chrome120', outDir: path.join(ROOT, 'out/renderer'), emptyOutDir: true, chunkSizeWarningLimit: Infinity,
    rollupOptions: { input: ['index.html', 'recording-control.html', 'screen-pick.html'].map(page => path.join(ROOT, 'src/renderer', page)) },
  },
  logLevel: 'warn',
})

const host = () => build({
  configFile: false,
  root: ROOT,
  define: {
    'process.env.WEFTCUT_BUILD_COMMIT': JSON.stringify(commit),
    'process.env.WEFTCUT_BUILD_VERSION': JSON.stringify(version),
    'process.env.WEFTCUT_E2E_BUILD': e2e,
  },
  // Everything but the native addons goes in the bundle, so none of
  // node_modules ships.
  ssr: { noExternal: true, external: ['@weftcut/core', '@weftcut/native-decode', 'bufferutil', 'utf-8-validate'] },
  build: {
    ssr: true, target: 'node24', outDir: path.join(ROOT, 'out/host'), emptyOutDir: true, minify: false,
    rollupOptions: {
      input: {
        index: main('entry.ts'), hardwareProbe: main('hardware-probe-host.ts'),
        decodeProbe: main('decode-probe-host.ts'), motifReader: main('motif-reader-host.ts'),
      },
      // One flat folder: the main process finds its files beside
      // `import.meta.dirname`. `.js` because it names its helpers so.
      output: { format: 'esm', entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
    },
  },
  logLevel: 'warn',
})

const preload = (name, emptyOutDir) => build({
  configFile: false,
  root: ROOT,
  define: { 'process.argv': '__WEFTCUT_PAGE__.argv' },
  build: {
    target: 'chrome120', outDir: path.join(ROOT, 'out/preload'), emptyOutDir, minify: false,
    lib: { entry: path.join(ROOT, `src/preload/${name}.ts`), formats: ['iife'], name: 'weftcutPreload', fileName: () => `${name}.js` },
  },
  logLevel: 'warn',
})

const preloads = async () => {
  await preload('index', true)
  await preload('recordingControl', false)
  await preload('screenPick', false)
}

const jobs = { web: [web], host: [host, preloads], all: [web, host, preloads] }[what]
if (!jobs) throw new Error(`Build what? web, host or all, not ${what}`)
await Promise.all(jobs.map(job => job()))
