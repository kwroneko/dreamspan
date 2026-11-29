// The account's theme and custom CSS (owner, 2026-11-29): the choices in Settings → Interface,
// and the app tools that put them on every authenticated page (ui/appearance.ts).
import { CUSTOM_CSS_MAX } from "@dreamspan/shared/chatApi.ts"
import { Fragment, useCallback, useEffect, useRef, useState } from "react"
import { useSession } from "../../session.ts"
import {
  CustomCssSheet,
  DocumentImportLinks,
  ThemeApplier,
  customCssSuspended,
  customCssToApply
} from "../../ui/appearance.ts"
import { CustomCssBackups } from "../../ui/customCssBackup.ts"
import { RadioGroup, Switch } from "../../ui/Choice.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { Fieldset } from "../../ui/Field.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"

const themeApplier = typeof document === "undefined" ? null : new ThemeApplier(document.documentElement)

/**
 * Mounted through app.tools: the account's theme on the page, in this tab and as others change
 * it, taken off when unmounted (signed out), as the custom CSS is.
 */
export function ThemePreference() {
  const userId = useSession().user.id
  const { prefs, ready } = useViewPrefs()
  const theme = prefs.theme
  useEffect(() => {
    themeApplier?.signIn(userId)
    return () => themeApplier?.signOut()
  }, [userId])
  useEffect(() => {
    // Until the account's choice is read, the paint hint's stands.
    if (ready) themeApplier?.apply(theme)
  }, [ready, theme])
  return null
}

/** Read once per page load: a tab opened with `?customCss=off` keeps it off until it reloads. */
const suspended = typeof location !== "undefined" && customCssSuspended(location.search)
let customRevision = 0
/** Observers of the root's theme (message colour swatches, HTML panels) read tokens again. */
const customCssChanged = () => document.documentElement.setAttribute("data-custom-css", String(++customRevision))
const customSheet =
  typeof document === "undefined" || typeof CSSStyleSheet === "undefined"
    ? null
    : new CustomCssSheet(
        document,
        () => new CSSStyleSheet(),
        // An imported stylesheet that arrives can change tokens too.
        new DocumentImportLinks(document, customCssChanged)
      )

const cssBackups = new CustomCssBackups()
/** Users whose left-behind CSS this page load has looked for. */
const restoredFor = new Set<string>()

/**
 * Mounted through app.tools: the account's custom CSS after the app's, taken off when unmounted.
 * Once per page load it sends CSS an earlier page typed and couldn't save (`customCssBackup.ts`).
 */
export function CustomCssPreference() {
  const userId = useSession().user.id
  const { prefs, ready, change } = useViewPrefs()
  const css = ready ? customCssToApply(prefs, suspended) : ""
  const saved = prefs.customCss
  useEffect(() => {
    if (!ready || restoredFor.has(userId)) return
    restoredFor.add(userId)
    const copy = cssBackups.toRestore(userId, saved)
    if (copy)
      void change({ customCss: copy.text }).then((result) => {
        if (result.ok) cssBackups.drop(userId, copy)
      })
  }, [ready, userId, saved, change])
  useEffect(() => {
    customSheet?.apply(css)
    customCssChanged()
  }, [css])
  useEffect(
    () => () => {
      customSheet?.apply("")
      document.documentElement.removeAttribute("data-custom-css")
    },
    []
  )
  return null
}

export function ThemeSetting() {
  const viewer = useViewPrefs()
  return (
    <Fieldset legend="Theme" about="Sets light or dark on all your devices.">
      <RadioGroup
        value={viewer.prefs.theme}
        disabled={!viewer.ready}
        onValueChange={(theme) => void viewer.change({ theme })}
        options={[
          { value: "system", label: "System", description: "Follows your device's light or dark setting." },
          { value: "light", label: "Light", description: "Always light." },
          { value: "dark", label: "Dark", description: "Always dark." }
        ]}
      />
    </Fieldset>
  )
}

/** How long typing pauses before the CSS is saved and applied. */
const SAVE_AFTER_MS = 400

