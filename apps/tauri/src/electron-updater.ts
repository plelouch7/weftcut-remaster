// The Electron app's updater installs the Electron app, so this shell has none
// until it has releases of its own: `updates.ts` treats null as "no updates".
export default { autoUpdater: null }
