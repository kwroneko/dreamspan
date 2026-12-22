// What a request offered a run's scripts and its model (spec/JAVASCRIPT.md §3), as pages show it:
// the Request Inspector from a run's frozen record, and later a preview from a plan. It names what
// can be called. It never carries a script's or a stored function's source, nor a tool's schema:
// the definitions sent are `RequestTools`, by attempt.
import { Schema } from "effect"
import { JavaScriptMode } from "./javaScriptMode.ts"

export const JavaScriptOffer = Schema.Struct({
  /** The mode the run used. Null: its record can't be read. */
  mode: Schema.NullOr(JavaScriptMode),
  /** Where the mode was chosen; a subagent's is its parent's. Absent: the record doesn't say. */
  source: Schema.optionalKey(
    Schema.Literals(["stage", "workshop", "chat", "account", "release", "no_tools", "unread"])
  ),
  /** The inherited mode that couldn't be used, for whatever reason: the run kept direct calls. */
  withheld: Schema.optionalKey(JavaScriptMode),
  /** Whose offer it is, where not the reply's or stage's own. A fork's requests repeat its parent's definitions. */
  actor: Schema.optionalKey(Schema.Literals(["subagent", "fork"])),
  /** What this actor's scripts could call, never its parent's. Null: off, or not recorded. */
  callable: Schema.NullOr(
    Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          /** The MCP server it's from. */
          server: Schema.optionalKey(Schema.String)
        })
      ),
      /** Stored functions by name; null where none could be called. */
      functions: Schema.NullOr(Schema.Array(Schema.String))
    })
  ),
  /** The controls called natively, never from a script. Null: off, or not recorded. */
  controls: Schema.NullOr(Schema.Array(Schema.String)),
  /** Direct tools of this actor's own that wait for a loading call, and how they then reach the model. */
  loading: Schema.optionalKey(
    Schema.Struct({ how: Schema.Literals(["native", "dispatcher"]), names: Schema.Array(Schema.String) })
  ),
  /** Names in its definitions that this actor can't call itself: a fork's, declared for its parent. */
  refused: Schema.optionalKey(Schema.Array(Schema.String))
})
export type JavaScriptOffer = typeof JavaScriptOffer.Type

/** Whether scripts took part, or may have: then only recorded definitions say what was sent. */
export const usesScripts = (offer: Pick<JavaScriptOffer, "mode"> | undefined): boolean =>
  offer !== undefined && offer.mode !== "off"
