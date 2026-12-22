// Errors that cross to the client. Storage and provider failures keep their tags all
// the way to the UI, so the client can react to each (reload a stale form, ask for a key).
import { Schema } from "effect"

/** Missing, deleted, or someone else's: the three are indistinguishable on purpose. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  entity: Schema.String,
  id: Schema.String
}) {}

/** Optimistic concurrency: the row moved on since the caller read it (DATA-MODEL §10). */
export class StaleWrite extends Schema.TaggedError<StaleWrite>()("StaleWrite", {
  entity: Schema.String,
  id: Schema.String,
  expected: Schema.Int,
  actual: Schema.Int
}) {}

/**
 * A message was sent under a tip that's no longer the chat's active leaf: another tab or
 * a reply moved on. Sending again under `activeLeafSlotId`, or as a branch, is the client's call.
 */
export class LeafMoved extends Schema.TaggedError<LeafMoved>()("LeafMoved", {
  chatId: Schema.String,
  activeLeafSlotId: Schema.NullOr(Schema.String)
}) {}

/**
 * An Auto turn wasn't started: since the turn before it, something its run didn't cause changed
 * what it would send (`changed`: the branch; `settings`: the configuration), the token isn't the
 * one that turn handed back (`replayed`), or the server no longer knows the run (`expired`).
 * Nothing was sent.
 */
export class AutoRefused extends Schema.TaggedError<AutoRefused>()("AutoRefused", {
  reason: Schema.Literals(["changed", "settings", "replayed", "expired"])
}) {}

/** A model with this key already exists on the connection. */
export class ModelKeyTaken extends Schema.TaggedError<ModelKeyTaken>()("ModelKeyTaken", {
  connectionId: Schema.String,
  key: Schema.String
}) {}

/** The operation needs a role the user doesn't have. */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  message: Schema.String
}) {}

const AccountRejectedReason = Schema.Literals([
  "handle_taken",
  "invalid_handle",
  "weak_password",
  "wrong_password",
  /** The last enabled admin can't be disabled: nobody could manage the instance. */
  "last_admin",
  /** An admin without a password of their own creates no accounts: they'd be locked out. */
  "own_password_first",
  "throttled",
  /** Accounts and passwords belong to the reverse proxy in proxy mode. */
  "proxy_mode"
])
type AccountRejectedReason = typeof AccountRejectedReason.Type

/** An account change or login that can't be done as asked (DESIGN §10.1). */
export class AccountRejected extends Schema.TaggedError<AccountRejected>()("AccountRejected", {
  reason: AccountRejectedReason,
  message: Schema.String
}) {}

/** Something failed on the server that the client can't act on; details stay in the server log. */
export class ServerError extends Schema.TaggedError<ServerError>()("ServerError", {
  message: Schema.String
}) {}

export const ProviderErrorReason = Schema.Literals([
  /** The connection can't be used as configured: no key, an unreadable secret, a route the API can't take. */
  "unusable",
  "budget_held",
  "auth",
  "rate_limited",
  "overloaded",
  "context_overflow",
  "length_cutoff",
  "refused",
  "bad_request",
  "network",
  /** The provider sent nothing for the connection's idle limit (spec/AGENTIC.md §12.5). */
  "no_response",
  "aborted",
  "unknown"
])
export type ProviderErrorReason = typeof ProviderErrorReason.Type

/** A model request or connection check that failed (spec/PROVIDERS.md §7.1). */
export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", {
  reason: ProviderErrorReason,
  message: Schema.String,
  status: Schema.NullOr(Schema.Int),
  retryAfterMs: Schema.NullOr(Schema.Number),
  /** A refusal's category, where the provider gives one (Anthropic's stop_details). */
  category: Schema.NullOr(Schema.String),
  /** Whether the model had already produced output; such failures are never retried. */
  afterTokens: Schema.Boolean,
  /** For a context-length error, the limit the provider stated in it, when it states one. */
  contextLimit: Schema.optionalKey(Schema.Int),
  /** For an output-limit error, the max output tokens the provider stated in it, when it states one. */
  outputLimit: Schema.optionalKey(Schema.Int)
}) {}

export class EffectUndoRefused extends Schema.TaggedError<EffectUndoRefused>()("EffectUndoRefused", {
  message: Schema.String,
  /** The unconfirmed creation Undo can be retried with binAnyway. */
  binConfirmation: Schema.optionalKey(
    Schema.Struct({
      changed: Schema.Boolean,
      chats: Schema.Int,
      /** What still uses the item, each named for the user. */
      uses: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
}) {}
