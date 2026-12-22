// What `change_chat` can be given for a story's workflow and model: the workflows there are, and the
// models the chat's own picker offers (`list_chat_options`). Read from what is stored: no provider is
// asked, and a row holds only the ids to pass on and the names the user sees.
import { CurrentUser } from "@dreamspan/shared/api.ts"
import { BUILTIN_WORKFLOWS } from "@dreamspan/shared/builtins/workflows.ts"
import type { WorkflowDoc } from "@dreamspan/shared/docs/workflow.ts"
import { isImageOnlyModel } from "@dreamspan/shared/providers.ts"
import { Effect, Schema } from "effect"
import { makeCommand, type Command } from "../commands.ts"
import { Reader } from "../db/Database.ts"
import { Providers } from "../providers/Providers.ts"
import type { Registry } from "../registry.ts"
import { pageRows } from "./exposures/cardSources.ts"
import { pickerName } from "./setupInUse.ts"

const ChatOptionsInput = Schema.Struct({
  kind: Schema.Literals(["workflows", "models"]),
  query: Schema.String,
  offset: Schema.Int,
  limit: Schema.Int,
  /** Whether the user's own workflows may be named; the app's always are. */
  ownWorkflows: Schema.Boolean
})

export interface ChatOptions {
  readonly entries: ReadonlyArray<Row>
  readonly remaining: number
  readonly nextOffset: number | null
}

type Asked = typeof ChatOptionsInput.Type
type Row = Readonly<Record<string, unknown>>

/** The rows with every word of the search in them, from `offset`, as many as a result holds. */
const page = <T, E, R>(
  rows: ReadonlyArray<T>,
  { query, offset, limit }: Asked,
  words: (row: T) => ReadonlyArray<string>,
  shown: (row: T) => Effect.Effect<Row, E, R>
) =>
  Effect.gen(function* () {
    const wanted = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
    const found = rows.filter((row) => {
      const text = words(row).join(" ").toLocaleLowerCase()
      return wanted.every((word) => text.includes(word))
    })
    const { entries } = pageRows(yield* Effect.forEach(found.slice(offset, offset + limit), shown), 0)
    const next = offset + entries.length
    const remaining = Math.max(0, found.length - next)
    return { entries, remaining, nextOffset: remaining > 0 ? next : null } satisfies ChatOptions
  })
const cut = (text: string) => (text.length > 240 ? `${text.slice(0, 240)}…` : text)
const stagesOf = (doc: Pick<WorkflowDoc, "stages">) =>
  doc.stages.filter((stage) => stage.enabled).map((stage) => stage.name)

export const installChatOptions = (commands: Registry<Command>) =>
  Effect.gen(function* () {
    const reader = yield* Reader
    const providers = yield* Providers
    const workflows = (input: Asked) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        const builtIn = BUILTIN_WORKFLOWS.map((entry) => ({
          name: entry.label,
          row: Effect.succeed<Row>({
            id: entry.ref,
            name: entry.label,
            builtIn: true,
            description: cut(entry.description),
            stages: stagesOf(entry.doc)
          })
        }))
        const listed = input.ownWorkflows
          ? yield* reader.ListLibrary({ userId, kind: "workflow", tag: null, archived: false })
          : []
        const own = listed.map(({ id, label: name }) => ({
          name,
          row: reader.GetRef({ userId, refId: id }).pipe(
            Effect.map(({ doc }): Row => {
              const { description, stages } = doc as unknown as WorkflowDoc
              return {
                id,
                name,
                ...(description ? { description: cut(description) } : {}),
                stages: stagesOf({ stages })
              }
            }),
            // Deleted since it was listed: its name is all there is to say.
            Effect.catchTag("NotFound", () => Effect.succeed<Row>({ id, name }))
          )
        }))
        return yield* page(
          [...builtIn, ...own],
          input,
          ({ name }) => [name],
          ({ row }): Effect.Effect<Row, unknown> => row
        )
      })
    /** As the chat's model picker lists them: no hidden, withdrawn or image-only model, no connection that is off. */
    const models = (input: Asked) =>
      Effect.gen(function* () {
        const userId = (yield* CurrentUser).id
        const kinds = providers.kinds()
        const connections = (yield* reader.ListConnections({ userId })).filter(
          (connection) =>
            !connection.disabled &&
            !kinds.some((kind) => kind.id === connection.kind && (kind.decisions || kind.imageOnly))
        )
        const rows = yield* Effect.forEach(connections, (connection) =>
          reader.ListModels({ userId, connectionId: connection.id, includeHidden: false }).pipe(
            Effect.map((listed) =>
              listed
                .filter((model) => typeof model.missingSince !== "number" && !isImageOnlyModel(model))
                .map((model) => {
                  const name = pickerName(model, connection)
                  return {
                    connection: connection.id,
                    connectionName: connection.name,
                    model: model.id,
                    name,
                    ...(name === model.key ? {} : { key: model.key })
                  }
                })
            ),
            // The connection was deleted since it was listed.
            Effect.catchTag("NotFound", () => Effect.succeed([]))
          )
        )
        return yield* page(
          rows.flat(),
          input,
          (row) => [row.connectionName, row.name, row.key ?? ""],
          (row) => Effect.succeed<Row>(row)
        )
      })
    yield* commands.register(
      makeCommand({
        id: "chat.options",
        description: "The workflows or models a chat can use, by the names the user sees.",
        input: ChatOptionsInput,
        output: Schema.Unknown,
        execute: (input): Effect.Effect<ChatOptions, unknown, CurrentUser> =>
          input.kind === "workflows" ? workflows(input) : models(input)
      })
    )
  })
