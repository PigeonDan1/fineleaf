export const AVATAR_TONE_COUNT = 8;

export const AI_PROVIDERS = Object.freeze([
  'gemini',
  'openai',
  'claude',
  'grok',
  'muse',
  'deepseek',
  'qwen',
  'kimi',
  'llama',
  'mistral',
  'glm',
  'minimax',
  'doubao',
  'cursor',
  'copilot',
]);

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function humanInitial(name) {
  const first = Array.from(String(name || '').trim())[0];
  return first ? first.toLocaleUpperCase() : '?';
}

export function humanTone(name) {
  const normalized = String(name || '').trim().toLowerCase();
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  return (hash >>> 0) % AVATAR_TONE_COUNT;
}

export function applyHumanAvatar(element, name) {
  if (!element) return;
  element.textContent = humanInitial(name);
  element.dataset.avatarTone = String(humanTone(name));
}

export function humanAvatarMarkup(name, className = 'avatar cc-avatar') {
  return `<span class="${escapeHtml(className)}" data-avatar-tone="${humanTone(name)}" aria-hidden="true">${escapeHtml(humanInitial(name))}</span>`;
}

const PROVIDER_RULES = Object.freeze([
  ['gemini', /(?<![a-z0-9])(?:gemini|google|antigravity)(?![a-z])/i],
  ['openai', /(?<![a-z0-9])(?:openai|gpt|chatgpt|codex)(?![a-z])|(?<![a-z0-9])o[134](?![a-z0-9])/i],
  ['claude', /(?<![a-z0-9])(?:claude|anthropic|opus|sonnet|haiku)(?![a-z])/i],
  ['grok', /(?<![a-z0-9])(?:grok|x\.?ai)(?![a-z])/i],
  ['muse', /(?<![a-z0-9])muse(?![a-z])/i],
  ['deepseek', /(?<![a-z0-9])deepseek(?![a-z])/i],
  ['qwen', /(?<![a-z0-9])(?:qwen|tongyi|dashscope)(?![a-z])|千问/i],
  ['kimi', /(?<![a-z0-9])(?:kimi|moonshot)(?![a-z])/i],
  ['llama', /(?<![a-z0-9])(?:llama|meta)(?![a-z])/i],
  ['mistral', /(?<![a-z0-9])(?:mistral|mixtral|codestral|devstral)(?![a-z])/i],
  ['glm', /(?<![a-z0-9])(?:chatglm|glm|zhipu)(?![a-z])|智谱/i],
  ['minimax', /(?<![a-z0-9])minimax(?![a-z])/i],
  ['doubao', /(?<![a-z0-9])(?:doubao|seed)(?![a-z])|豆包/i],
  ['cursor', /(?<![a-z0-9])cursor(?![a-z])/i],
  ['copilot', /(?<![a-z0-9])copilot(?![a-z])/i],
]);

function matchProvider(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  for (const [provider, pattern] of PROVIDER_RULES) {
    if (pattern.test(value)) return provider;
  }
  return null;
}

export function detectAiProvider(author) {
  if (!author || author.type !== 'ai') return null;
  return matchProvider(author.name) || matchProvider(author.model) || 'generic';
}

