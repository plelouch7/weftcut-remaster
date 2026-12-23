// Lays out the installed app's `resources/` in stage/: the host process with
// the Node that runs it, and the files the main process looks for there.
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertSkillLayout, assertSkillVersions } from './build-skills-lib.mjs'
import { assertLgplBanner } from './fetch-ffmpeg-lgpl.mjs'
import { assertSidecarBanner } from './fetch-ffmpeg.mjs'
import { checkSidecarEncoders } from './sidecar-encoders.mjs'

if (process.platform !== 'win32') throw new Error('Only the Windows shell is packaged so far.')
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const stage = path.join(ROOT, 'stage')
const from = (source, target, filter) => {
  if (!existsSync(source)) throw new Error(`Missing ${path.relative(ROOT, source)}: build it first (npm run package lists the steps).`)
  cpSync(source, path.join(stage, target), { recursive: true, filter })
}

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage)
cpSync(process.execPath, path.join(stage, 'node.exe'))

// The Visual C++ runtime the addons and the downloaded engines import. Windows
// does not come with it; src-tauri/src/link.rs puts this folder on the PATH.
const vswhere = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe')
for (const part of ['CRT', 'OpenMP']) {
  const pattern = `VC\\Redist\\MSVC\\*\\x64\\Microsoft.VC*.${part}\\*.dll`
  const dlls = execFileSync(vswhere, ['-latest', '-products', '*', '-find', pattern], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean)
  if (!dlls.length) throw new Error(`Missing the Visual C++ ${part} redistributable: add it with the Visual Studio Installer.`)
  // Oldest first, so the newest version stays.
  for (const dll of dlls.sort()) cpSync(dll, path.join(stage, 'vcruntime', path.basename(dll)))
}

from(path.join(ROOT, 'out/host'), 'host')
from(path.join(ROOT, 'out/preload'), 'host/preload')
from(path.join(ROOT, 'src/shell/utility-port.mjs'), 'host/utility-port.mjs')
writeFileSync(path.join(stage, 'host/package.json'), '{"type":"module"}\n')

const native = path.join(ROOT, 'native')
const core = 'host/node_modules/@weftcut/core'
from(path.join(native, 'index.js'), `${core}/addon.cjs`)
from(path.join(native, 'index.win32-x64-msvc.node'), `${core}/index.win32-x64-msvc.node`)
from(path.join(ROOT, 'src/shell/core.cjs'), `${core}/index.js`)
writeFileSync(path.join(stage, core, 'package.json'), '{"name":"@weftcut/core","version":"0.0.0","main":"index.js"}\n')
const decode = 'host/node_modules/@weftcut/native-decode'
from(path.join(native, 'decode/index.js'), `${decode}/addon.cjs`)
from(path.join(native, 'decode/index.win32-x64-msvc.node'), `${decode}/index.win32-x64-msvc.node`)
from(path.join(ROOT, 'src/shell/native-decode.cjs'), `${decode}/index.js`)
writeFileSync(path.join(stage, decode, 'package.json'), '{"name":"@weftcut/native-decode","version":"0.0.0","main":"index.js"}\n')

const resources = path.join(ROOT, 'resources')
from(path.join(resources, 'ffmpeg/win'), 'ffmpeg', file => path.basename(file) !== '.gitkeep')
from(path.join(resources, 'licenses/GPL-3.0.txt'), 'ffmpeg/LICENSE.txt')
const lgpl = path.join(resources, 'ffmpeg-lgpl/win')
from(path.join(lgpl, 'bin'), 'native-decode', file => !file.endsWith('.exe'))
for (const file of ['LICENSE.txt', 'manifest.json']) from(path.join(lgpl, file), `native-decode/${file}`)
from(path.join(ROOT, 'out/cli/weftcut.exe'), 'cli/weftcut.exe')
from(path.join(resources, 'licenses/Go-BSD-3-Clause.txt'), 'cli/GO-LICENSE.txt')
// Beside the page's own files these would be sealed in the executable.
const mediapipe = path.join(path.dirname(createRequire(import.meta.url).resolve('@mediapipe/tasks-vision/vision_wasm_module_internal.js')), '..')
for (const file of ['LICENSE', 'NOTICE']) from(path.join(mediapipe, file), `licenses/mediapipe/${file}.txt`)
from(path.join(ROOT, 'out/skills'), 'skills')
from(path.join(ROOT, 'src/shared/motifs/builtin'), 'motifs/builtin')
from(path.join(ROOT, 'src/shared/styles/builtin'), 'styles/builtin')

// What ships is checked as it ships: the licences both ffmpeg builds carry
// (docs/licensing.md), the encoders export needs, and the agent skill's version.
const manifest = folder => JSON.parse(readFileSync(path.join(stage, folder, 'manifest.json'), 'utf8'))
assertLgplBanner(manifest('native-decode').configuration)
assertSidecarBanner(manifest('ffmpeg').configuration)
if (!existsSync(path.join(stage, 'ffmpeg/SOURCE-OFFER.txt'))) throw new Error('Missing the ffmpeg source offer: run npm run ffmpeg:fetch.')
checkSidecarEncoders(path.join(stage, 'ffmpeg/ffmpeg.exe'))
const skills = path.join(stage, 'skills')
const { version } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
assertSkillVersions(skills, assertSkillLayout(skills), version)
