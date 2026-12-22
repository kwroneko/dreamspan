// One function beside the list: a new one, a chat's own, one attached from the library, or a
// library entry. Each reads its row and its source, says where it stands and why it can't be
// called, and offers what can be done with it there. An attachment is read-only: its original is
// changed in the library, and a chat keeps the revision it pinned until the user moves it.
import type {
  BranchFunctionChange,
  FunctionDefinition,
  FunctionId,
  FunctionRevisionId,
  LibraryFunctionChange
} from "@dreamspan/shared/functions.ts"
import { type ReactNode, useState } from "react"
import { ErrorAlert, useAction } from "../../actions.tsx"
import type { AppError } from "../../errors.ts"
import { Button } from "../../ui/Button.tsx"
import { ConfirmDialog } from "../../ui/Dialog.tsx"
import { Icon } from "../../ui/Icon.tsx"
import { InlinePanel, pressedButtonClass } from "../../ui/InlinePanel.tsx"
import { Loading } from "../../ui/Spinner.tsx"
import { Alert, Badge, Disclosure, EmptyState } from "../../ui/Surface.tsx"
import { useOnce, useWhileHere } from "./acting.ts"
import { useFunctionCreated } from "./created.ts"
import {
  agentName,
  type Branch,
  type FunctionsContext,
  HERE,
  readAttached,
  readLibrary,
  readLocal,
  type Run,
  useLoaded
} from "./data.ts"
import { DefinitionEditor, DefinitionView, useDefinitionDraft } from "./DefinitionEditor.tsx"
import { AttachForm, DuplicateForm, PublishForm } from "./forms.tsx"
import { FunctionHistory, originText, RevisionPreview } from "./FunctionHistory.tsx"
import { KeptDraft } from "./KeptDraft.tsx"
import type { FunctionItem, FunctionsPlace } from "./place.ts"
import { agentProblem, agentStanding } from "./reach.ts"

interface DetailProps {
  readonly ctx: FunctionsContext
  /** Opens another function, or (null) the list. */
  readonly open: (place: FunctionsPlace) => void
}

const branchKey = ({ at }: Branch) => `${at.chatId}:${at.forkId ?? ""}`

export function FunctionDetail({
  item,
  view,
  ...props
}: DetailProps & { item: FunctionItem; view: "chat" | "library" }) {
  const { branch } = props.ctx
  if (item.source === "library") return <LibraryDetail key={item.functionId} {...props} functionId={item.functionId} />
  if (item.source === "new")
    return view === "library" || branch === null ? (
      <NewLibraryFunction {...props} />
    ) : (
      <NewLocal key={branchKey(branch)} {...props} branch={branch} />
    )
  if (branch === null) return null
  return item.source === "local" ? (
    <LocalDetail key={`${branchKey(branch)}:${item.name}`} {...props} branch={branch} name={item.name} />
  ) : (
    <AttachedDetail
      key={`${branchKey(branch)}:${item.name}:${item.agent ?? ""}`}
      {...props}
      branch={branch}
      name={item.name}
      agent={item.agent}
    />
  )
}

function Heading({ title, badges, meta }: { title: ReactNode; badges?: ReactNode; meta?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{title}</h3>
        {badges}
      </div>
      {meta && <p className="text-sm text-muted">{meta}</p>}
    </div>
  )
}

interface Loaded {
  readonly value: unknown
  readonly error: AppError | null
  readonly reload: () => Promise<void>
}
/** It was looked for and isn't there, whatever was read before. */
const isGone = ({ value, error }: Loaded) => value === null || error?.tag === "NotFound"

/** While it's read, when it can't be, and when it's gone. */
function Reading({
  loaded,
  gone,
  back,
  kept
}: {
  loaded: Loaded
  gone: string
  back: () => void
  /** What was typed over it, which outlasts it. */
  kept?: ReactNode
}) {
  if (isGone(loaded))
    return (
      <>
        <EmptyState title={gone}>
          <Button hint="Closes this function." onClick={back}>
            Show the list
          </Button>
        </EmptyState>
        {kept}
      </>
    )
  return loaded.error ? (
    <Outdated loaded={loaded} title="This function couldn’t be read" />
  ) : (
    <Loading label="Loading…" />
  )
}