const PROVIDER_SVGS = Object.freeze({
  gemini: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.5C12.8 8.2 15.8 11.2 21.5 12C15.8 12.8 12.8 15.8 12 21.5C11.2 15.8 8.2 12.8 2.5 12C8.2 11.2 11.2 8.2 12 2.5Z" fill="currentColor"/></svg>',
  openai: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z"/></svg>',
  claude: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4M8.5 3.6l7 16.8M20.4 8.5L3.6 15.5"/></svg>',
  grok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18.2 8.2A7.5 7.5 0 1 0 19 14.5"/><path d="M4.8 19.2L19.4 4.6"/></svg>',
  muse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 17.5V9.5a3.5 3.5 0 0 1 7 0v5a3.5 3.5 0 0 0 7 0v-6"/><circle cx="18.5" cy="5.5" r="1.4" fill="currentColor" stroke="none"/></svg>',
  deepseek: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 15.5c2.2-5 6.4-8.2 11.4-7.8 2.4.2 3.8 1.3 4.6 2.8-2.3.4-3.7 1.6-4.5 3.2-.8 1.5-2.1 2.8-4.6 3.1C7.6 17.2 5.4 16.7 4 15.5Z"/><path d="M15.4 7.7c.2-1.8 1.3-3.1 2.9-3.7-.3 1.4-.1 2.7.8 3.9"/></svg>',
  qwen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><polygon points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5"/><polygon points="12,7 16.3,12 12,17 7.7,12"/></svg>',
  kimi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 5.5v13M15.5 6l-7 6 7 6.5"/><circle cx="18.2" cy="6.2" r="1.8" fill="currentColor" stroke="none"/></svg>',
  llama: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 8.2C5.8 8.2 4 10.4 4 13c0 2.5 1.8 4.2 4 4.2 2.4 0 4-2.1 5.6-5 1.4-2.6 2.9-4 4.6-4 2 0 3.3 1.5 3.3 3.7 0 2.7-1.9 5.3-4.3 5.3-2.1 0-3.5-1.5-5.2-4.6C10.5 9.8 9.6 8.2 8.5 8.2Z"/></svg>',
  mistral: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="4" y="5" width="3.2" height="3.2" rx="0.5"/><rect x="16.8" y="5" width="3.2" height="3.2" rx="0.5"/><rect x="4" y="8.8" width="6.4" height="3.2" rx="0.5"/><rect x="13.6" y="8.8" width="6.4" height="3.2" rx="0.5"/><rect x="4" y="12.6" width="16" height="3.2" rx="0.5"/><rect x="4" y="16.4" width="3.2" height="3.2" rx="0.5"/><rect x="10.4" y="16.4" width="3.2" height="3.2" rx="0.5"/><rect x="16.8" y="16.4" width="3.2" height="3.2" rx="0.5"/></svg>',
  glm: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12,3.2 19.6,7.6 19.6,16.4 12,20.8 4.4,16.4 4.4,7.6"/><path d="M8.5 9.5h7l-7 5h7"/></svg>',
  minimax: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M5 10v4M8.5 7v10M12 5v14M15.5 7v10M19 10v4"/></svg>',
  doubao: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4.5c4.5 0 7.5 3.1 7.5 7.7 0 4.3-3.1 7.3-7.5 7.3s-7.5-3-7.5-7.3C4.5 7.6 7.5 4.5 12 4.5Z"/><circle cx="9.6" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.4" cy="12" r="1.2" fill="currentColor" stroke="none"/></svg>',
  cursor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><polygon points="12,3.2 19.6,7.6 19.6,16.4 12,20.8 4.4,16.4 4.4,7.6"/><path d="M12 12L19.6 7.6M12 12V20.8M12 12L4.4 7.6"/></svg>',
  copilot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 11.2a3.5 3.5 0 0 1 3.5-3.4h7a3.5 3.5 0 0 1 3.5 3.4v2.6a3.2 3.2 0 0 1-3.2 3.2h-1.6a2.2 2.2 0 0 1-2.2-1.8 2.2 2.2 0 0 1-2.2 1.8H8.2A3.2 3.2 0 0 1 5 13.8Z"/><path d="M9.5 11.5v1.6M14.5 11.5v1.6"/></svg>',
  generic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 19.5l3-7.5 7.5-7.5 4.5 4.5-7.5 7.5-7.5 3zm0 0 7.5-7.5m3-7.5 2.2-2.2 4.5 4.5-2.2 2.2"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/></svg>',
});

export function aiProviderSvg(provider) {
  return PROVIDER_SVGS[provider] || PROVIDER_SVGS.generic;
}

export function buildAuthorMarkup(author, { fallbackHuman = 'Anonymous', fallbackAi = 'AI Reviewer' } = {}) {
  if (author && author.type === 'ai') {
    const provider = detectAiProvider(author);
    return `<span class="cc-author cc-author-ai" data-provider="${provider}"><span class="avatar avatar-ai" data-provider="${provider}" aria-hidden="true">${aiProviderSvg(provider)}</span><span>${escapeHtml(author.name || fallbackAi)}</span></span>`;
  }
  const name = (author && author.name) || fallbackHuman;
  return `<span class="cc-author cc-author-user">${humanAvatarMarkup(name, 'avatar cc-avatar')}<span>${escapeHtml(name)}</span></span>`;
}
