// Stored functions' way in (spec/JAVASCRIPT.md §9): a button that opens the panel in a dialog,
// for beside a Tool calls setting, and the library's own card for a settings page. What's open is
// in the URL, so a reload opens the same function. ARCHITECTURE.md, "The Functions panel", has
// where they're mounted.
import { type NoteAgent, noteAgentId } from "@dreamspan/shared/noteAudience.ts"
import { useRouter } from "@tanstack/react-router"
import { lazy, Suspense } from "react"
import { Button } from "../../ui/Button.tsx"
import { Dialog } from "../../ui/Dialog.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Card, CardHeader } from "../../ui/Surface.tsx"
import type { ChatSession } from "../chat/session.ts"
import { writePlaceValue } from "../../usePlaceParam.ts"
import { useOpenChoice } from "../editor/durable.tsx"
import { useJavaScriptSettings } from "../pickers/javaScript.ts"
import { type FunctionsPlace, formatPlace, parsePlace } from "./place.ts"

const Panel = lazy(() => import("./FunctionsPanel.tsx").then((module) => ({ default: module.FunctionsPanel })))

/** The agent a workflow stage is, as attachments name it: `workflowRef` is the workflow's library id. */
export const stageAgent = (
  workflowRef: string,
  stage: { readonly id: string; readonly name: string; readonly kind: "reply" | "stage" }
): NoteAgent => ({
  id: noteAgentId(workflowRef, stage),
  name: stage.kind === "reply" ? "Writer" : stage.name || stage.id
})

/** What the URL's `open` entries of one button start with. */
export const functionsPrefix = (scope: string) => `functions:${scope}:`

/**
 * Opens the functions of `session`'s chat, or without one the library alone. `agent` (`stageAgent`)
 * is the stage it stands beside: attaching starts with that stage chosen, and its name is in the
 * title. Leave it out for a workshop.
 */
export function FunctionsButton({
  session,
  agent = null
}: {
  session: ChatSession | null | undefined
  agent?: NoteAgent | null
}) {
  const scope = !session ? "library" : (agent?.id ?? "chat")
  const prefix = functionsPrefix(scope)
  const [choice, setChoice] = useOpenChoice(prefix)
  const router = useRouter()
  // Into the URL as it is by then: other things opened meanwhile stay, and a panel closed meanwhile stays closed.
  const move = (place: FunctionsPlace) =>
    void writePlaceValue(router, "open", (current) =>
      Array.isArray(current)
        ? current.map((one: unknown) =>
            typeof one === "string" && one.startsWith(prefix) ? `${prefix}${formatPlace(place)}` : one
          )
        : current
    )
  const chat = session ?? null
  return (
    <>
      <Button
        hint={
          chat === null
            ? "Saved JavaScript functions you can attach to any chat."
            : "Saved JavaScript functions agents can call here, and your library of them."
        }
        onClick={() => setChoice(chat === null ? "library" : "chat")}
      >
        <Icon name="code" />
        {chat === null ? "Function library" : "Functions"}
      </Button>
      <Dialog
        open={choice !== null}
        onOpenChange={(open) => !open && setChoice(null)}
        title={chat === null ? "Function library" : agent ? `Functions for ${agent.name}` : "Functions"}
        size="wide"
      >
        <div className="h-[calc(100dvh-9rem)] min-h-0">
          <Suspense fallback={<Loading label="Loading functions…" />}>
            <Panel
              session={chat}
              agent={chat === null ? null : agent}
              place={parsePlace(choice ?? "")}
              onPlace={move}
            />
          </Suspense>
        </div>
      </Dialog>
    </>
  )
}

/** Beside a workshop's Tool calls. It asks for the switch itself, whatever shows that setting. */
export function WorkshopFunctions({ session }: { session: ChatSession }) {
  return useJavaScriptSettings().enabled ? <FunctionsButton session={session} /> : null
}

/** Settings → Assistant tools: the library, where no chat is open. Hidden until the server turns the settings on. */
export function FunctionLibrarySection() {
  const { enabled } = useJavaScriptSettings()
  if (!enabled) return null
  return (
    <Card>
      <CardHeader
        title="Functions"
        about="JavaScript functions you saved. A chat uses one only after you attach it there."
        actions={<FunctionsButton session={null} />}
      />
    </Card>
  )
}
