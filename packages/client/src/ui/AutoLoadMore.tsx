import { startTransition, useEffect, useEffectEvent, useRef } from "react"
import { Button } from "./Button.tsx"
import { Spinner } from "./Spinner.tsx"

interface AutoLoadMoreProps {
  hasMore: boolean
  /** Changes when a page has committed, including for a local slice. */
  page: number | string
  onLoad: () => void
  /** Use a transition when appending a slice of data already in memory. */
  transition?: boolean
  pending?: boolean
  failed?: boolean
  onRetry?: () => void
  label?: string
}

/**
 * The list owns its rows and request state. Observe once per committed page so a short
 * page fills the scrollport, and repeated entries cannot start the same request twice.
 */
export function AutoLoadMore({
  hasMore,
  page,
  onLoad,
  transition = false,
  pending = false,
  failed = false,
  onRetry,
  label = "items"
}: AutoLoadMoreProps) {
  const ref = useRef<HTMLDivElement>(null)
  const load = useEffectEvent((observedPage: AutoLoadMoreProps["page"]) => {
    if (!hasMore || pending || failed || observedPage !== page) return
    // A speculative render can start, drop, and restart an RPC-backed subscription.
    if (transition) startTransition(onLoad)
    else onLoad()
  })
  useEffect(() => {
    const node = ref.current
    if (!node || !hasMore || pending || failed) return
    // A nested overflow-auto list may grow with its contents and scroll in the outer pane.
    let root = node.parentElement
    while (
      root &&
      (!/^(auto|scroll|overlay)$/.test(getComputedStyle(root).overflowY) || root.scrollHeight <= root.clientHeight)
    )
      root = root.parentElement

    let observing = true
    const stop = () => {
      observing = false
      observer.disconnect()
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!observing || !node.isConnected || !entries.some((entry) => entry.isIntersecting)) return
        stop()
        load(page)
      },
      { root, rootMargin: "0px 0px 600px 0px" }
    )
    observer.observe(node)
    return stop
  }, [hasMore, page, pending, failed])

  if (!hasMore) return null
  return (
    <div className="col-span-full shrink-0">
      <div ref={ref} data-auto-load-more={label} aria-hidden="true" className="h-px [overflow-anchor:none]" />
      {pending && !failed && (
        <p role="status" className="flex items-center gap-2 px-2 py-1 text-xs text-muted">
          <Spinner /> Loading {label}…
        </p>
      )}
      {failed && onRetry && (
        <div className="flex flex-wrap items-center gap-x-2 px-2 text-xs text-danger">
          <span role="status">Couldn’t load {label}.</span>
          <Button variant="ghost" hint={`Tries to load ${label} again.`} onClick={onRetry}>
            Retry
          </Button>
        </div>
      )}
    </div>
  )
}