const TOKENS = [
  "--canvas",
  "--surface",
  "--surface-raised",
  "--border",
  "--text",
  "--text-muted",
  "--accent",
  "--accent-contrast",
  "--danger",
  "--success",
  "--warning",
  "--focus",
  "--hover",
  "--font-sans",
  "--font-mono"
]

export function CustomCssSetting() {
  const userId = useSession().user.id
  const viewer = useViewPrefs()
  const saved = viewer.prefs.customCss
  const [draft, setDraft] = useState<string | null>(null)
  const unsent = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const change = useRef(viewer.change)
  useEffect(() => {
    change.current = viewer.change
  })
  // A save can wait behind an earlier one past a reload or a closed tab; the browser copy
  // (kept at each keystroke) carries the text to the next load until the server has it.
  const send = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
    const text = unsent.current
    unsent.current = null
    if (text === null || text.length > CUSTOM_CSS_MAX) return
    cssBackups.sent(userId, text)
    void change.current({ customCss: text }).then((result) => {
      if (result.ok) cssBackups.saved(userId, text)
    })
  }, [userId])
  useEffect(() => {
    window.addEventListener("pagehide", send)
    return () => {
      window.removeEventListener("pagehide", send)
      send()
    }
  }, [send])
  // Once what was typed is what the account has, the editor follows the account again.
  useEffect(() => {
    if (draft !== null && draft === saved && unsent.current === null) setDraft(null)
  }, [draft, saved])
  const text = draft ?? saved
  const tooLong = text.length > CUSTOM_CSS_MAX
  return (
    <Fieldset
      legend="Custom CSS"
      about={
        <>
          Your own CSS, applied after the app's, on all your devices. Set colours and fonts on :root, for example{" "}
          <code className="whitespace-nowrap">{":root { --accent: #c0f; }"}</code>. Main tokens:{" "}
          {TOKENS.map((token, i) => (
            <Fragment key={token}>
              {i > 0 && ", "}
              <span className="whitespace-nowrap">{token}</span>
            </Fragment>
          ))}
          . It can use fonts and images from the web, for example{" "}
          <code className="break-all">{"@import url(https://fonts.googleapis.com/css2?family=Lora);"}</code> with{" "}
          <code className="whitespace-nowrap">{"--font-sans: Lora;"}</code>. A site it adds loads once the page is
          reloaded.
        </>
      }
    >
      <Switch
        checked={viewer.prefs.customCssEnabled}
        disabled={!viewer.ready}
        onCheckedChange={(customCssEnabled) => void viewer.change({ customCssEnabled })}
        about="Turn it off to see the app without your CSS; your CSS is kept. If it hides this page, open the page with ?customCss=off at the end of the address."
      >
        Use custom CSS
      </Switch>
      {/* As wide as the page's other controls, so its end lines up with theirs. */}
      <div className="max-w-controls min-w-0">
        <CodeEditor
          label="Custom CSS"
          value={text}
          base={text}
          mono
          language="css"
          textActions={false}
          rows={8}
          readOnly={!viewer.ready}
          placeholder=":root { --accent: #c0f; }"
          status={
            <span className={tooLong ? "text-danger" : undefined} {...(tooLong ? { role: "alert" } : {})}>
              {tooLong
                ? `Too long to save: ${text.length.toLocaleString()} of ${CUSTOM_CSS_MAX.toLocaleString()} characters`
                : `${text.length.toLocaleString()} of ${CUSTOM_CSS_MAX.toLocaleString()} characters`}
            </span>
          }
          onChange={(value) => {
            cssBackups.keep(userId, value, text)
            setDraft(value)
            unsent.current = value
            if (timer.current !== null) clearTimeout(timer.current)
            timer.current = setTimeout(send, SAVE_AFTER_MS)
          }}
        />
      </div>
      {viewer.error && (
        <p role="alert" className="text-sm text-danger">
          {viewer.error.message}
        </p>
      )}
    </Fieldset>
  )
}