function Outdated({
  loaded,
  title = "What’s shown may be out of date"
}: {
  loaded: { readonly error: AppError | null; readonly reload: () => Promise<void> }
  title?: string
}) {
  return (
    <ErrorAlert
      error={loaded.error}
      title={title}
      actions={
        <Button variant="ghost" hint="Reads the function again." onClick={() => void loaded.reload()}>
          Try again
        </Button>
      }
    />
  )
}

/** A button that opens a form under the row of buttons. */
function Toggle<Panel extends string>({
  panel,
  open,
  setOpen,
  hint,
  children
}: {
  panel: Panel
  open: Panel | null
  setOpen: (next: Panel | null) => void
  hint: string
  children: ReactNode
}) {
  return (
    <Button
      hint={hint}
      aria-pressed={open === panel}
      className={pressedButtonClass}
      onClick={() => setOpen(open === panel ? null : panel)}
    >
      {children}
    </Button>
  )
}

const Actions = ({ children }: { children: ReactNode }) => (
  <div role="group" aria-label="Actions" className="flex min-w-0 flex-wrap gap-2">
    {children}
  </div>
)

/** Saves a new function of the branch; where it is, or null when it wasn't saved. */
const createLocal =
  (ctx: FunctionsContext, branch: Branch) =>
  async (run: Run, definition: FunctionDefinition): Promise<(FunctionsPlace & Made) | null> => {
    const result = await run((client) =>
      client("ChangeBranchFunction", {
        ...branch.at,
        change: { _tag: "Save", definition, expectedRevision: null }
      })
    )
    ctx.changed()
    return result.ok && result.value.revisionId !== null
      ? { view: "chat", item: { source: "local", name: definition.name }, revisionId: result.value.revisionId }
      : null
  }
/** The same for the library. */
const createInLibrary =
  (ctx: FunctionsContext) =>
  async (run: Run, definition: FunctionDefinition): Promise<(FunctionsPlace & Made) | null> => {
    const result = await run((client) => client("ChangeLibraryFunction", { change: { _tag: "Create", definition } }))
    ctx.changed()
    if (!result.ok || result.value === null) return null
    const { functionId, revisionId } = result.value
    return { view: "library", item: { source: "library", functionId }, revisionId }
  }
interface Made {
  readonly revisionId: FunctionRevisionId
}

/**
 * A refusal of something already there, in words for that: another name can't be given while it's
 * put back, or taken out of the archive. `where` it is.
 */
const putBackProblem = (error: AppError | null, where: "branch" | "library"): AppError | null => {
  if (error?.tag !== "FunctionRefused") return error
  if (error.reason === "exists")
    return {
      ...error,
      message:
        where === "library"
          ? "Another library function has this name now. Rename that one first, then try again."
          : "This branch has a function with this name again, and it’s shown here now. To go back to this one, restore its revision from the history."
    }
  return error.reason === "name_conflict"
    ? {
        ...error,
        message:
          "A library function is attached under this name. Detach that one first, or attach it under another name, then try again."
      }
    : error
}

function NewLocal({ ctx, open, branch }: DetailProps & { branch: Branch }) {
  const create = createLocal(ctx, branch)
  const openMade = useWhileHere(open)
  const created = useFunctionCreated()
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Heading
        title="New function"
        meta={`${branch.workshop ? "For this workshop" : "Every agent of this story can call it"}, on this branch from here on. ${HERE}`}
      />
      <DefinitionEditor
        ctx={ctx}
        draftKey={`function:new:${branchKey(branch)}`}
        definition={null}
        revisionId={null}
        target={{ kind: "branch", ...branch.at }}
        saveLabel="Create"
        saveHint="Saves the function. Agents can call it from their next reply."
        onSave={async (run, definition) => {
          const made = await create(run, definition)
          if (made) {
            created({ kind: "branch", ...branch.at }, definition.name)
            openMade(made)
          }
          return made?.revisionId ?? null
        }}
      />
    </div>
  )
}

