import { receiveStBackup } from "./st/import.mjs"
import { randomBytes } from "node:crypto"
import { Server } from "node:http"

export const cookie = "dreamspan_android=" + randomBytes(32).toString("hex")
export const listening = Promise.withResolvers()

// Gate dispatch itself. Adding another request listener would still let Effect
// process refused requests. WebSocket upgrades have their own dispatch path.
class PrivateServer extends Server {
  emit(event, ...args) {
    if (event === "request" || event === "upgrade") {
      const [req, target] = args
      const host = "127.0.0.1:" + req.socket.localPort
      const { origin } = req.headers
      if (
        req.headers.host !== host ||
        (origin && origin !== "http://" + host) ||
        !req.headers.cookie?.split(/;\s*/).includes(cookie)
      ) {
        if (event === "request") target.writeHead(403).end()
        else target.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        return true
      }
      delete req.headers.cookie
      req.headers["remote-user"] = "local"
      if (event === "request" && req.url === "/_android/st-zip") {
        void receiveStBackup(req, target)
        return true
      }
    }
    return super.emit(event, ...args)
  }
}

export function createServer() {
  const server = new PrivateServer()
  server.once("listening", () => {
    const { address, port } = server.address()
    if (address !== "127.0.0.1") throw Error("Unexpected bind")
    // Effect installs its handler after binding. Requests sent earlier can hang.
    server.on("newListener", (event) => {
      if (event === "request") setImmediate(() => listening.resolve(port))
    })
  })
  return server
}
