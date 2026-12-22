// Where a fixture runner goes in the function editor (spec/JAVASCRIPT.md §9, Editor). The editor
// has no way to run a function: it renders what's registered here under its Save row, and nothing
// while nothing is registered.
import type { ChatId, ForkId } from "@dreamspan/shared/chat.ts"
import type { FunctionDefinition, FunctionId, FunctionRevisionId } from "@dreamspan/shared/functions.ts"
import { defineSlot } from "../../slots.tsx"

export interface FunctionTestProps {
  /** What the boxes hold now, unsaved changes included; null while they don't make a valid function. */
  readonly definition: FunctionDefinition | null
  /**
   * The saved revision the editor shows now; null for a function not saved yet. Unsaved text may have
   * been started from an earlier one.
   */
  readonly revisionId: FunctionRevisionId | null
  /** Whether `definition` differs from that revision. */
  readonly unsaved: boolean
  /** Where the function lives: a chat's branch (its other functions are what `fn` reaches), or the library. */
  readonly target:
    | { readonly kind: "branch"; readonly chatId: ChatId; readonly forkId: ForkId | null }
    | { readonly kind: "library"; readonly functionId: FunctionId | null }
  /** The agent the panel was opened for, or an attachment's own; null: every agent. */
  readonly agent: string | null
  /** For a library function read where it's attached to the branch: the name it has there, and which it is. */
  readonly attachment?: { readonly alias: string; readonly functionId: FunctionId }
}

export const functionTests = defineSlot<FunctionTestProps>("functions.test")
