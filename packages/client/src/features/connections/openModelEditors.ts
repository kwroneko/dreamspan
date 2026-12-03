// Open model settings editors currently mounted, so beforeReply() flushes any pending
// valid auto-save before a generation request leaves the browser.
const open = new Set<() => Promise<unknown>>()

export const trackOpenModelEditor = (flush: () => Promise<unknown>) => {
  open.add(flush)
  return () => {
    open.delete(flush)
  }
}

export const flushOpenModelEditors = () => Promise.all([...open].map((flush) => flush()))
