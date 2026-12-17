// The account's theme, UI font scale and custom CSS: the choices in Settings → Interface,
// and the app tools that put them on every authenticated page (ui/appearance.ts).
import { CUSTOM_CSS_MAX, FONT_SCALE, type CustomCssCopies } from "@dreamspan/shared/chatApi.ts"
import { applyCustomCss, customCssAddresses, customCssCopying } from "@dreamspan/shared/customCssSources.ts"
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useSession } from "../../session.ts"
import {
  CustomCssSheet,
  FontScaleApplier,
  ThemeApplier,
  customCssSuspended,
  customCssToApply
} from "../../ui/appearance.ts"
import { Icon } from "../../ui/Icon.tsx"
import { DisplaySection } from "./DisplaySection.tsx"
import { CustomCssBackups } from "../../ui/customCssBackup.ts"
import { useCustomCssCopies } from "../../ui/customCssCopies.ts"
import { RadioGroup, Switch } from "../../ui/Choice.tsx"
import { CodeEditor } from "../../ui/CodeEditor.tsx"
import { Fieldset } from "../../ui/Field.tsx"
import { Slider } from "../../ui/Slider.tsx"
import { useViewPrefs } from "../../ui/viewPrefs.ts"

const themeApplier = typeof document === "undefined" ? null : new ThemeApplier(document.documentElement)
const fontScaleApplier = typeof document === "undefined" ? null : new FontScaleApplier(document.documentElement)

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

/**
 * Mounted through app.tools: the account's UI font scale on the page, in this tab and as others
 * change it, taken off when unmounted (signed out), as the theme is.
 */
export function FontScalePreference() {
  const userId = useSession().user.id
  const { prefs, ready } = useViewPrefs()
  const fontScale = prefs.fontScale
  useLayoutEffect(() => {
    fontScaleApplier?.signIn(userId)
    return () => fontScaleApplier?.signOut()
  }, [userId])
  useLayoutEffect(() => {
    // Until the account's choice is read, the paint hint's stands.
    if (ready) fontScaleApplier?.apply(fontScale)
  }, [ready, fontScale])
  return null
}

/** Read once per page load: a tab opened with `?customCss=off` keeps it off until it reloads. */
const suspended = typeof location !== "undefined" && customCssSuspended(location.search)
const customSheet =
  typeof document === "undefined" || typeof CSSStyleSheet === "undefined"
    ? null
    : new CustomCssSheet(document, () => new CSSStyleSheet())
let customRevision = 0

const cssBackups = new CustomCssBackups()
/** Users whose left-behind CSS this page load has looked for. */
const restoredFor = new Set<string>()

/**
 * Mounted through app.tools: the account's custom CSS after the app's, taken off when unmounted.
 * Its fonts, images and imports are the app's copies (`applyCustomCss`), so the page asks no
 * other site for anything. Once per page load it sends CSS an earlier page typed and couldn't
 * save (`customCssBackup.ts`).
 */
export function CustomCssPreference() {
  const userId = useSession().user.id
  const { prefs, ready, change } = useViewPrefs()
  const text = ready ? customCssToApply(prefs, suspended) : ""
  const { copies } = useCustomCssCopies((copies) => customCssCopying(text, copies))
  const css = useMemo(() => applyCustomCss(text, copies), [text, copies])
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
    // Observers of the root's theme (message colour swatches, HTML panels) read tokens again.
    document.documentElement.setAttribute("data-custom-css", String(++customRevision))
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
    <Fieldset legend="Theme" about="System follows the light or dark setting on each device.">
      <RadioGroup
        segmented
        aria-label="Theme"
        value={viewer.prefs.theme}
        disabled={!viewer.ready}
        onValueChange={(theme) => void viewer.change({ theme })}
        options={[
          {
            value: "system",
            label: (
              <>
                <Icon name="monitor" className="hidden @min-[16rem]/choices:block" />
                System
              </>
            )
          },
          {
            value: "light",
            label: (
              <>
                <Icon name="sun" className="hidden @min-[16rem]/choices:block" />
                Light
              </>
            )
          },
          {
            value: "dark",
            label: (
              <>
                <Icon name="moon" className="hidden @min-[16rem]/choices:block" />
                Dark
              </>
            )
          }
        ]}
      />
    </Fieldset>
  )
}