function NewLibraryFunction({ ctx, open }: DetailProps) {
  const create = createInLibrary(ctx)
  const openMade = useWhileHere(open)
  const created = useFunctionCreated()
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Heading title="New library function" meta="Nothing uses it until you attach it to a chat." />
      <DefinitionEditor
        ctx={{ ...ctx, branch: null }}
        draftKey="function:library:new"
        definition={null}
        revisionId={null}
        target={{ kind: "library", functionId: null }}
        saveLabel="Create"
        saveHint="Adds the function to your library."
        onSave={async (run, definition) => {
          const made = await create(run, definition)
          if (made?.item?.source === "library") {
            created({ kind: "library", functionId: made.item.functionId }, definition.name)
            openMade(made)
          }
          return made?.revisionId ?? null
        }}
      />
    </div>
  )
}

/** Changes one branch function, then has everything read again, refused or not. One change at a time. */
function useBranchChange(ctx: FunctionsContext, branch: Branch) {
  const action = useAction()
  const [pending, once] = useOnce()
  const change = (next: BranchFunctionChange) =>
    once(async () => {
      const result = await action.run((client) => client("ChangeBranchFunction", { ...branch.at, change: next }))
      ctx.changed()
      return result.ok
    })
  return { error: putBackProblem(action.error, "branch"), pending, change }
}

/** The same for a library function. */
function useLibraryChange(ctx: FunctionsContext) {
  const action = useAction()
  const [pending, once] = useOnce()
  const change = (next: LibraryFunctionChange) =>
    once(async () => {
      const result = await action.run((client) => client("ChangeLibraryFunction", { change: next }))
      ctx.changed()
      return result.ok
    })
  return { error: putBackProblem(action.error, "library"), pending, change }
}

