// Before the first paint: the theme this browser last showed (src/ui/appearance.ts keeps the
// hint; the account's choice replaces it once read). No hint follows the system's theme.
try {
  var theme = localStorage.getItem("dreamspan.themeHint")
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme)
} catch {
  // Storage blocked: the system's theme until the account's is read.
}
