import { createContext } from "react"

export const OpenMaps = createContext<(() => void) | null>(null)
