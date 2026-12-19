import { useState, useSyncExternalStore } from "react"
import { FILES_TOP } from "@dreamspan/shared/files.ts"
import { Button } from "../../../ui/Button.tsx"
import { Field } from "../../../ui/Field.tsx"
import { Icon } from "../../../ui/Icon.tsx"
import { Popover } from "../../../ui/Popover.tsx"
import { FolderTree } from "../../files/FolderTree.tsx"
import { useFilesSource } from "../../files/source.ts"
import type { ChatSession } from "../session.ts"

export function ReferenceFolder({ session }: { session: ChatSession }) {
  const path = useSyncExternalStore(
    session.subscribe,
    () => session.snapshot().cast?.storyReferenceFolder?.path ?? null
  )
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  return (
    <section className="min-w-0 border-t border-border pt-3">
      <ReferenceFolderField
        path={path}
        disabled={pending}
        onChoose={async (next) => {
          setPending(true)
          const result = await session.changeCast({ _tag: "StoryReferenceFolder", path: next })
          setPending(false)
          setError(result.ok ? null : result.error.message)
          return result.ok
        }}
      />
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </section>
  )
}
/** Read-only `/files` reference folder picker for story chats (spec/AGENTIC-RP.md §5.2). */
function ReferenceFolderField({
  path,
  disabled,
  onChoose
}: {
  path: string | null
  disabled: boolean
  onChoose: (next: string | null) => Promise<boolean>
}) {
  const source = useFilesSource()
  const [open, setOpen] = useState(false)
  const [version, setVersion] = useState(0)
  return (
    <Field
      label="Reference folder (this chat only)"
      about="Attach a folder from Files (PDFs, Markdown modules, maps) read-only for the model and story helper. Because it's read-only, swiping and branching stay clean."
      description={
        path
          ? `Model and story helper can read files under ${path}.`
          : "None attached. Attach a folder from Files for modules, rulebooks, or maps."
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Popover
          fit
          open={open}
          onOpenChange={(next) => {
            setOpen(next)
            if (next) setVersion((v) => v + 1)
          }}
          title="Choose a reference folder"
          triggerLabel="Choose a reference folder"
          triggerDisabled={disabled || !source}
          hint="Choose a read-only folder from Files for this branch."
          trigger={
            <span className="inline-flex items-center gap-1.5 truncate">
              <Icon name="folder" size={14} />
              <span className="truncate">{path ?? "Choose folder…"}</span>
            </span>
          }
        >
          <div className="flex max-h-72 w-72 max-w-full flex-col gap-2 overflow-y-auto p-1">
            {source && (
              <FolderTree
                source={source}
                folder={path ?? FILES_TOP}
                version={version}
                onFolder={(chosen) => {
                  setOpen(false)
                  void onChoose(chosen)
                }}
              />
            )}
          </div>
        </Popover>
        {path && (
          <Button
            variant="ghost"
            disabled={disabled}
            hint="Detach this reference folder from the branch."
            onClick={() => void onChoose(null)}
          >
            Clear
          </Button>
        )}
      </div>
    </Field>
  )
}
