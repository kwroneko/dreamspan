import type { ComponentProps, ReactNode } from "react"
import type { Effect } from "effect"
import { useAction } from "./actions.tsx"
import { Button } from "./ui/Button.tsx"
import { Switch as AppSwitch } from "./ui/Choice.tsx"
import { Field, Input } from "./ui/Field.tsx"
import { Select, type SelectItem } from "./ui/Select.tsx"
import { usePluginFailure } from "./pluginBoundary.tsx"

function PluginButton(props: ComponentProps<typeof Button>) {
  const fail = usePluginFailure()
  return (
    <Button
      {...props}
      onClick={(event) => {
        try {
          Promise.resolve(props.onClick?.(event)).catch(fail)
        } catch {
          fail()
        }
      }}
    />
  )
}
function PluginIconButton(props: ComponentProps<typeof Button>) {
  return <PluginButton {...props} className={`h-9 w-9 p-0 ${props.className ?? ""}`} />
}
function PluginField(props: {
  readonly label: ReactNode
  readonly description?: ReactNode
  readonly error?: string | null
  readonly children: ReactNode
}) {
  return (
    <Field label={props.label} description={props.description} error={props.error}>
      {props.children}
    </Field>
  )
}
function PluginInput({ onChange, ...props }: ComponentProps<typeof Input>) {
  const fail = usePluginFailure()
  return (
    <Input
      {...props}
      onChange={(event) => {
        try {
          onChange?.(event)
        } catch {
          fail()
        }
      }}
    />
  )
}
function PluginSelect<Value>(props: {
  readonly items: ReadonlyArray<SelectItem<Value>>
  readonly value: Value | null
  readonly onValueChange: (value: Value) => void
  readonly placeholder?: string
  readonly disabled?: boolean
  readonly ariaLabel?: string
}) {
  const fail = usePluginFailure()
  return (
    <Select
      items={props.items}
      value={props.value}
      disabled={props.disabled ?? false}
      {...(props.placeholder === undefined ? {} : { placeholder: props.placeholder })}
      {...(props.ariaLabel === undefined ? {} : { ariaLabel: props.ariaLabel })}
      onValueChange={(value) => {
        try {
          props.onValueChange(value)
        } catch {
          fail()
        }
      }}
    />
  )
}
/** A row of buttons that wraps on narrow screens. */
function PluginActions({ children }: { readonly children: ReactNode }) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2">{children}</div>
}
/** @public Browser plugin UI facade. */
export const ui = Object.freeze({
  Actions: PluginActions,
  Button: PluginButton,
  IconButton: PluginIconButton,
  Field: PluginField,
  Input: PluginInput,
  Select: PluginSelect
})
/** @public Stable plugin facade, also exported by /plugin-host.mjs. */
export function Switch(props: ComponentProps<typeof AppSwitch>) {
  const fail = usePluginFailure()
  return (
    <AppSwitch
      {...props}
      onCheckedChange={(checked) => {
        try {
          props.onCheckedChange(checked)
        } catch {
          fail()
        }
      }}
    />
  )
}
/** @public Stable plugin facade, also exported by /plugin-host.mjs. */
export { Alert } from "./ui/Surface.tsx"
function usePluginAction() {
  const action = useAction()
  return {
    pending: action.pending,
    error: action.error === null ? null : { message: action.error.message },
    run: async (tag: string, payload: unknown) => {
      const result = await action.run((client) =>
        (client as unknown as (tag: string, payload: unknown) => Effect.Effect<unknown, unknown>)(tag, payload)
      )
      return result.ok ? { ok: true, value: result.value } : { ok: false }
    }
  }
}
/** @public Browser plugin RPC facade. */
export const rpc = Object.freeze({ useAction: usePluginAction })
