// Builds the page and the host process out of apps/desktop's sources, with this
// package's `electron` in place of Electron's. `web`, `host` or `all`.
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const DESKTOP = path.resolve(ROOT, '../desktop')
// The page is built by the very tools the Electron build uses.
const desktopRequire = createRequire(path.join(DESKTOP, 'package.json'))
const tool = name => import(pathToFileURL(desktopRequire.resolve(name)).href)
const [{ default: tailwindcss }, { default: react }, { build }] = await Promise.all(['@tailwindcss/vite', '@vitejs/plugin-react', 'vite'].map(tool))
const src = file => path.join(ROOT, 'src', file)
const main = file => path.join(DESKTOP, 'src/main', file)
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).trim()
const what = process.argv[2] ?? 'all'

// The Electron build's policy (apps/desktop/electron.vite.config.ts), with the
// loopback server in place of its schemes. The port is not known until the app
// runs; the server's secret paths are what keep other programs' pages out.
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
  root: path.join(DESKTOP, 'src/renderer'),
  // Relative, as the Electron build has it: the pages name `./icons/…`.
  base: './',
  plugins: [react(), tailwindcss(), {
    name: 'weftcut-csp-meta',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' }],
  }],
  define: {
    'import.meta.env.VITE_WEFTCUT_EDIT_TRACE': '"0"',
    'import.meta.env.VITE_WEFTCUT_E2E': '"0"',
  },
  resolve: { alias: { '@': path.join(DESKTOP, 'src/renderer') } },
  build: {
    target: 'chrome120', outDir: path.join(ROOT, 'out/renderer'), emptyOutDir: true, chunkSizeWarningLimit: Infinity,
    rollupOptions: { input: ['index.html', 'recording-control.html'].map(page => path.join(DESKTOP, 'src/renderer', page)) },
  },
  logLevel: 'warn',
})

const host = () => build({
  configFile: false,
  root: DESKTOP,
  define: {
    'process.env.WEFTCUT_BUILD_COMMIT': JSON.stringify(commit),
    'process.env.WEFTCUT_BUILD_VERSION': JSON.stringify(version),
    'process.env.WEFTCUT_E2E_BUILD': '"0"',
  },
  resolve: { alias: { electron: src('electron-main.ts'), 'electron-updater': src('electron-updater.ts') } },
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
  root: DESKTOP,
  define: { 'process.argv': '__WEFTCUT_PAGE__.argv' },
  resolve: { alias: { electron: src('electron-preload.ts') } },
  build: {
    target: 'chrome120', outDir: path.join(ROOT, 'out/preload'), emptyOutDir, minify: false,
    lib: { entry: path.join(DESKTOP, `src/preload/${name}.ts`), formats: ['iife'], name: 'weftcutPreload', fileName: () => `${name}.js` },
  },
  logLevel: 'warn',
})

const preloads = async () => {
  await preload('index', true)
  await preload('recordingControl', false)
}

const jobs = { web: [web], host: [host, preloads], all: [web, host, preloads] }[what]
if (!jobs) throw new Error(`Build what? web, host or all, not ${what}`)
await Promise.all(jobs.map(job => job()))