function LocalDetail({ ctx, open, branch, name }: DetailProps & { branch: Branch; name: string }) {
  const place = `local:${branchKey(branch)}:${name}`
  const loaded = useLoaded(place, ctx.version, () => readLocal(ctx.run, branch.at, name))
  const action = useBranchChange(ctx, branch)
  // Its own, so its refusal shows beside the revision it was for.
  const restoring = useBranchChange(ctx, branch)
  const [panel, setPanel] = useState<"duplicate" | "publish" | null>(null)
  const [asking, setAsking] = useState<"archive" | "remove" | null>(null)
  const draftKey = `function:${branchKey(branch)}:${name}`
  const { changed: unsaved } = useDefinitionDraft(
    draftKey,
    loaded.value?.source.definition ?? null,
    loaded.value?.row.revisionId ?? null
  )
  const create = createLocal(ctx, branch)
  if (!loaded.value || isGone(loaded))
    return (
      <Reading
        loaded={loaded}
        gone={`This branch has no function “${name}”`}
        back={() => open({ view: "chat", item: null })}
        kept={
          <KeptDraft
            draftKey={draftKey}
            name={name}
            definition={null}
            revisionId={null}
            why="The function you were changing isn’t here now. Another swipe or an earlier message may still have it, and your changes go with it if it comes back."
            create={create}
            open={open}
          />
        }
      />
    )
  const { row, source } = loaded.value
  const { definition, revision } = source
  const { revisionId, status } = row
  const target = { kind: "branch" as const, ...branch.at }
  const agent = ctx.agent?.id ?? null
  const putAway = (what: "archive" | "remove") => {
    setAsking(null)
    void action.change(
      what === "archive"
        ? { _tag: "Archive", name, archived: true, expectedRevision: revisionId }
        : { _tag: "Remove", name, expectedRevision: revisionId }
    )
  }
  return (
    <div className="flex min-w-0 flex-col gap-4" data-function-detail={name}>
      <Heading
        title={<span className="font-mono">{name}</span>}
        badges={status !== "active" && <Badge>{status === "archived" ? "Archived" : "Removed"}</Badge>}
        meta={originText(revision)}
      />
      <Outdated loaded={loaded} />
      {row.blocked === "shadowed" && (
        <Alert
          tone="warning"
          title="Agents can’t call this one"
          actions={
            <Button
              hint="Shows the list, with the attached function."
              onClick={() => open({ view: "chat", item: null })}
            >
              Show the list
            </Button>
          }
        >
          A library function is attached under the same name, and is used instead. Detach it, or keep a copy of this one
          under another name.
        </Alert>
      )}
      <Actions>
        {status === "removed" ? (
          <Button
            hint="Puts it back as it was. Check below that what it calls is there."
            pending={action.pending}
            onClick={() => void action.change({ _tag: "Restore", name, revisionId, expectedRevision: null })}
          >
            Restore
          </Button>
        ) : (
          <>
            <Toggle
              panel="duplicate"
              open={panel}
              setOpen={setPanel}
              hint="Makes a copy here under another name, from the saved version."
            >
              Duplicate
            </Toggle>
            <Toggle
              panel="publish"
              open={panel}
              setOpen={setPanel}
              hint="Copies the saved version to your library, for other chats."
            >
              Publish to library
            </Toggle>
            <Button
              hint={
                status === "archived"
                  ? "Agents can find and call it again."
                  : "Puts it away: agents don’t see it or call it. Its name stays taken."
              }
              pending={action.pending}
              onClick={() => {
                if (status === "archived")
                  void action.change({ _tag: "Archive", name, archived: false, expectedRevision: revisionId })
                else if (unsaved) setAsking("archive")
                else putAway("archive")
              }}
            >
              {status === "archived" ? "Take out of the archive" : "Archive"}
            </Button>
            <Button
              variant="ghost"
              hint="Takes it off this branch. You can restore it from Removed."
              pending={action.pending}
              onClick={() => (unsaved ? setAsking("remove") : putAway("remove"))}
            >
              Remove
            </Button>
          </>
        )}
      </Actions>
      <ErrorAlert error={action.error} title="Not changed" />
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(next) => !next && setAsking(null)}
        title={`${asking === "archive" ? "Archive" : "Remove"} “${name}” without your changes?`}
        description="You have changes that aren’t saved. They stay here, but they can’t be saved over the function until it’s back in use. To keep them in it, cancel and save first."
        confirmLabel={asking === "archive" ? "Archive" : "Remove"}
        confirmHint="Leaves your unsaved changes out of the function."
        onConfirm={() => asking && putAway(asking)}
      />
      {status !== "active" && (
        <KeptDraft
          draftKey={draftKey}
          name={name}
          taken={status === "archived"}
          definition={definition}
          revisionId={revisionId}
          why={
            status === "archived"
              ? "The function is archived. Take it out of the archive to go on with them, or save them as a new function."
              : "The function was removed. Restore it to go on with them, or save them as a new function."
          }
          create={create}
          open={open}
        />
      )}
      {status !== "removed" && panel === "duplicate" && (
        <DuplicateForm
          draftKey={`function-copy:${branchKey(branch)}:${name}`}
          name={name}
          about="The copy is in this chat too."
          onClose={() => setPanel(null)}
          duplicate={(run, copy) => create(run, { ...definition, name: copy })}
          open={open}
        />
      )}
      {status !== "removed" && panel === "publish" && (
        <PublishForm
          ctx={ctx}
          draftKey={`function-publish:${branchKey(branch)}:${name}`}
          branch={branch}
          definition={definition}
          revisionId={revisionId}
          onClose={() => setPanel(null)}
          open={open}
        />
      )}
      {status === "active" ? (
        <DefinitionEditor
          ctx={ctx}
          draftKey={draftKey}
          definition={definition}
          revisionId={revisionId}
          target={target}
          agent={agent}
          fixedName
          saveHint="Saves a new revision. Agents use it from their next reply."
          onSave={async (run, next, base) => {
            const result = await run((client) =>
              client("ChangeBranchFunction", {
                ...branch.at,
                change: { _tag: "Save", definition: next, expectedRevision: base }
              })
            )
            // The new revision shows before the typing it came from ends.
            await loaded.reload()
            ctx.changed()
            return result.ok ? result.value.revisionId : null
          }}
        />
      ) : (
        <DefinitionView ctx={ctx} definition={definition} revisionId={revisionId} target={target} agent={agent} />
      )}
      <Disclosure title="History" lazy hint="Shows the revisions this branch has had.">
        <FunctionHistory
          ctx={ctx}
          place={`history:${place}`}
          name={name}
          agent={agent}
          current={{ revisionId, definition }}
          list={(offset) => ctx.run((client) => client("ListBranchFunctionHistory", { ...branch.at, name, offset }))}
          read={(earlier) =>
            ctx.run((client) => client("GetBranchFunction", { ...branch.at, name, revisionId: earlier }))
          }
          use={{
            label: "Restore this revision",
            hint: "Puts this revision in use again. The others stay in the history.",
            pending: restoring.pending,
            error: restoring.error,
            run: (earlier) =>
              void restoring.change({
                _tag: "Restore",
                name,
                revisionId: earlier,
                expectedRevision: status === "removed" ? null : revisionId
              })
          }}
        />
      </Disclosure>
    </div>
  )
}

