import { describe, expect, it } from 'vitest'
import { launchRecord, launchRecordText } from './cliInstall.js'

describe('launchRecord', () => {
  const base = {
    execPath: '/opt/WeftCut/weftcut',
    appImage: undefined,
    platform: 'linux' as NodeJS.Platform,
    isPackaged: true,
    userDataDir: '/home/u/.config/WeftCut',
    userDataSwitch: false,
    version: '1.2.3',
  }

  it('a packaged app on its default profile starts again with no arguments', () => {
    expect(launchRecord(base)).toEqual({ exec: '/opt/WeftCut/weftcut', args: [], version: '1.2.3' })
  })

  it('names the AppImage file, not the executable inside its mount', () => {
    const record = launchRecord({ ...base, execPath: '/tmp/.mount_WeftCuAbCdEf/weftcut', appImage: '/home/u/Apps/WeftCut.AppImage' })
    expect(record.exec).toBe('/home/u/Apps/WeftCut.AppImage')
  })

  it('carries --user-data-dir only when the app was started with it', () => {
    expect(launchRecord({ ...base, userDataDir: '/home/u/second', userDataSwitch: true }).args).toEqual(['--user-data-dir=/home/u/second'])
  })

  it('a packaged macOS app records its bundle; an unpackaged one and other platforms record none', () => {
    const mac = { ...base, platform: 'darwin' as NodeJS.Platform, execPath: '/Applications/WeftCut.app/Contents/MacOS/WeftCut' }
    expect(launchRecord(mac).bundle).toBe('/Applications/WeftCut.app')
    const dev = { ...mac, isPackaged: false, execPath: '/Users/u/repo/WeftCut' }
    expect('bundle' in launchRecord(dev)).toBe(false)
    expect('bundle' in launchRecord(base)).toBe(false)
  })

  it('is written as the JSON the binary parses', () => {
    expect(JSON.parse(launchRecordText(launchRecord(base)))).toEqual(launchRecord(base))
  })
})
