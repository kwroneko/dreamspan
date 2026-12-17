import { routes } from "../../routes.tsx"
import { replyHooks } from "../chat/replyHooks.ts"
import {
  connectionSections,
  ConnectionPage,
  DeleteSection,
  HeadersSection,
  KeySection,
  RouteSection,
  SettingsSection,
  TestSection
} from "./detail.tsx"
import { DefaultModelSection } from "./defaultModel.tsx"
import { ConnectionsPage, NewConnectionPage } from "./list.tsx"
import { ModelsSection } from "./modelTable.tsx"
import { flushOpenModelEditors } from "./openModelEditors.ts"
import { TokenCountingSection } from "./tokenCounting.tsx"
import { InferHubBalanceSection } from "./InferHubRoutingEditor.tsx"
import { NagaBalanceSection } from "./NagaRoutingEditor.tsx"
import { UnoRouterAccessTokenSection, UnoRouterHealthPanel } from "./UnoRouterRoutingEditor.tsx"

export const register = () => {
  replyHooks.register({
    id: "connections.model-settings",
    beforeReply: flushOpenModelEditors
  })
  routes.register({
    id: "settings.connections",
    parent: "settings",
    path: "connections",
    component: ConnectionsPage,
    nav: {
      label: "Connections",
      order: 10,
      description: "The model providers you use: each API, its address, its key and its models."
    }
  })
  routes.register({
    id: "settings.connections.new",
    parent: "settings",
    path: "connections/new",
    component: NewConnectionPage
  })
  routes.register({
    id: "settings.connection",
    parent: "settings",
    path: "connections/$connectionId",
    component: ConnectionPage
  })
  // Which model new chats use; a new connection fetches its models here at once.
  connectionSections.register({ id: "default-model", order: 5, component: DefaultModelSection })
  // Near the top, so the test is in reach without scrolling past the settings (owner, 2026-11-20).
  connectionSections.register({ id: "test", order: 7, component: TestSection })
  connectionSections.register({ id: "settings", order: 10, component: SettingsSection })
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
}
