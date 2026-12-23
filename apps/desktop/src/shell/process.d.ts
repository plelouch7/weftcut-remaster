import type { LooseEmitter } from './types'

declare global {
  namespace NodeJS {
    interface Process {
      /** The folder of the app's bundled resources (main.ts). */
      readonly resourcesPath: string
      /** A helper process's link to main (utility-port.mjs). */
      readonly parentPort: LooseEmitter & { postMessage(message: unknown): void; start(): void }
    }
  }
}
