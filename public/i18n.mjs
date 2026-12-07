const storageKey = 'fineleaf_lang_v1';
const locales = ['en', 'zh-CN'];
const attributes = ['', 'placeholder', 'title', 'aria-label', 'alt', 'data-tooltip'];
const catalogs = {};
let language = 'en';

export function currentLanguage() {
  return language;
}

export function t(key, vars = {}) {
  if (!key) return '';
  const message = catalogs[language]?.[key] ?? catalogs.en?.[key] ?? key;
  return message.replace(/\{(\w+)\}/g, (match, name) => {
    const value = vars[name];
    return value?.key ? t(value.key) : (value ?? match);
  });
}

export function errorMessage(error) {
  const key = error?.code;
  return t(key && (catalogs[language]?.[key] || catalogs.en?.[key]) ? key : 'ERR_INTERNAL');
}

function storageLanguage() {
  try { return localStorage.getItem(storageKey); } catch { return null; }
}

export async function initializeLanguage(config = {}, demo = false) {
  await Promise.all(locales.map(async locale => {
    const response = await fetch(new URL(`./locales/${locale}.json`, import.meta.url));
    if (!response.ok) throw Error('Could not load ' + locale + ' translations');
    catalogs[locale] = await response.json();
  }));
  const browser = navigator.language?.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
  const configured = !demo && locales.includes(config.defaultLang) ? config.defaultLang : (demo ? 'en' : browser);
  const query = new URLSearchParams(location.search).get('lang');
  language = [query, storageLanguage(), configured].find(locale => locales.includes(locale));
  applyTranslations();
}

function attributeName(attribute) {
  return 'data-i18n' + (attribute ? '-' + attribute : '');
}

function translate(element, attribute, name) {
  const raw = element.getAttribute(name + '-vars');
  const value = t(element.getAttribute(name), raw ? JSON.parse(raw) : undefined);
  if (attribute) element.setAttribute(attribute, value);
  else element.textContent = value;
}

export function bindTranslation(element, attribute, key, vars) {
  const name = attributeName(attribute);
  element.setAttribute(name, key);
  if (vars) element.setAttribute(name + '-vars', JSON.stringify(vars));
  else element.removeAttribute(name + '-vars');
  translate(element, attribute, name);
}

export function applyTranslations(root = document) {
  document.documentElement.lang = language;
  for (const attribute of attributes) {
    const name = attributeName(attribute), selector = '[' + name + ']';
    if (root.matches?.(selector)) translate(root, attribute, name);
    for (const element of root.querySelectorAll(selector)) translate(element, attribute, name);
  }
}

export function toggleLanguage() {
  language = language === 'en' ? 'zh-CN' : 'en';
  try { localStorage.setItem(storageKey, language); } catch {}
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    url.searchParams.set('lang', language);
    url.search = url.search.replace(/([?&]panes=)([^&]*)/, (_, prefix, list) => prefix + list.replaceAll('%2C', ','));
    history.replaceState(history.state, '', url);
  }
  applyTranslations();
}
