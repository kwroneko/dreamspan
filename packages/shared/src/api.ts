import { PluginApi } from "./plugins.ts"
import { FunctionsApi } from "./functionsApi.ts"
import { BoardsApi } from "./boardsApi.ts"
import { FunctionTestApi } from "./functionTestApi.ts"
import { WorkflowApi } from "./workflowApi.ts"
import { UpdateApi } from "./updates.ts"
import { ExternalMediaApi } from "./externalMedia.ts"
import { SavedMediaApi } from "./savedMedia.ts"
import { WorkshopApi } from "./workshopApi.ts"
import { FilesQuotaApi } from "./filesQuotaApi.ts"
import { FilesApi } from "./filesApi.ts"
import { SplitChatApi } from "./splitChat.ts"
import { MessageSelectionApi } from "./messageSelectionApi.ts"
import { ChatContextsApi } from "./contextsApi.ts"
import { ChatThreadsApi } from "./threadsApi.ts"
import { ChatMergeApi } from "./mergeApi.ts"
import { CostSettings, CostRules } from "@dreamspan/shared/costFormulas.ts"
import { SnippetsApi } from "./snippetsApi.ts"
import { HistoryApi } from "./historyApi.ts"
import { MessagesApi, MoveApi } from "./messagesApi.ts"
import { ExportFormatInfo, MAX_PRESET_BYTES } from "./libraryImport.ts"
import { StSettingsImport } from "./modelSettings.ts"
import {
  LcmApi,
  LcmSettingsInvalid,
  ResetSummariesApi,
  SummaryDraftStateApi,
  SummaryRequestApi,
  SummarySwipesApi
} from "./lcm.ts"
import { ModelChoice } from "./lcmSettings.ts"
// The client-facing contract. Every UI action is an RPC in this group (DESIGN §7.7).
import { Context, Schema } from "effect"
import { DatabaseStartup } from "./databaseStartup.ts"
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc"
import { BinItem } from "./bin.ts"
import { ChatApi, ChatEventsApi, CustomCssApi, MessageVersionApi } from "./chatApi.ts"
import { AgentApi } from "./agentApi.ts"
import { DecisionApi } from "./decisionApi.ts"
import { ThinkingApi } from "./thinkingApi.ts"
import { AgentHistoryApi } from "./agentHistoryApi.ts"
import { ConnectionTest, ProviderListApi } from "./providerApi.ts"
import { DiscountRouterApi } from "./discountRouterApi.ts"
import { McpApi } from "./mcpApi.ts"
import { ChatSetupApi, ShellUpdatesApi } from "./chatSetupApi.ts"
import { StImportApi, StImportPlanApi } from "./stImportApi.ts"
import { BinApi } from "./binApi.ts"
import { ComposerApi, ComposerLibraryApi } from "./composerApi.ts"
import { NoticeApi } from "./noticeApi.ts"
import { DraftPreviewApi, InspectorApi } from "./inspectorApi.ts"
import { User, UserAccount, UserId, UserRole } from "./domain.ts"
import { TextSearchApi } from "./textSearchApi.ts"
import {
  EditorApi,
  OwnTurnNoteApi,
  SharedNoteRefsApi,
  DeleteLorebookApi,
  WorkshopPresetApi,
  ForkMergeApi,
  GalleryApi,
  CardArchiveApi,
  PanelApprovalApi
} from "./editorApi.ts"
import { CardSourcesApi } from "./cardSources.ts"
import { BlindChatsApi } from "./blind.ts"
import { PanelDataApi } from "./panelDataApi.ts"
import { PersonaLockApi } from "./personaLockApi.ts"
import { DraftChatApi } from "./draftChatApi.ts"
import {
  AccountRejected,
  Forbidden,
  ModelKeyTaken,
  NotFound,
  ProviderError,
  ServerError,
  StaleWrite
} from "./errors.ts"
import {
  Connection,
  ConnectionId,
  ConnectionSettings,
  Credential,
  CredentialId,
  Model,
  ModelUse,
  ModelId,
  ModelIds,
  ModelOverrides,
  ProviderKind,
  ProviderKindInfo,
  ProxyMode
} from "./providers.ts"
import { ModelPatches, ModelPatchResult } from "./modelPatch.ts"
import {
  COUNT_TOKENS_CHARS,
  COUNT_TOKENS_TEXTS,
  GenerationDefaults,
  GenerationDefaultsChange,
  TokenCountingChoice,
  TokenizerInfo
} from "./generation.ts"
import { LlmRequest } from "./usage.ts"
import { EntityKind, LibraryRef } from "./library.ts"

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  message: Schema.String
}) {}

