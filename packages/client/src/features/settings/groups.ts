// The settings navigation's groups: headings its pages (the "settings" route's children, and
// the pages added while the app runs) sit under.
import type { ReactNode } from "react"
import { makeRegistry } from "../../registry.ts"
import { navEntries, type RouteEntry } from "../../routes.tsx"

export interface SettingsGroup {
  readonly id: string
  readonly label: string
  readonly order: number
  /**
   * Pages (route ids) that sit in this group unless they name a group themselves
   * (`nav.group`): the core's layout, kept in one place. A page that names a group this user
   * doesn't see falls back to the groups that claim it; one that no group claims goes under "More".
   */
  readonly pages?: ReadonlyArray<string>
  /**
   * Shown to admins only. A page it claims sits in it for them, and for anyone else in the
   * next group that claims it too (else under "More").
   */
  readonly adminOnly?: boolean
}

/** The groups of the settings navigation. A plugin adds one, or overrides or disables one by id. */
export const settingsGroups = makeRegistry<SettingsGroup>()

/**
 * A page added while the app runs (a plugin's), at /settings/<id>: one route
 * ("settings.page") shows whichever is registered, so pages come and go without a reload.
 * A core page's own path always wins over it.
 */
export interface SettingsPage {
  /** Its URL's last segment. */
  readonly id: string
  readonly label: string
  readonly description?: string
  /** A group id; one this user doesn't see, or none, puts it under Plugins. */
  readonly group?: string
  readonly order: number
  readonly component: () => ReactNode
}
export const settingsPages = makeRegistry<SettingsPage>()
/** Where an added page sits when it names no group this user sees. */
const ADDED_PAGES_GROUP = "plugins"

const entries = new WeakMap<SettingsPage, RouteEntry>()
/** An added page as a navigation entry, the same object while it stays registered. */
const pageEntry = (page: SettingsPage): RouteEntry => {
  let entry = entries.get(page)
  if (!entry) {
    entry = {
      id: `settings.page.${page.id}`,
      parent: "settings",
      path: page.id,
      component: page.component,
      nav: {
        label: page.label,
        order: page.order,
        ...(page.description === undefined ? {} : { description: page.description }),
        ...(page.group === undefined ? {} : { group: page.group })
      }
    }
    entries.set(page, entry)
  }
  return entry
}

const MORE: SettingsGroup = { id: "more", label: "More", order: Number.MAX_SAFE_INTEGER }

/**
 * The settings pages this user sees, in their groups; groups with none are left out. A
 * component passes the registries' snapshots it subscribed to, so a memoized render (the
 * React compiler's) is computed again when either changes.
 */
export const settingsNav = (
  isAdmin: boolean,
  groupsNow: ReturnType<typeof settingsGroups.snapshot> = settingsGroups.snapshot(),
  pagesNow: ReturnType<typeof settingsPages.snapshot> = settingsPages.snapshot()
) => {
  const groups = groupsNow.entries.filter((group) => isAdmin || !group.adminOnly).sort((a, b) => a.order - b.order)
  // A page in several groups' lists sits in an admin-only one first: the place made for admins.
  const claiming = [...groups.filter((group) => group.adminOnly), ...groups.filter((group) => !group.adminOnly)]
  const added = new Set(pagesNow.entries.map(pageEntry))
  const groupOf = (entry: RouteEntry) => {
    const named = groups.find((group) => group.id === entry.nav?.group)
    if (added.has(entry)) return named ?? groups.find((group) => group.id === ADDED_PAGES_GROUP) ?? MORE
    return named ?? claiming.find((group) => group.pages?.includes(entry.id)) ?? MORE
  }
  // Sorted with the core's pages; at the same order a core page comes first.
  const pages = [...navEntries("settings", isAdmin), ...added].sort((a, b) => a.nav!.order - b.nav!.order)
  return [...groups, MORE]
    .map((group) => ({ group, pages: pages.filter((entry) => groupOf(entry).id === group.id) }))
    .filter((section) => section.pages.length > 0)
}
