import { bindTranslation } from './i18n.mjs';

const THEME_KEY = 'fineleaf_theme_v1';
const PDF_PAPER_KEY = 'fineleaf_pdf_paper_v1';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const themeButtons = ['btn-theme', 'auth-theme-btn'];

function savedTheme() {
  try {
    const theme = localStorage.getItem(THEME_KEY);
    if (theme === 'dark' || theme === 'light') return theme;
  } catch {}
  return null;
}

function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function setTheme(theme, { persist = true } = {}) {
  if (theme !== 'light' && theme !== 'dark') return;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  if (persist) savePreference(THEME_KEY, theme);
  syncThemeControls();
}

export function toggleTheme() {
  setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

export function currentPdfPaper() {
  return document.documentElement.dataset.pdfPaper === 'original' ? 'original' : 'adaptive';
}

export function setPdfPaper(mode, { persist = true } = {}) {
  if (mode !== 'adaptive' && mode !== 'original') return;
  document.documentElement.dataset.pdfPaper = mode;
  if (persist) savePreference(PDF_PAPER_KEY, mode);
  syncThemeControls();
}

export function togglePdfPaper() {
  setPdfPaper(currentPdfPaper() === 'original' ? 'adaptive' : 'original');
}

function syncToggle(id, pressed, label) {
  const button = document.getElementById(id);
  button.setAttribute('aria-pressed', String(pressed));
  bindTranslation(button, 'aria-label', label);
  bindTranslation(button, 'title', label);
}

export function syncThemeControls() {
  const dark = currentTheme() === 'dark';
  const original = currentPdfPaper() === 'original';
  const themeLabel = dark ? 'switchToLightMode' : 'switchToDarkMode';
  for (const id of themeButtons) syncToggle(id, dark, themeLabel);
  syncToggle('pdf-paper-tone', original, original ? 'pdfUseDarkPaper' : 'pdfUseOriginalPaper');
}

export function initializeTheme() {
  const systemTheme = window.matchMedia?.(DARK_QUERY);
  systemTheme?.addEventListener('change', event => {
    if (!savedTheme()) setTheme(event.matches ? 'dark' : 'light', { persist: false });
  });
  for (const id of themeButtons) {
    document.getElementById(id).addEventListener('click', toggleTheme);
  }
  document.getElementById('pdf-paper-tone').addEventListener('click', togglePdfPaper);
  syncThemeControls();
}
