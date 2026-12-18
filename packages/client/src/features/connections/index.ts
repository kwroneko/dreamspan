import { createElement, lazy, Suspense, type ComponentType } from "react"
import { routes } from "../../routes.tsx"
import { Loading, reloadPage } from "../../ui/Spinner.tsx"
import { replyHooks } from "../chat/replyHooks.ts"
import {
  connectionSections,
  ConnectionPage,
  type ConnectionSectionProps,
  DeleteSection,
  HeadersSection,
  KeySection,
  RouteSection,
  TestSection
} from "./detail.tsx"
import { flushOpenModelEditors } from "./openModelEditors.ts"

const LazyConnectionsPage = lazy(() => import("./list.tsx").then((m) => ({ default: m.ConnectionsPage })))
const LazyNewConnectionPage = lazy(() => import("./list.tsx").then((m) => ({ default: m.NewConnectionPage })))
const LazyDefaultModelSection = lazy(() =>
  import("./defaultModel.tsx").then((m) => ({ default: m.DefaultModelSection }))
)
const LazyModelsSection = lazy(() => import("./modelTable.tsx").then((m) => ({ default: m.ModelsSection })))
const LazyTokenCountingSection = lazy(() =>
  import("./tokenCounting.tsx").then((m) => ({ default: m.TokenCountingSection }))
)
const LazyInferHubBalanceSection = lazy(() =>
  import("./InferHubRoutingEditor.tsx").then((m) => ({ default: m.InferHubBalanceSection }))
)
const LazyNagaBalanceSection = lazy(() =>
  import("./NagaRoutingEditor.tsx").then((m) => ({ default: m.NagaBalanceSection }))
)
const LazyUnoRouterAccessTokenSection = lazy(() =>
  import("./UnoRouterRoutingEditor.tsx").then((m) => ({ default: m.UnoRouterAccessTokenSection }))
)
const LazyUnoRouterHealthPanel = lazy(() =>
  import("./UnoRouterRoutingEditor.tsx").then((m) => ({ default: m.UnoRouterHealthPanel }))
)

const lazyRoute = (Page: ComponentType) => () =>
  createElement(
    Suspense,
    { fallback: createElement(Loading, { label: "Loading connections…", onRetry: reloadPage }) },
    createElement(Page)
  )

const lazySection = (Section: ComponentType<ConnectionSectionProps>) => (props: ConnectionSectionProps) =>
  createElement(Suspense, { fallback: null }, createElement(Section, props))

const ConnectionsRoute = lazyRoute(LazyConnectionsPage)
const NewConnectionRoute = lazyRoute(LazyNewConnectionPage)
const DefaultModelLazy = lazySection(LazyDefaultModelSection)
const ModelsLazy = lazySection(LazyModelsSection)
const TokenCountingLazy = lazySection(LazyTokenCountingSection)
const InferHubBalanceLazy = lazySection(LazyInferHubBalanceSection)
const NagaBalanceLazy = lazySection(LazyNagaBalanceSection)
const UnoRouterAccessTokenLazy = lazySection(LazyUnoRouterAccessTokenSection)
const UnoRouterHealthLazy = lazySection(LazyUnoRouterHealthPanel)

export const register = () => {
  replyHooks.register({
    id: "connections.model-settings",
    beforeReply: flushOpenModelEditors
  })
  routes.register({
    id: "settings.connections",
    parent: "settings",
    path: "connections",
    component: ConnectionsRoute,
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
    component: NewConnectionRoute
  })
  routes.register({
    id: "settings.connection",
    parent: "settings",
    path: "connections/$connectionId",
    component: ConnectionPage
  })
  // Fetch and report the model list once after creation.
  connectionSections.register({ id: "default-model", order: 5, component: DefaultModelLazy })
  // Near the top, so the test is in reach without scrolling past the settings (owner, 2026-11-20).
  connectionSections.register({ id: "test", order: 7, component: TestSection })
  connectionSections.register({ id: "key", order: 20, component: KeySection })
  connectionSections.register({ id: "unorouter-access-token", order: 22, component: UnoRouterAccessTokenLazy })
  connectionSections.register({ id: "unorouter-health", order: 25, component: UnoRouterHealthLazy })
  connectionSections.register({ id: "inferhub-balance", order: 23, component: InferHubBalanceLazy })
  connectionSections.register({ id: "naga-balance", order: 24, component: NagaBalanceLazy })
  connectionSections.register({ id: "models", order: 40, component: ModelsLazy })
  connectionSections.register({ id: "headers", order: 50, component: HeadersSection })
  connectionSections.register({ id: "route", order: 60, component: RouteSection })
  // Counting the editors' text with the provider, off unless opted in (owner, 2026-11-02).
  connectionSections.register({ id: "token-counting", order: 70, component: TokenCountingLazy })
  connectionSections.register({ id: "delete", order: 100, component: DeleteSection })
}
