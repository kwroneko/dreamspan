import { Icon, type IconName } from "../../ui/Icon.tsx"

export const chatDetails = {
  context: { title: "Who sees what", icon: "eye" },
  thinking: { title: "Thinking across turns", icon: "layers" },
  access: { title: "Model access", icon: "lock" },
  prompt: { title: "Prompt details", icon: "code" },
  decisions: { title: "Decision models", icon: "branch" }
} satisfies Record<string, { title: string; icon: IconName }>

export type ChatDetail = keyof typeof chatDetails

export function ChatSettingRow({
  detail,
  summary,
  warning,
  open
}: {
  detail: ChatDetail
  summary: string
  warning?: string | undefined
  open: () => void
}) {
  const { title, icon } = chatDetails[detail]
  return (
    <button
      type="button"
      data-chat-detail={detail}
      onClick={open}
      className="flex min-h-15 w-full items-center gap-3 px-2 py-2 text-left text-sm outline-none hover:bg-surface-raised focus-visible:ring-2 focus-visible:ring-focus"
    >
      <Icon name={icon} size={18} className="shrink-0 text-muted" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 [overflow-wrap:anywhere]">
        <span className="font-semibold">{title}</span>
        <span className="text-xs text-muted">{summary}</span>
        {warning && (
          <span className="flex items-start gap-1 text-xs text-warning">
            <Icon name="alert" size={14} className="shrink-0" />
            {warning}
          </span>
        )}
      </span>
      <Icon name="right" size={16} className="shrink-0 text-muted" />
    </button>
  )
}
