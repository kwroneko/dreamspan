// Before the first paint: the theme this browser last showed for the signed-in account
// (src/ui/appearance.ts keeps the hint per account and which account is signed in; the
// account's choice replaces it once read). No account or no hint follows the system's theme.
try {
  var user = localStorage.getItem("dreamspan.themeUser")
  var theme = user ? localStorage.getItem("dreamspan.themeHint:" + user) : null
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme)
} catch {
  // Storage blocked: the system's theme until the account's is read.
}
