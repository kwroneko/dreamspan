import type { Connection, Credential, ProviderInfo, ProviderKindInfo } from "@dreamspan/shared/providers.ts"
import { defineSlot } from "../../slots.tsx"

export interface ConnectionSectionProps {
  readonly connection: Connection
  readonly kinds: ReadonlyArray<ProviderKindInfo>
  /** The providers offered: a connection's own is `providerOf(connection, providers)`. */
  readonly providers: ReadonlyArray<ProviderInfo>
  readonly credentials: ReadonlyArray<Credential>
}

export const connectionSections = defineSlot<ConnectionSectionProps>("connection.sections")