/** The authenticated user, provided to every handler by the `Authentication` middleware. */
export class CurrentUser extends Context.Service<CurrentUser, User>()("rp/CurrentUser") {}

export class Authentication extends RpcMiddleware.Service<Authentication, { provides: CurrentUser }>()(
  "rp/Authentication",
  { error: Unauthorized }
) {}

/**
 * How the caller is signed in (DESIGN §10.1). `session`: logged in, so logging out applies.
 * `local`: no account has a password, so loopback and ALLOWED_IPS are the local admin
 * without logging in. `loopback`: LOOPBACK_REQUIRES_LOGIN is off. `proxy`: the reverse proxy
 * names the user, and signs them out.
 */
const SessionVia = Schema.Literals(["session", "local", "loopback", "proxy"])

export class Session extends Schema.Class<Session>("Session")({
  user: User,
  via: SessionVia
}) {}

export class Health extends Schema.Class<Health>("Health")({
  version: Schema.String,
  uptimeMs: Schema.Number,
  /** Event-loop delay on the server's main thread over the last minute: the worst one-second p99. */
  eventLoopP99Ms: Schema.Number,
  /** The longest single event-loop delay over the last minute. */
  eventLoopMaxMs: Schema.Number,
  readers: Schema.Int
}) {}

export { ConnectionTest, ConnectionTestReply } from "./providerApi.ts"

export class ModelRefresh extends Schema.Class<ModelRefresh>("ModelRefresh")({
  added: Schema.Int,
  updated: Schema.Int,
  missing: Schema.Int,
  route: Schema.NullOr(Schema.String)
}) {}

/** The instance's outbound network settings (spec/PROVIDERS.md §6.2). The proxy never shows credentials. */
export class NetworkSettings extends Schema.Class<NetworkSettings>("NetworkSettings")({
  proxy: Schema.NullOr(Schema.String),
  bypass: Schema.Array(Schema.String),
  /** Non-admins' connections can't go direct or through their own proxy. */
  forceProxy: Schema.Boolean
}) {}

export class InvalidNetworkSettings extends Schema.TaggedError<InvalidNetworkSettings>()("InvalidNetworkSettings", {
  problems: Schema.Array(Schema.String)
}) {}

const StorageErrors = [NotFound, ServerError] as const

/**
 * Every RPC but the fork merges. The server implements it with one handler layer and
 * ForkMergeApi with another: a single layer over all of AppApi exceeds TypeScript's
 * instantiation depth (TS2589) in `toLayer`'s handler inference.
 */
