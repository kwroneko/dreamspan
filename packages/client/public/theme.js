// Before the first paint: the theme and font scale this browser last showed for the signed-in
// account (src/ui/appearance.ts keeps each hint per account and which account is signed in; the
// account's choices replace them once read). No account or no hint follows the defaults.
try {
  var user = localStorage.getItem("dreamspan.themeUser")
  var theme = user ? localStorage.getItem("dreamspan.themeHint:" + user) : null
  if (theme === "light" || theme === "dark") document.documentElement.setAttribute("data-theme", theme)
  var rawScale = user ? localStorage.getItem("dreamspan.fontScaleHint:" + user) : null
  if (rawScale !== null && /^\d+$/.test(rawScale)) {
    var scale = Number(rawScale)
    if (scale >= 75 && scale <= 150 && scale !== 100)
      document.documentElement.style.setProperty("--font-scale", String(scale / 100))
  }
} catch {
  // Storage blocked: the system's theme and default scale until the account's are read.
}
