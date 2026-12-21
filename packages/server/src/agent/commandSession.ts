// One reply owns its interactive commands. Ordinary background jobs may outlive that
// reply. Their status can reach the next eligible request on the same workshop branch.
import type { Mailbox } from "./mailbox.ts"

interface Completion {
  readonly branch: string
  readonly content: string
  readonly timestamp: number
}

// Each server has its own execution registry. Hold only bounded status notes, never
// a request, a tool context, command text, or an output buffer.
const queues = new WeakMap<object, Map<string, Completion>>()

export class CommandSession {
  private queue?: Map<string, Completion>
  private branch?: string

  bind(server: object, userId: string, chatId: string, forkId: string | null) {
    this.branch = JSON.stringify([userId, chatId, forkId])
    this.queue = queues.get(server) ?? new Map<string, Completion>()
    queues.set(server, this.queue)
  }

  deliver() {
    const target = this.target.deref()
    if (!this.queue || !target || target.isClosed || this.closed) return
    const cutoff = Date.now() - 86400000
    for (const [id, note] of this.queue) {
      if (note.timestamp < cutoff) this.queue.delete(id)
      else if (note.branch === this.branch) {
        this.queue.delete(id)
        target.note(`command:${id}`, { role: "rpApp", content: note.content, timestamp: note.timestamp })
      }
    }
  }

  private readonly interactive = new Set<() => Promise<void>>()
  private closed = false
  private readonly target: WeakRef<Mailbox>

  constructor(mailbox: Mailbox) {
    this.target = new WeakRef(mailbox)
  }

  track(stop: () => Promise<void>) {
    if (this.closed) void stop()
    else this.interactive.add(stop)
    return () => this.interactive.delete(stop)
  }

  async close() {
    this.closed = true
    await Promise.allSettled([...this.interactive].map((stop) => stop()))
    this.interactive.clear()
  }

  // No command, output, or filenames in an app message. The normal tool-result
  // boundary quotes all of those when bash_output is called.
  finished(id: string, status: string, interactive: boolean) {
    const content = `Command ${id} finished (${status}). Use bash_output for its output and file changes.`
    const timestamp = Date.now()
    if (!interactive && this.queue && this.branch) {
      this.queue.set(id, { branch: this.branch, content, timestamp })
      if (this.queue.size > 256) this.queue.delete(this.queue.keys().next().value!)
    } else if (!this.closed) {
      this.target.deref()?.note(`command:${id}`, { role: "rpApp", content, timestamp })
    }
  }
}
