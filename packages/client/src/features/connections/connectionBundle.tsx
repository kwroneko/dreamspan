import { connectionSections } from "./connectionSections.ts"
import { DefaultModelSection } from "./defaultModel.tsx"
import { ConnectionPage, DeleteSection, HeadersSection, KeySection, RouteSection, TestSection } from "./detail.tsx"
import { InferHubBalanceSection } from "./InferHubRoutingEditor.tsx"
import { ModelsSection } from "./modelTable.tsx"
import { NagaBalanceSection } from "./NagaRoutingEditor.tsx"
import { TokenCountingSection } from "./tokenCounting.tsx"
import { UnoRouterAccessTokenSection, UnoRouterHealthPanel } from "./UnoRouterRoutingEditor.tsx"

// Register all built-in connection sections synchronously when the lazy connection chunk loads
// so ConnectionPage renders complete in one pass with no per-section pop-in or layout shifts.
// Fetch and report the model list once after creation.
connectionSections.register({ id: "default-model", order: 5, component: DefaultModelSection })
// Near the top, so the test is in reach without scrolling past the settings (owner, 2026-11-20).
connectionSections.register({ id: "test", order: 7, component: TestSection })
connectionSections.register({ id: "key", order: 20, component: KeySection })
connectionSections.register({ id: "unorouter-access-token", order: 22, component: UnoRouterAccessTokenSection })
connectionSections.register({ id: "unorouter-health", order: 25, component: UnoRouterHealthPanel })
connectionSections.register({ id: "inferhub-balance", order: 23, component: InferHubBalanceSection })
connectionSections.register({ id: "naga-balance", order: 24, component: NagaBalanceSection })
connectionSections.register({ id: "models", order: 40, component: ModelsSection })
connectionSections.register({ id: "headers", order: 50, component: HeadersSection })
connectionSections.register({ id: "route", order: 60, component: RouteSection })
// Counting the editors' text with the provider, off unless opted in (owner, 2026-11-02).
connectionSections.register({ id: "token-counting", order: 70, component: TokenCountingSection })
connectionSections.register({ id: "delete", order: 100, component: DeleteSection })

export default ConnectionPage
