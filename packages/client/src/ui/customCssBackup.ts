// Custom CSS typed in this browser and not yet saved. The editor saves 400 ms after the last key
// through the account's queued preference writes, so a reload or a closed tab can leave the last
// edits unsent (a save still on its way holds the next one back). Each keystroke therefore keeps
// the whole text here, synchronously, under one key per user (as the composers' typed backups
// do); a tab takes away only its own copy, once the server has that exact text. The next page
// load of that user sends a copy left behind, if the account still holds a value it was typed
// over; one the account has moved on from since (another device saved newer CSS) is dropped.
import { CUSTOM_CSS_MAX } from "@dreamspan/shared/chatApi.ts"
import { uuid } from "../uuid.ts"

export interface CssBackup {
  /** The page that typed it. */
  readonly tab: string
  readonly text: string
  /**
   * Fingerprints of the account values it was typed over: what the editor showed when the tab
   * began, and each text the tab sent since, any of which the server may hold when one is lost.
   */
  readonly over: ReadonlyArray<string>
}

interface BackupStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export const customCssBackupKey = (userId: string) => `dreamspan.customCssDraft:${userId}`

/** A short fingerprint of a text (FNV-1a and its length), to recognise values without keeping them. */
export const fingerprint = (text: string) => {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${(hash >>> 0).toString(36)}:${text.length}`
}

/** The most fingerprints a copy keeps; older sends are long past any lost one. */
const MAX_OVER = 256

const storage = (): BackupStore | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage
  } catch {
    return null
  }
}

const isBackup = (value: unknown): value is CssBackup =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as CssBackup).tab === "string" &&
  typeof (value as CssBackup).text === "string" &&
  Array.isArray((value as CssBackup).over)

export class CustomCssBackups {
  private readonly store: BackupStore | null
  readonly tab: string
  constructor(store: BackupStore | null = storage(), tab: string = uuid()) {
    this.store = store
    this.tab = tab
  }
  read(userId: string): CssBackup | null {
    try {
      const value: unknown = JSON.parse(this.store?.getItem(customCssBackupKey(userId)) ?? "null")
      return isBackup(value) ? value : null
    } catch {
      return null
    }
  }
  private write(userId: string, copy: CssBackup) {
    try {
      this.store?.setItem(customCssBackupKey(userId), JSON.stringify(copy))
    } catch {
      // Storage full or blocked: the save still goes as typed.
    }
  }
  /** Removes the user's copy only while it's still `copy` (same page, same text). */
  drop(userId: string, copy: Pick<CssBackup, "tab" | "text">) {
    const there = this.read(userId)
    if (there === null || there.tab !== copy.tab || there.text !== copy.text) return
    try {
      this.store?.removeItem(customCssBackupKey(userId))
    } catch {
      // Sent again, harmlessly, on the next load.
    }
  }
  /** A keystroke: the whole text, typed over `shown` (what the editor showed) if this tab has no copy yet. */
  keep(userId: string, text: string, shown: string) {
    const there = this.read(userId)
    const over = there?.tab === this.tab ? there.over : [fingerprint(shown)]
    this.write(userId, { tab: this.tab, text, over })
  }
  /** This tab sent `text`: the server may end up holding it if a later save is lost. */
  sent(userId: string, text: string) {
    const there = this.read(userId)
    if (there?.tab !== this.tab) return
    const print = fingerprint(text)
    if (there.over.includes(print)) return
    this.write(userId, { ...there, over: [...there.over, print].slice(-MAX_OVER) })
  }
  /** The server has `text` from this tab: its copy goes if that's still what it holds. */
  saved(userId: string, text: string) {
    this.drop(userId, { tab: this.tab, text })
  }
  /**
   * At load, with the account's saved CSS: the copy to send, if one was left behind over a
   * value the account still holds. A copy already saved, too long to save, or typed over a
   * value the account has moved on from, is removed.
   */
  toRestore(userId: string, saved: string): CssBackup | null {
    const there = this.read(userId)
    if (there === null) return null
    if (there.text !== saved && there.text.length <= CUSTOM_CSS_MAX && there.over.includes(fingerprint(saved)))
      return there
    this.drop(userId, there)
    return null
  }
}
