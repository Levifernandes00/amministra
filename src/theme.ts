// Light or dark theme, remembered in this browser. The colours are in index.css, as light-dark(light, dark).

export type Theme = 'light' | 'dark'
const THEME_KEY = 'amministra-theme'

export const savedTheme = (): Theme => localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light'

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme
  try { localStorage.setItem(THEME_KEY, theme) } catch { /* only a preference */ }
}
