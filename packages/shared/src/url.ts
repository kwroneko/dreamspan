// `URL.canParse` (Chrome 120, Safari 17) and `URL.parse` (Chrome 126, Safari 18) are missing on
// older mobile browsers; `new URL(...)` works everywhere. The lint config forbids both in shared
// and client code.

/** Parses a URL string, returning `null` if it is invalid. */
export const parseUrl = (input: string, base?: string | URL): URL | null => {
  try {
    return base === undefined ? new URL(input) : new URL(input, base)
  } catch {
    return null
  }
}
