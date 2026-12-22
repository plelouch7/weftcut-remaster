// Lays out the installed app's `resources/` in stage/: the host process with
// the Node that runs it, and the files the main process looks for there, under
// the names apps/desktop/electron-builder.yml gives them.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32') throw new Error('Only the Windows shell is packaged so far.')
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const DESKTOP = path.resolve(ROOT, '../desktop')
const stage = path.join(ROOT, 'stage')
const from = (source, target, filter) => {
  if (!existsSync(source)) throw new Error(`Missing ${path.relative(ROOT, source)}: build apps/desktop first (npm run package lists the steps).`)
  cpSync(source, path.join(stage, target), { recursive: true, filter })
}

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage)
cpSync(process.execPath, path.join(stage, 'node.exe'))
from(path.join(ROOT, 'out/host'), 'host')
from(path.join(ROOT, 'out/preload'), 'host/preload')
from(path.join(ROOT, 'src/utility-port.mjs'), 'host/utility-port.mjs')
writeFileSync(path.join(stage, 'host/package.json'), '{"type":"module"}\n')

const native = path.join(DESKTOP, 'native')
const core = 'host/node_modules/@weftcut/core'
from(path.join(native, 'index.js'), `${core}/addon.cjs`)
from(path.join(native, 'index.win32-x64-msvc.node'), `${core}/index.win32-x64-msvc.node`)
from(path.join(ROOT, 'src/core.cjs'), `${core}/index.js`)
writeFileSync(path.join(stage, core, 'package.json'), '{"name":"@weftcut/core","version":"0.0.0","main":"index.js"}\n')
const decode = 'host/node_modules/@weftcut/native-decode'
from(path.join(native, 'decode/index.js'), `${decode}/addon.cjs`)
from(path.join(native, 'decode/index.win32-x64-msvc.node'), `${decode}/index.win32-x64-msvc.node`)
from(path.join(ROOT, 'src/native-decode.cjs'), `${decode}/index.js`)
writeFileSync(path.join(stage, decode, 'package.json'), '{"name":"@weftcut/native-decode","version":"0.0.0","main":"index.js"}\n')

const resources = path.join(DESKTOP, 'resources')
from(path.join(resources, 'ffmpeg/win'), 'ffmpeg', file => path.basename(file) !== '.gitkeep')
from(path.join(resources, 'licenses/GPL-3.0.txt'), 'ffmpeg/LICENSE.txt')
const lgpl = path.join(resources, 'ffmpeg-lgpl/win')
from(path.join(lgpl, 'bin'), 'native-decode', file => !file.endsWith('.exe'))
for (const file of ['LICENSE.txt', 'manifest.json']) from(path.join(lgpl, file), `native-decode/${file}`)
from(path.join(DESKTOP, 'out/cli/weftcut.exe'), 'cli/weftcut.exe')
from(path.join(resources, 'licenses/Go-BSD-3-Clause.txt'), 'cli/GO-LICENSE.txt')
// Beside the page's own files these would be sealed in the executable.
const mediapipe = path.join(path.dirname(createRequire(path.join(DESKTOP, 'package.json')).resolve('@mediapipe/tasks-vision/vision_wasm_module_internal.js')), '..')
for (const file of ['LICENSE', 'NOTICE']) from(path.join(mediapipe, file), `licenses/mediapipe/${file}.txt`)
from(path.join(DESKTOP, 'out/skills'), 'skills')
from(path.join(DESKTOP, 'src/shared/motifs/builtin'), 'motifs/builtin')
from(path.join(DESKTOP, 'src/shared/styles/builtin'), 'styles/builtin')