function AttachedDetail({
  ctx,
  open,
  branch,
  name,
  agent
}: DetailProps & { branch: Branch; name: string; agent: string | null }) {
  const place = `attached:${branchKey(branch)}:${name}:${agent ?? ""}`
  const loaded = useLoaded(place, ctx.version, () => readAttached(ctx.run, branch.at, name, agent))
  const action = useBranchChange(ctx, branch)
  // Its own, so its refusal shows beside the revision it was for.
  const pinning = useBranchChange(ctx, branch)
  const [updating, setUpdating] = useState(false)
  if (!loaded.value)
    return (
      <Reading
        loaded={loaded}
        gone={`Nothing is attached as “${name}” any more`}
        back={() => open({ view: "chat", item: null })}
      />
    )
  const { row, source, original } = loaded.value
  const { functionId, revisionId } = row
  const { definition } = source
  const problem = agentProblem(agentStanding(branch, agent))
  const pin = (next: FunctionRevisionId) =>
    void pinning
      .change({ _tag: "Attach", alias: name, functionId, revisionId: next, agent, expectedRevision: revisionId })
      .then((ok) => ok && setUpdating(false))
  const openOriginal = (
    <Button
      hint="Opens the library’s function, to change it or see who can use it."
      onClick={() => open({ view: "library", item: { source: "library", functionId } })}
    >
      Open in library
    </Button>
  )
  return (
    <div className="flex min-w-0 flex-col gap-4" data-function-detail={name}>
      <Heading
        title={<span className="font-mono">{name}</span>}
        badges={
          <>
            <Badge>Library</Badge>
            {row.updateAvailable && <Badge tone="accent">Update available</Badge>}
          </>
        }
        meta={`Attached for ${agent === null ? (branch.workshop ? "this workshop" : "every agent") : agentName(branch, agent)}${
          definition.name === name ? "" : `, from the library’s “${definition.name}”`
        }. ${originText(source.revision)}.`}
      />
      <Outdated loaded={loaded} />
      {row.blocked === "deleted" && (
        <Alert tone="warning" title="Agents can’t call this one" actions={openOriginal}>
          Its library original was deleted. Put it back in the library, or detach it here.
        </Alert>
      )}
      {problem && (
        <Alert tone="warning" title={problem.title}>
          {problem.text} To give it to another agent, attach it again from the library.
        </Alert>
      )}
      <Actions>
        {row.updateAvailable && (
          <Button
            hint="Shows what the library’s newest revision changes, before this chat uses it."
            aria-pressed={updating}
            className={pressedButtonClass}
            onClick={() => setUpdating(!updating)}
          >
            Review update
          </Button>
        )}
        {row.blocked === null && openOriginal}
        <Button
          variant="ghost"
          hint="Takes it out of this chat. The library keeps it."
          pending={action.pending}
          onClick={() => void action.change({ _tag: "Detach", alias: name, agent, expectedRevision: revisionId })}
        >
          Detach
        </Button>
      </Actions>
      <ErrorAlert error={action.error} title="Not changed" />
      {updating && row.updateAvailable && (
        <InlinePanel title="Library’s newest revision" onClose={() => setUpdating(false)} className="p-3">
          <RevisionPreview
            ctx={ctx}
            place={`update:${functionId}:${original.revisionId}`}
            name={name}
            agent={agent}
            current={definition}
            read={async () => {
              const newest = await readLibrary(ctx.run, functionId, original.revisionId)
              return newest.ok ? { ok: true, value: newest.value.source } : newest
            }}
            use={{
              label: "Update to this revision",
              hint: "This chat uses it from the next reply. Other chats keep what they pinned.",
              pending: pinning.pending,
              error: pinning.error,
              run: () => pin(original.revisionId)
            }}
          />
        </InlinePanel>
      )}
      <DefinitionView
        ctx={ctx}
        definition={definition}
        revisionId={revisionId}
        target={{ kind: "branch", ...branch.at }}
        name={name}
        agent={agent}
        attachment={{ alias: name, functionId }}
      />
      <Disclosure title="Library revisions" lazy hint="Shows the library’s revisions, to pin another.">
        <LibraryHistory
          ctx={ctx}
          functionId={functionId}
          name={name}
          agent={agent}
          current={{ revisionId, definition }}
          use={
            row.blocked === "deleted"
              ? undefined
              : {
                  label: "Pin this revision",
                  hint: "This chat uses this revision from the next reply.",
                  pending: pinning.pending,
                  error: pinning.error,
                  run: pin
                }
          }
        />
      </Disclosure>
    </div>
  )
}