export class AppCoreApi extends RpcGroup.make(
  Rpc.make("Health", { success: Health }),
  Rpc.make("Whoami", { success: User }),
  /** The caller's user and how they're signed in, so the client knows whether login applies. */
  Rpc.make("GetSession", { success: Session, error: Unauthorized }),
  // --- Accounts (DESIGN §10.1). No sign-up: an admin creates accounts. Login and logout
  // are HTTP (POST /auth/login, /auth/logout), since they set a cookie.
  Rpc.make("ListUsers", { success: Schema.Array(UserAccount), error: Schema.Union([Forbidden, ServerError]) }),
  Rpc.make("CreateUser", {
    payload: { handle: Schema.String, displayName: Schema.String, role: UserRole, password: Schema.String },
    success: UserAccount,
    error: Schema.Union([Forbidden, AccountRejected, ServerError])
  }),
  /**
   * Your own password, with the current one if you have one; an admin can set anyone's.
   * Ends every session of that user, the caller's included: log in again with the new one.
   */
  Rpc.make("SetPassword", {
    payload: { userId: UserId, currentPassword: Schema.NullOr(Schema.String), newPassword: Schema.String },
    success: Schema.Void,
    error: Schema.Union([Forbidden, NotFound, AccountRejected, ServerError])
  }),
  /** Disabling ends the user's sessions. The last enabled admin can't be disabled. */
  Rpc.make("SetUserDisabled", {
    payload: { userId: UserId, disabled: Schema.Boolean },
    success: UserAccount,
    error: Schema.Union([Forbidden, NotFound, AccountRejected, ServerError])
  }),
  // --- Connections and models (spec/PROVIDERS.md §2, §3). Keys go in, never out.
  /** The provider kinds a connection can use, built-in and from plugins, in picker order. */
  Rpc.make("ListProviderKinds", { success: Schema.Array(ProviderKindInfo) }),
  Rpc.make("GetCostSettings", { success: CostSettings, error: ServerError }),
  Rpc.make("SetCostSettings", {
    payload: { expectedRevision: Schema.Int, rules: CostRules },
    success: CostSettings,
    error: Schema.Union([StaleWrite, NotFound, ServerError])
  }),
  Rpc.make("ListConnections", { success: Schema.Array(Connection), error: ServerError }),
  /**
   * Uses an existing credential, or a key typed for it, which becomes a credential named
   * after the connection and bound to its host.
   */
  Rpc.make("CreateConnection", {
    payload: {
      /** The provider chosen; left out, the kind's default provider. The kind is its API type. */
      provider: Schema.optionalKey(Schema.String),
      kind: ProviderKind,
      settings: ConnectionSettings,
      apiKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
      credentialId: Schema.optionalKey(Schema.NullOr(CredentialId))
    },
    success: Connection,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("UpdateConnection", {
    payload: { connectionId: ConnectionId, settings: ConnectionSettings, expectedRowVersion: Schema.Int },
    success: Connection,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /** Disables or re-enables a connection without deleting it; disabled connections' models disappear everywhere. */
  Rpc.make("SetConnectionDisabled", {
    payload: { connectionId: ConnectionId, disabled: Schema.Boolean, expectedRowVersion: Schema.Int },
    success: Connection,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /**
   * A key typed for a connection: a new credential bound to its host, or null for no key.
   * Nothing returns a key: only its last 4 characters show.
   */
  Rpc.make("SetConnectionKey", {
    payload: { connectionId: ConnectionId, apiKey: Schema.NullOr(Schema.String), expectedRowVersion: Schema.Int },
    success: Connection,
    error: Schema.Union([ProviderError, StaleWrite, ServerError])
  }),
  /** Chooses which saved credential this connection uses, or none. */
  Rpc.make("SetConnectionCredential", {
    payload: { connectionId: ConnectionId, credentialId: Schema.NullOr(CredentialId) },
    success: Connection,
    error: Schema.Union([NotFound, ServerError])
  }),
  // --- Credentials (spec/PROVIDERS.md §5): keys stored once and shared across connections.
  Rpc.make("ListCredentials", { success: Schema.Array(Credential), error: ServerError }),
  Rpc.make("CreateCredential", {
    payload: { name: Schema.String, apiKey: Schema.String },
    success: Credential,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("RenameCredential", {
    payload: { credentialId: CredentialId, name: Schema.String },
    success: Credential,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** A new key for this credential: every connection using it gets the new key. */
  Rpc.make("ReplaceCredentialKey", {
    payload: { credentialId: CredentialId, apiKey: Schema.String },
    success: Credential,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("DeleteCredential", {
    payload: { credentialId: CredentialId },
    success: Schema.Void,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Replaces the custom headers. Only their names ever come back. */
  Rpc.make("SetConnectionHeaders", {
    payload: {
      connectionId: ConnectionId,
      headers: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
      expectedRowVersion: Schema.Int
    },
    success: Connection,
    error: Schema.Union([ProviderError, StaleWrite, ServerError])
  }),
  Rpc.make("SetConnectionProxy", {
    payload: { connectionId: ConnectionId, mode: ProxyMode, url: Schema.NullOr(Schema.String) },
    success: Connection,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("DeleteConnection", {
    payload: { connectionId: ConnectionId },
    success: BinItem,
    error: Schema.Union([...StorageErrors])
  }),
  /**
   * Lists the connection's models and, given a model, sends it one short message: the user's
   * own request to this connection. Recorded with the connection's other requests.
   */
  Rpc.make("TestConnection", {
    payload: { connectionId: ConnectionId, modelId: Schema.optionalKey(Schema.NullOr(ModelId)) },
    success: ConnectionTest,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("RefreshModels", {
    payload: { connectionId: ConnectionId },
    success: ModelRefresh,
    error: Schema.Union([ProviderError, ServerError])
  }),
  Rpc.make("ListModels", {
    payload: { connectionId: ConnectionId, includeHidden: Schema.Boolean },
    success: Schema.Array(Model),
    error: Schema.Union([...StorageErrors])
  }),
  /** When each of the user's models last wrote a reply, for the model picker's Last used. */
  Rpc.make("ListModelUse", { success: Schema.Array(ModelUse), error: ServerError }),
  Rpc.make("AddUserModel", {
    payload: { connectionId: ConnectionId, key: Schema.String, overrides: ModelOverrides },
    success: Model,
    error: Schema.Union([NotFound, ModelKeyTaken, ServerError])
  }),
  Rpc.make("EditModel", {
    payload: { modelId: ModelId, overrides: ModelOverrides, expectedRowVersion: Schema.Int },
    success: Model,
    error: Schema.Union([NotFound, StaleWrite, ServerError])
  }),
  /**
   * Saves a context size a provider stated in its context-length error as the model's learned
   * size (`ModelOverrides.learned`), when the user asks; null forgets it.
   */
  Rpc.make("SaveLearnedContext", {
    payload: { modelId: ModelId, context: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) },
    success: Model,
    error: Schema.Union([...StorageErrors])
  }),
  /**
   * Saves an output limit a provider stated in a max-tokens error as the model's learned output
   * limit (`ModelOverrides.learnedOutput`), when the user asks; null forgets it. Also brings an
   * explicit reply length down to the learned limit when it exceeds it.
   */
  Rpc.make("SaveLearnedOutput", {
    payload: { modelId: ModelId, maxOutput: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))) },
    success: Model,
    error: Schema.Union([...StorageErrors])
  }),
  Rpc.make("SetModelHidden", {
    payload: { modelId: ModelId, hidden: Schema.Boolean },
    success: Model,
    error: Schema.Union([...StorageErrors])
  }),
  /**
   * Hides or shows several models in one change (the model list's bulk Hide and Show). NotFound,
   * changing none, when any isn't the user's. `changed` are those whose state changed: `!hidden`
   * on them is the Undo.
   */
  Rpc.make("SetModelsHidden", {
    payload: { modelIds: ModelIds, hidden: Schema.Boolean },
    success: Schema.Struct({ changed: Schema.Array(ModelId) }),
    error: Schema.Union([...StorageErrors])
  }),
  // --- Instance network settings, admins only (PROVIDERS §6.2).
  Rpc.make("GetNetworkSettings", { success: NetworkSettings, error: Forbidden }),
  /** `proxyUrl` omitted keeps the stored proxy; null removes it. */
  Rpc.make("SetNetworkSettings", {
    payload: {
      proxyUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
      bypass: Schema.Array(Schema.String),
      forceProxy: Schema.Boolean
    },
    success: NetworkSettings,
    error: Schema.Union([Forbidden, InvalidNetworkSettings, ServerError])
  }),
  // --- Usage (PROVIDERS §9).
  Rpc.make("ListLlmRequests", {
    payload: {
      limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })),
      /** The last row of the previous page; start times alone can tie. */
      before: Schema.NullOr(Schema.Struct({ startedAt: Schema.Number, id: Schema.String }))
    },
    success: Schema.Array(LlmRequest),
    error: ServerError
  }),
  // --- Library import (ARCHITECTURE.md §11). Files go in and out over HTTP
  // (POST /library/import, /library/export), since RPC messages are JSON.
  /** Data from the worker exporter registry, in preference order. */
  Rpc.make("ListExportFormats", { success: Schema.Array(ExportFormatInfo), error: ServerError }),
  /** The user's entries of one kind, forks included, by label. */
  Rpc.make("ListLibrary", {
    payload: {
      kind: EntityKind,
      archived: Schema.optionalKey(Schema.Boolean),
      withFilterData: Schema.optionalKey(Schema.Boolean)
    },
    success: Schema.Array(LibraryRef),
    error: ServerError
  }),
  // --- Generation (ARCHITECTURE.md §15).
  /** The model and preset the user's chats generate with when they don't choose. */
  Rpc.make("PreviewStSettings", {
    payload: {
      // Characters, never more than the file's UTF-8 bytes, so a file within the cap fits.
      text: Schema.String.check(Schema.isMaxLength(MAX_PRESET_BYTES)),
      surface: Schema.Literals(["model", "connection"])
    },
    success: StSettingsImport,
    error: ServerError
  }),
  Rpc.make("GetGenerationDefaults", { success: GenerationDefaults, error: ServerError }),
  /**
   * Each text's tokens with the tokenizer of the model chats generate with, or an approximation
   * that says so (ARCHITECTURE §6 "Text tokens"), for the counts the editors show. `model`: a
   * chat's own model, which counts instead (a message edited in that chat); without it, the
   * account's. `localOnly` bypasses the connection's provider counting setting.
   */
  Rpc.make("CountTokens", {
    payload: {
      texts: Schema.Array(Schema.String.check(Schema.isMaxLength(COUNT_TOKENS_CHARS))).check(
        Schema.isMaxLength(COUNT_TOKENS_TEXTS)
      ),
      model: Schema.optionalKey(ModelChoice),
      localOnly: Schema.optionalKey(Schema.Boolean)
    },
    success: Schema.Struct({ counts: Schema.Array(Schema.Int), tokenizer: TokenizerInfo }),
    error: ServerError
  }),
  /**
   * The user's connections whose token counts (editors' text, the next request's images) go
   * to a provider, and to which connection's (owner, 2026-11-02: off by default, since it sends
   * the text and images to that provider). A connection not listed counts on this server.
   */
  Rpc.make("GetTokenCounting", { success: Schema.Array(TokenCountingChoice), error: ServerError }),
  /**
   * Sets how a connection counts: `via` null counts on this server, else through that
   * connection's provider (the connection itself or another of the user's). NotFound when
   * either isn't the user's.
   */
  Rpc.make("SetTokenCounting", {
    payload: { connectionId: ConnectionId, via: Schema.NullOr(ConnectionId) },
    success: Schema.Array(TokenCountingChoice),
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Both defaults at once; NotFound when either isn't one of the user's own. */
  Rpc.make("SetGenerationDefaults", {
    payload: { defaults: GenerationDefaults },
    success: GenerationDefaults,
    error: Schema.Union([NotFound, ServerError])
  }),
  /** Only the defaults named, the others as stored; NotFound when one names what isn't the user's. */
  Rpc.make("ChangeGenerationDefaults", {
    payload: { change: GenerationDefaultsChange },
    success: GenerationDefaults,
    error: Schema.Union([NotFound, ServerError, LcmSettingsInvalid])
  })
)
  // --- Chats (chatApi.ts).
  .merge(ChatApi)
  // --- Chat setup, speakers and the send queue (chatSetupApi.ts).
  .merge(ChatSetupApi)
  // --- ST data folder import (stImportApi.ts).
  .merge(StImportApi)
  // --- The card and preset editors (editorApi.ts).
  .merge(EditorApi)
  .merge(SnippetsApi)
  // --- The recycle bin and the composer’s drafts (binApi.ts, composerApi.ts).
  .merge(BinApi)
  .merge(ComposerApi)
  // --- The request inspector (inspectorApi.ts).
  .merge(InspectorApi)
  .merge(LcmApi)
  .merge(HistoryApi)
  // --- Inserting messages anywhere in the history (messagesApi.ts).
  .merge(MessagesApi)
  .middleware(Authentication) {}

/** The fork merge RPCs (editorApi.ts), authenticated like the rest. */
export const AuthenticatedForkMergeApi = ForkMergeApi.middleware(Authentication)
export const AuthenticatedWorkshopPresetApi = WorkshopPresetApi.middleware(Authentication)

export const AuthenticatedCardArchiveApi = CardArchiveApi.middleware(Authentication)
/** The persona locked to a character (personaLockApi.ts, DESIGN §2.2). */
export const AuthenticatedPersonaLockApi = PersonaLockApi.middleware(Authentication)
/** The new-chat page's pending chat (draftChatApi.ts, DESIGN §2.1). */
export const AuthenticatedDraftChatApi = DraftChatApi.middleware(Authentication)

/** Card sources (cardSources.ts): browsing an archive through the server. */
export const AuthenticatedCardSourcesApi = CardSourcesApi.middleware(Authentication)
/** Blind roleplay chats (blind.ts): hidden card state and explicit reveal. */
export class AuthenticatedBlindChatsApi extends BlindChatsApi.middleware(Authentication) {}

export const AuthenticatedOwnTurnNoteApi = OwnTurnNoteApi.middleware(Authentication)
export const AuthenticatedSharedNoteRefsApi = SharedNoteRefsApi.middleware(Authentication)
export const AuthenticatedDeleteLorebookApi = DeleteLorebookApi.middleware(Authentication)

export const AuthenticatedGalleryApi = GalleryApi.middleware(Authentication)
export const AuthenticatedExternalMediaApi = ExternalMediaApi.middleware(Authentication)
/** Saved card media (savedMedia.ts): approved sites, approvals and lookups. */
export const AuthenticatedSavedMediaApi = SavedMediaApi.middleware(Authentication)
/** The custom CSS's copies of fonts and images (chatApi.ts `CustomCssCopies`). */
export const AuthenticatedCustomCssApi = CustomCssApi.middleware(Authentication)
export const AuthenticatedPanelApprovalApi = PanelApprovalApi.middleware(Authentication)
/** What a panel's scripts may read (panelDataApi.ts). */
export const AuthenticatedPanelDataApi = PanelDataApi.middleware(Authentication)
export const AuthenticatedSummaryRequestApi = SummaryRequestApi.middleware(Authentication)
export const AuthenticatedResetSummariesApi = ResetSummariesApi.middleware(Authentication)
export const AuthenticatedSummaryDraftStateApi = SummaryDraftStateApi.middleware(Authentication)
export const AuthenticatedSummarySwipesApi = SummarySwipesApi.middleware(Authentication)

export const AuthenticatedShellUpdatesApi = ShellUpdatesApi.middleware(Authentication)

/** The whole API: what the client calls and the server serves. */
export class AuthenticatedSplitChatApi extends SplitChatApi.middleware(Authentication) {}
/** Several messages at once: a multi-delete and its Undo (messageSelectionApi.ts). */
export class AuthenticatedMessageSelectionApi extends MessageSelectionApi.middleware(Authentication) {}
/** Separate contexts' away rows and their Undo (contextsApi.ts). */
export class AuthenticatedChatContextsApi extends ChatContextsApi.middleware(Authentication) {}
/** Parallel threads in one chat (threadsApi.ts). */
export class AuthenticatedChatThreadsApi extends ChatThreadsApi.middleware(Authentication) {}
/** Merging another chat into this one (mergeApi.ts). */
export class AuthenticatedChatMergeApi extends ChatMergeApi.middleware(Authentication) {}

/** The chat's live updates (chatApi.ts), in a layer of their own like the fork merges. */
export class AuthenticatedChatEventsApi extends ChatEventsApi.middleware(Authentication) {}

/** The agent RPCs (agentApi.ts). */
export class AuthenticatedWorkshopApi extends WorkshopApi.middleware(Authentication) {}

/** The Files quota (filesQuotaApi.ts). */
export class AuthenticatedFilesQuotaApi extends FilesQuotaApi.middleware(Authentication) {}

/** The file manager: the editor's unsaved edits (filesApi.ts). */
export class AuthenticatedFilesApi extends FilesApi.middleware(Authentication) {}

export class AuthenticatedAgentApi extends AgentApi.middleware(Authentication) {}

/** The decision-model settings RPCs (decisionApi.ts). */
export class AuthenticatedDecisionApi extends DecisionApi.middleware(Authentication) {}

/** Hiding a version's thinking from the model (thinkingApi.ts). */
export class AuthenticatedThinkingApi extends ThinkingApi.middleware(Authentication) {}

/** What each workflow agent received and did along a branch (agentHistoryApi.ts). */
export class AuthenticatedAgentHistoryApi extends AgentHistoryApi.middleware(Authentication) {}

/** Text search across chats (textSearchApi.ts). */
export class AuthenticatedTextSearchApi extends TextSearchApi.middleware(Authentication) {}

/** The first request of a chat not sent yet (inspectorApi.ts). */
export class AuthenticatedDraftPreviewApi extends DraftPreviewApi.middleware(Authentication) {}

/** The providers a new connection starts from (providerApi.ts). */
export class AuthenticatedProviderListApi extends ProviderListApi.middleware(Authentication) {}

/** Discount-router health, vetting, balances, and access tokens (discountRouterApi.ts). */
export class AuthenticatedDiscountRouterApi extends DiscountRouterApi.middleware(Authentication) {}

/** MCP servers (mcpApi.ts). */
export class AuthenticatedMcpApi extends McpApi.middleware(Authentication) {}

export const AuthenticatedMessageVersionApi = MessageVersionApi.middleware(Authentication)

/** Moving messages up and down (messagesApi.ts). */
export const AuthenticatedMoveApi = MoveApi.middleware(Authentication)

/** The ST re-import preview (stImportApi.ts). */
export class AuthenticatedStImportPlanApi extends StImportPlanApi.middleware(Authentication) {}

export class AuthenticatedPluginApi extends PluginApi.middleware(Authentication) {}

/**
 * Several models' settings at once (the model list's Edit N…), in a layer of its own: AppCoreApi
 * is at TypeScript's instantiation depth. Each patch's paths are set to its values on its models;
 * NotFound, changing none, when any isn't the user's. `changed` holds, per model that changed,
 * what the changed paths held before: sent back as patches, it is the Undo.
 */
export class AuthenticatedModelEditApi extends RpcGroup.make(
  Rpc.make("EditModels", {
    payload: { patches: ModelPatches },
    success: ModelPatchResult,
    error: Schema.Union([...StorageErrors])
  })
).middleware(Authentication) {}

/** Admins only: what the database writer found when it last started (Settings → Server status). */
export class DatabaseStatusApi extends RpcGroup.make(
  Rpc.make("GetDatabaseStartup", { success: DatabaseStartup, error: Schema.Union([Forbidden, ServerError]) })
).middleware(Authentication) {}

export const AuthenticatedUpdateApi = UpdateApi.middleware(Authentication)

/** A workshop composer's library items (composerApi.ts). */
export class AuthenticatedComposerLibraryApi extends ComposerLibraryApi.middleware(Authentication) {}

export class AuthenticatedNoticeApi extends NoticeApi.middleware(Authentication) {}

/** Story Workflows, live built-in workflow/preset registries, and account slot bindings (workflowApi.ts). */
export class AuthenticatedWorkflowApi extends WorkflowApi.middleware(Authentication) {}

/** Stored functions of story branches and the library (functionsApi.ts). */
export class AuthenticatedFunctionsApi extends FunctionsApi.middleware(Authentication) {}

/** A story's maps (boardsApi.ts). */
export class AuthenticatedBoardsApi extends BoardsApi.middleware(Authentication) {}

/** Tests of stored functions against fixtures (functionTestApi.ts). */
export class AuthenticatedFunctionTestApi extends FunctionTestApi.middleware(Authentication) {}

export class AppApi extends AppCoreApi.merge(AuthenticatedMessageVersionApi)
  .merge(AuthenticatedWorkflowApi)
  .merge(AuthenticatedFunctionsApi)
  .merge(AuthenticatedBoardsApi)
  .merge(AuthenticatedFunctionTestApi)
  .merge(AuthenticatedNoticeApi)
  .merge(AuthenticatedComposerLibraryApi)
  .merge(DatabaseStatusApi)
  .merge(AuthenticatedUpdateApi)
  .merge(AuthenticatedModelEditApi)
  .merge(AuthenticatedMoveApi)
  .merge(AuthenticatedPluginApi)
  .merge(AuthenticatedOwnTurnNoteApi)
  .merge(AuthenticatedSharedNoteRefsApi)
  .merge(AuthenticatedDeleteLorebookApi)
  .merge(AuthenticatedForkMergeApi)
  .merge(AuthenticatedWorkshopPresetApi)
  .merge(AuthenticatedChatEventsApi)
  .merge(AuthenticatedAgentApi)
  .merge(AuthenticatedWorkshopApi)
  .merge(AuthenticatedFilesQuotaApi)
  .merge(AuthenticatedFilesApi)
  .merge(AuthenticatedDecisionApi)
  .merge(AuthenticatedThinkingApi)
  .merge(AuthenticatedAgentHistoryApi)
  .merge(AuthenticatedCardArchiveApi)
  .merge(AuthenticatedPersonaLockApi)
  .merge(AuthenticatedDraftChatApi)
  .merge(AuthenticatedCardSourcesApi)
  .merge(AuthenticatedBlindChatsApi)
  .merge(AuthenticatedGalleryApi)
  .merge(AuthenticatedPanelApprovalApi)
  .merge(AuthenticatedPanelDataApi)
  .merge(AuthenticatedExternalMediaApi)
  .merge(AuthenticatedSavedMediaApi)
  .merge(AuthenticatedCustomCssApi)
  .merge(AuthenticatedSummaryRequestApi)
  .merge(AuthenticatedResetSummariesApi)
  .merge(AuthenticatedSummaryDraftStateApi)
  .merge(AuthenticatedSummarySwipesApi)
  .merge(AuthenticatedSplitChatApi)
  .merge(AuthenticatedMessageSelectionApi)
  .merge(AuthenticatedChatMergeApi)
  .merge(AuthenticatedChatContextsApi)
  .merge(AuthenticatedChatThreadsApi)
  .merge(AuthenticatedShellUpdatesApi)
  .merge(AuthenticatedProviderListApi)
  .merge(AuthenticatedDiscountRouterApi)
  .merge(AuthenticatedMcpApi)
  .merge(AuthenticatedTextSearchApi)
  .merge(AuthenticatedDraftPreviewApi)
  .merge(AuthenticatedStImportPlanApi) {}

/**
 * The API's RPCs, read off the group's `requests`. `RpcGroup.Rpcs` infers through every method
 * of the group's type, and past about 200 RPCs that exceeds TypeScript's instantiation limit
 * (TS2589), leaving a client typed from it with unknown results.
 */
export type AppRpcs = (typeof AppApi)["requests"] extends ReadonlyMap<string, infer R extends Rpc.Any> ? R : never