export function FontScaleSetting() {
  const { prefs, ready, change } = useViewPrefs()
  return (
    <>
      <FontScaleSlider />
      <Switch
        trailing
        checked={prefs.chatFontScale !== null}
        disabled={!ready}
        onCheckedChange={(on) => void change({ chatFontScale: on ? prefs.fontScale : null })}
        about="Set a separate size for messages and the composer in all chats. Turn this off to follow the UI font scale."
      >
        Separate chat font scale
      </Switch>
      {prefs.chatFontScale !== null && <FontScaleSlider chat />}
    </>
  )
}

function FontScaleSlider({ chat = false }: { chat?: boolean }) {
  const viewer = useViewPrefs()
  const [dragged, setDragged] = useState<number | null>(null)
  const saved = chat ? (viewer.prefs.chatFontScale ?? viewer.prefs.fontScale) : viewer.prefs.fontScale
  const save = (scale: number) => {
    setDragged(null)
    if (scale !== saved) void viewer.change(chat ? { chatFontScale: scale } : { fontScale: scale })
  }
  return (
    <Slider
      reset={{
        value: FONT_SCALE.default,
        label: chat ? `Reset chat font scale to ${FONT_SCALE.default}%` : `Reset to ${FONT_SCALE.default}%`,
        onClick: () => save(FONT_SCALE.default)
      }}
      label={chat ? "Chat font scale" : "UI font scale"}
      value={dragged ?? saved}
      min={FONT_SCALE.min}
      max={FONT_SCALE.max}
      step={FONT_SCALE.step}
      largeStep={FONT_SCALE.step * 5}
      disabled={!viewer.ready}
      valueText={(scale) => `${scale}%`}
      onValueChange={setDragged}
      // Resizing the root mid-drag would shift the slider under the pointer.
      onValueCommitted={save}
      about={
        chat
          ? "Scales message text, including edits and the composer, independently of the interface."
          : "Scales text and controls on all your devices. Chat text follows this size unless you set a separate scale."
      }
    />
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

/**
 * What the copies couldn't copy that the text still names: its own addresses and imports, and
 * what its imported stylesheets name while it still imports one.
 */
const failuresFor = (text: string, copies: CustomCssCopies) => {
  if (copies.failures.length === 0) return []
  const named = customCssAddresses(text)
  const own = new Set([...named.files, ...named.imports.map((entry) => entry.address)])
  const before = customCssAddresses(copies.source)
  const ownBefore = new Set([...before.files, ...before.imports.map((entry) => entry.address)])
  return copies.failures.filter((failure) =>
    ownBefore.has(failure.url) ? own.has(failure.url) : named.imports.length > 0
  )
}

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
  const { copies } = useCustomCssCopies((copies) => customCssCopying(text, copies))
  const copying = customCssCopying(text, copies)
  const notCopied = copying ? [] : failuresFor(text, copies)
  const count = `${text.length.toLocaleString()} of ${CUSTOM_CSS_MAX.toLocaleString()} characters`
  return (
    <DisplaySection
      title="Custom CSS"
      icon="code"
      summary={
        !text
          ? "Add your own styles"
          : suspended
            ? "Paused in this tab"
            : viewer.prefs.customCssEnabled
              ? "Your styles are active"
              : "Your styles are off"
      }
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
          . Fonts, images and stylesheets from the web are copied to the app when you save.
        </>
      }
    >
      <Switch
        trailing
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
            tooLong ? (
              <span className="text-danger" role="alert">
                Too long to save: {count}
              </span>
            ) : (
              <span role="status">{copying ? `${count} · Copying fonts and images…` : count}</span>
            )
          }
          onChange={(value) => {
            cssBackups.keep(userId, value, text)
            setDraft(value)
            unsent.current = value
            if (timer.current !== null) clearTimeout(timer.current)
            timer.current = setTimeout(send, SAVE_AFTER_MS)
          }}
        />
        {notCopied.length > 0 && (
          <div className="mt-2 text-sm">
            <p className="text-danger">Not copied, so not shown:</p>
            <ul className="mt-1 flex flex-col gap-2">
              {notCopied.map((failure) => (
                <li key={failure.url} className="flex min-w-0 flex-col">
                  <span className="break-all font-mono text-xs text-text-muted">{failure.url}</span>
                  <span>{failure.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </DisplaySection>
  )
}
