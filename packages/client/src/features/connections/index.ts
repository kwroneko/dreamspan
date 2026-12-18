import { createElement, lazy, Suspense, type ComponentType } from "react"
import { routes } from "../../routes.tsx"
import { Loading, reloadPage } from "../../ui/Spinner.tsx"
import { replyHooks } from "../chat/replyHooks.ts"
import { flushOpenModelEditors } from "./openModelEditors.ts"

const LazyConnectionsPage = lazy(() => import("./list.tsx").then((m) => ({ default: m.ConnectionsPage })))
const LazyNewConnectionPage = lazy(() => import("./list.tsx").then((m) => ({ default: m.NewConnectionPage })))
const LazyConnectionPage = lazy(() => import("./connectionBundle.tsx"))

const lazyRoute = (Page: ComponentType) => () =>
  createElement(
    Suspense,
    { fallback: createElement(Loading, { label: "Loading connections…", onRetry: reloadPage }) },
    createElement(Page)
  )

const ConnectionsRoute = lazyRoute(LazyConnectionsPage)
const NewConnectionRoute = lazyRoute(LazyNewConnectionPage)
const ConnectionRoute = lazyRoute(LazyConnectionPage)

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
    component: ConnectionRoute
  })
}
