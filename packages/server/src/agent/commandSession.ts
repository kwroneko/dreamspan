// One reply owns its interactive commands. Ordinary background jobs may outlive that
// reply, but cannot wake it or deliver a message to another run.
import type { Mailbox } from "./mailbox.ts"

export class CommandSession {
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
  finished(id: string, status: string) {
    if (!this.closed)
      this.target.deref()?.note(`command:${id}`, {
        role: "rpApp",
        content: `Command ${id} finished (${status}). Use bash_output for its output and file changes.`,
        timestamp: Date.now()
      })
  }
}
