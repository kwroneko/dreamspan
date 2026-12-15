import type { Server } from "node:http"

/** Installed once by the application shell before importing main.ts. Never set by an RPC. */
interface EmbeddedHost {
  readonly createServer: () => Server
  readonly beginStream: () => () => void
}

export let embeddedHost: EmbeddedHost | undefined

/** Called by the APK entry point in spikes/android/payload/boot.mjs.
 * @public
 */
export function installEmbeddedHost(host: EmbeddedHost) {
  if (embeddedHost) throw new Error("The application host is already installed")
  embeddedHost = host
}