/** The library's revisions of a function, for its own page and for a chat that pinned one. */
function LibraryHistory({
  ctx,
  functionId,
  ...rest
}: { functionId: FunctionId } & Omit<Parameters<typeof FunctionHistory>[0], "place" | "list" | "read">) {
  return (
    <FunctionHistory
      ctx={ctx}
      place={`history:library:${functionId}`}
      list={(offset) => ctx.run((client) => client("ListLibraryFunctionHistory", { functionId, offset }))}
      read={async (revisionId) => {
        const result = await readLibrary(ctx.run, functionId, revisionId)
        return result.ok ? { ok: true, value: result.value.source } : result
      }}
      {...rest}
    />
  )
}

/** Before a library function is taken away: how many chats have it now. */
function AttachedNow({ ctx, functionId }: { ctx: FunctionsContext; functionId: FunctionId }) {
  const count = useLoaded(`attached:${functionId}`, ctx.version, () =>
    ctx.run((client) => client("CountFunctionAttachments", { functionId }))
  )
  const some = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`
  return (
    <p role="status" className="text-sm">
      {count.value
        ? count.value.chats === 0
          ? "No story or workshop shows it attached now. Chats in the bin aren’t counted."
          : `Attached now in ${some(count.value.chats, "story or workshop", "stories and workshops")}, on ${some(count.value.branches, "branch", "branches")}. Chats in the bin aren’t counted.`
        : count.error
          ? `Where it’s attached couldn’t be counted: ${count.error.message}`
          : "Counting where it’s attached…"}
    </p>
  )
}

function LibraryDetail({ ctx, open, functionId }: DetailProps & { functionId: FunctionId }) {
  const loaded = useLoaded(`library:${functionId}`, ctx.version, () => readLibrary(ctx.run, functionId))
  const action = useLibraryChange(ctx)
  // Its own, so its refusal shows beside the revision it was for.
  const restoring = useLibraryChange(ctx)
  const [panel, setPanel] = useState<"attach" | "duplicate" | null>(null)
  const [asking, setAsking] = useState<"delete" | "purge" | null>(null)
  const back = () => open({ view: "library", item: null })
  const leave = useWhileHere(open)
  const draftKey = `function:library:${functionId}`
  const { changed: unsaved } = useDefinitionDraft(
    draftKey,
    loaded.value?.source.definition ?? null,
    loaded.value?.function.revisionId ?? null
  )
  const create = createInLibrary(ctx)
  if (!loaded.value || isGone(loaded))
    return (
      <Reading
        loaded={loaded}
        gone="This function isn’t in your library"
        back={back}
        kept={
          <KeptDraft
            draftKey={draftKey}
            name={loaded.value?.function.name ?? ""}
            definition={null}
            revisionId={null}
            why="The function you were changing was erased from your library. You can save your changes as a new one."
            create={create}
            open={open}
          />
        }
      />
    )
  const { function: entry, source } = loaded.value
  const { definition } = source
  const { revisionId, name } = entry
  const { branch } = ctx
  // What it calls can only be checked in a chat, which the attach form does.
  const alone = { ...ctx, branch: null }
  const target = { kind: "library" as const, functionId }
  const archived = entry.archivedAt !== null
  const deleted = entry.deletedAt !== null
  return (
    <div className="flex min-w-0 flex-col gap-4" data-function-detail={name}>
      <Heading
        title={<span className="font-mono">{name}</span>}
        badges={deleted ? <Badge>Deleted</Badge> : archived && <Badge>Archived</Badge>}
        meta={originText(source.revision)}
      />
      <Outdated loaded={loaded} />
      <Actions>
        {deleted ? (
          <>
            <Button
              hint="Puts it back in your library. Chats that attached it can call it again."
              pending={action.pending}
              onClick={() => void action.change({ _tag: "Undelete", functionId })}
            >
              Put back
            </Button>
            <Button
              variant="ghost"
              hint="Erases it and all its revisions, for every chat that attached it too. It can’t be undone."
              onClick={() => setAsking("purge")}
            >
              Erase for good
            </Button>
          </>
        ) : (
          <>
            {branch && (
              <Toggle
                panel="attach"
                open={panel}
                setOpen={setPanel}
                hint="Lets this chat’s agents call exactly this revision."
              >
                <Icon name="pin" />
                {branch.workshop ? "Attach to this workshop" : "Attach to this story"}
              </Toggle>
            )}
            <Toggle
              panel="duplicate"
              open={panel}
              setOpen={setPanel}
              hint="Makes a separate library function from the saved version."
            >
              Duplicate
            </Toggle>
            <Button
              hint={
                archived
                  ? "Lists it with the others again."
                  : "Puts it away in your library. Chats that attached it keep it."
              }
              pending={action.pending}
              onClick={() =>
                void action.change({
                  _tag: "SetArchived",
                  functionId,
                  archived: !archived,
                  expectedRevision: revisionId
                })
              }
            >
              {archived ? "Take out of the archive" : "Archive"}
            </Button>
            <Button
              variant="ghost"
              hint="Takes it out of your library. It stops working in every chat that attached it."
              onClick={() => setAsking("delete")}
            >
              Delete
            </Button>
          </>
        )}
      </Actions>
      {asking === null && <ErrorAlert error={action.error} title="Not changed" />}
      {deleted && (
        <KeptDraft
          draftKey={draftKey}
          name={name}
          taken
          definition={definition}
          revisionId={revisionId}
          why="The function was deleted. Put it back to go on with them, or save them as a new function."
          create={create}
          open={open}
        />
      )}
      {branch && !deleted && panel === "attach" && (
        <AttachForm
          // A newer revision is another choice.
          key={revisionId}
          ctx={ctx}
          draftKey={`function-attach:${branchKey(branch)}:${functionId}`}
          branch={branch}
          functionId={functionId}
          revisionId={revisionId}
          definition={definition}
          onClose={() => setPanel(null)}
          open={open}
        />
      )}
      {!deleted && panel === "duplicate" && (
        <DuplicateForm
          draftKey={`function-copy:library:${functionId}`}
          name={name}
          about="The copy has a history of its own."
          onClose={() => setPanel(null)}
          duplicate={async (run, copy) => {
            const result = await run((client) =>
              client("ChangeLibraryFunction", { change: { _tag: "Duplicate", functionId, revisionId, name: copy } })
            )
            ctx.changed()
            return result.ok && result.value
              ? { view: "library", item: { source: "library", functionId: result.value.functionId } }
              : null
          }}
          open={open}
        />
      )}
      {deleted ? (
        <DefinitionView ctx={alone} definition={definition} revisionId={revisionId} target={target} />
      ) : (
        <DefinitionEditor
          ctx={alone}
          draftKey={draftKey}
          definition={definition}
          revisionId={revisionId}
          target={target}
          message
          saveHint="Saves a new revision. Chats keep the one they pinned until you update them."
          onSave={async (run, next, base, message) => {
            const result = await run((client) =>
              client("ChangeLibraryFunction", {
                change: {
                  _tag: "Revise",
                  functionId,
                  definition: next,
                  expectedRevision: base!,
                  ...(message.trim() === "" ? {} : { message: message.trim() })
                }
              })
            )
            await loaded.reload()
            ctx.changed()
            return result.ok ? (result.value?.revisionId ?? null) : null
          }}
        />
      )}
      <Disclosure title="History" lazy hint="Shows every saved revision.">
        <LibraryHistory
          ctx={alone}
          functionId={functionId}
          name={name}
          current={{ revisionId, definition }}
          use={
            deleted
              ? undefined
              : {
                  label: "Restore this revision",
                  hint: "Makes it the library’s newest again. Chats keep the one they pinned.",
                  pending: restoring.pending,
                  error: restoring.error,
                  run: (earlier) =>
                    void restoring.change({
                      _tag: "RestoreRevision",
                      functionId,
                      revisionId: earlier,
                      expectedRevision: revisionId
                    })
                }
          }
        />
      </Disclosure>
      <ConfirmDialog
        open={asking === "delete"}
        onOpenChange={(next) => !next && setAsking(null)}
        title={`Delete “${name}” from your library?`}
        description="It stops working in every story and workshop that attached it, until you put it back. You’ll find it under Deleted."
        confirmLabel="Delete"
        confirmHint="Takes it out of your library."
        pending={action.pending}
        onConfirm={() =>
          void action
            .change({ _tag: "Delete", functionId, expectedRevision: revisionId })
            .then((ok) => ok && setAsking(null))
        }
      >
        {asking === "delete" && <AttachedNow ctx={ctx} functionId={functionId} />}
        {unsaved && (
          <Alert tone="warning" title="Your unsaved changes aren’t saved with it">
            They stay with the deleted function until you save them as a new one or discard them.
          </Alert>
        )}
        <ErrorAlert error={action.error} title="Not deleted" />
      </ConfirmDialog>
      <ConfirmDialog
        open={asking === "purge"}
        onOpenChange={(next) => !next && setAsking(null)}
        title={`Erase “${name}” for good?`}
        description="Every revision of it is erased, and it stops working for good in every story and workshop that attached it. This can’t be undone."
        confirmLabel="Erase for good"
        confirmHint="Erases the function and its history."
        pending={action.pending}
        onConfirm={() =>
          void action.change({ _tag: "Purge", functionId }).then((ok) => {
            if (!ok) return
            setAsking(null)
            // What was typed over it has nowhere else to show.
            if (!unsaved) leave({ view: "library", item: null })
          })
        }
      >
        {asking === "purge" && <AttachedNow ctx={ctx} functionId={functionId} />}
        {unsaved && (
          <Alert tone="warning" title="You have unsaved changes to it">
            Save them as a new function, or discard them, before you leave this page.
          </Alert>
        )}
        <ErrorAlert error={action.error} title="Not erased" />
      </ConfirmDialog>
    </div>
  )
}
