// `Element.prototype.checkVisibility` arrived in Safari 17.4 and Chrome 105; older mobile browsers
// throw if it is called unconditionally.

/** Whether an element is connected and visible, with a fallback where `checkVisibility` is absent. */
export const isElementVisible = (element: Element | null | undefined, options?: CheckVisibilityOptions): boolean => {
  if (!element || !element.isConnected) return false
  if (typeof element.checkVisibility === "function") return element.checkVisibility(options)
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(element)
    if (style.display === "none") return false
    if (options?.visibilityProperty && (style.visibility === "hidden" || style.visibility === "collapse")) return false
  }
  return typeof element.getClientRects === "function" ? element.getClientRects().length > 0 : true
}
