// Composer work outlives its mounted surface, like the session's message editors.
// A fork-scoped surface may remount while a send/save is in flight. Its replacement
// must keep the same draft queue, source composer for branching, and operation status.
import type { AppError } from "../../errors.ts"
import { ComposerDraft } from "./composerDraft.ts"
import { chatDebug, SLOW_SUBMIT_MS, SubmitTrace, type SubmitAction } from "./submitTrace.ts"
import type { ChatSession } from "./session.ts"

class ComposerWorkspace {
  readonly draft: ComposerDraft
  private active: SubmitTrace | null = null
  readonly current = () => this.active
  private state: { busy: boolean; error: AppError | null; slow: SubmitTrace | null } = {
    busy: false,
    error: null,
    slow: null
  }
  private readonly listeners = new Set<() => void>()
  private readonly session: ChatSession
  private location: string | null = null
  constructor(session: ChatSession, userId: string) {
    this.session = session
    this.draft = new ComposerDraft(session, userId)
  }
  /** A surface remount is still the same tip. A moved tip or new open generation reads again. */
  readonly syncFork = () => {
    const { loading, forkId, leafSlotId, opened } = this.session.snapshot()
    if (loading) return
    const location = JSON.stringify([forkId, leafSlotId, opened])
    if (this.location === location) return
    this.location = location
    this.draft.setFork(forkId, this.session.takeBranchStart(forkId))
  }
  readonly snapshot = () => this.state
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private publish() {
    for (const listener of this.listeners) listener()
  }
  readonly dismissSlow = () => {
    this.state = { ...this.state, slow: null }
    this.publish()
  }
  readonly run = async (action: SubmitAction, work: (trace: SubmitTrace) => Promise<void>) => {
    if (this.state.busy) return
    const trace = new SubmitTrace(action)
    this.active = trace
    const debug = chatDebug(this.session)
    debug.submit(trace)
    this.state = { ...this.state, busy: true }
    this.publish()
    let shown = false
    const timer = setTimeout(() => {
      shown = true
      debug.sample(action)
      this.state = { ...this.state, slow: trace }
      this.publish()
    }, SLOW_SUBMIT_MS)
    try {
      await work(trace)
    } catch (error) {
      trace.mark("Exception")
      throw error
    } finally {
      clearTimeout(timer)
      trace.finish()
      this.active = null
      // The timer may have been throttled. Keep an earlier report through quick
      // retries, and respect a dismissal while the slow request was in flight.
      const slow = !shown && trace.elapsed >= SLOW_SUBMIT_MS ? trace : this.state.slow
      this.state = { ...this.state, busy: false, slow }
      this.publish()
    }
  }
  readonly setError = (error: AppError | null) => {
    this.state = { ...this.state, error }
    this.publish()
  }
}
const workspaces = new WeakMap<ChatSession, ComposerWorkspace>()
export const composerWorkspace = (session: ChatSession, userId: string) => {
  let workspace = workspaces.get(session)
  if (!workspace) {
    workspace = new ComposerWorkspace(session, userId)
    workspaces.set(session, workspace)
  }
  return workspace
}
