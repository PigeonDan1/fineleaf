import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  AI_PROVIDERS,
  AVATAR_TONE_COUNT,
  aiProviderSvg,
  applyHumanAvatar,
  buildAuthorMarkup,
  detectAiProvider,
  humanAvatarMarkup,
  humanInitial,
  humanTone,
} from '../public/avatars.mjs';

test('detectAiProvider recognizes all 15 preset providers by author.name', () => {
  const cases = [
    ['Gemini', 'gemini'],
    ['Gemini 4 Neon', 'gemini'],
    ['Google Reviewer', 'gemini'],
    ['Antigravity', 'gemini'],
    ['OpenAI', 'openai'],
    ['GPT-5', 'openai'],
    ['GPT-6.2 Astra', 'openai'],
    ['GPT6.2 Astra', 'openai'],
    ['ChatGPT', 'openai'],
    ['Codex', 'openai'],
    ['o1', 'openai'],
    ['o3', 'openai'],
    ['o4-mini', 'openai'],
    ['Claude', 'claude'],
    ['Anthropic', 'claude'],
    ['Claude Opus', 'claude'],
    ['Claude Opus 5.5', 'claude'],
    ['Sonnet 4', 'claude'],
    ['Haiku', 'claude'],
    ['Grok', 'grok'],
    ['xAI', 'grok'],
    ['x.ai', 'grok'],
    ['Muse', 'muse'],
    ['DeepSeek', 'deepseek'],
    ['Qwen', 'qwen'],
    ['Tongyi', 'qwen'],
    ['千问', 'qwen'],
    ['DashScope', 'qwen'],
    ['Kimi', 'kimi'],
    ['Moonshot', 'kimi'],
    ['Llama 3.3', 'llama'],
    ['Meta', 'llama'],
    ['Mistral', 'mistral'],
    ['Mixtral', 'mistral'],
    ['Codestral', 'mistral'],
    ['Devstral', 'mistral'],
    ['GLM-4', 'glm'],
    ['ChatGLM', 'glm'],
    ['Zhipu', 'glm'],
    ['智谱', 'glm'],
    ['MiniMax', 'minimax'],
    ['Doubao', 'doubao'],
    ['豆包', 'doubao'],
    ['Seed Reviewer', 'doubao'],
    ['Cursor', 'cursor'],
    ['Copilot', 'copilot'],
    ['GitHub Copilot', 'copilot'],
  ];
  for (const [name, expected] of cases) {
    assert.equal(detectAiProvider({ type: 'ai', name }), expected, `Failed for name="${name}"`);
  }
});

test('detectAiProvider recognizes all 15 preset providers by author.model', () => {
  const cases = [
    ['gemini-4-neon', 'gemini'],
    ['gpt-6.2-astra', 'openai'],
    ['claude-opus-5-5', 'claude'],
    ['grok-3', 'grok'],
    ['muse-1', 'muse'],
    ['deepseek-r1', 'deepseek'],
    ['qwen2.5-72b', 'qwen'],
    ['kimi-k2', 'kimi'],
    ['llama-3.3-70b', 'llama'],
    ['mistral-large', 'mistral'],
    ['glm-4-plus', 'glm'],
    ['minimax-01', 'minimax'],
    ['doubao-pro', 'doubao'],
    ['cursor-fast', 'cursor'],
    ['copilot-chat', 'copilot'],
  ];
  for (const [model, expected] of cases) {
    assert.equal(
      detectAiProvider({ type: 'ai', name: 'Automated Reviewer', model }),
      expected,
      `Failed for model="${model}"`,
    );
  }
  assert.equal(detectAiProvider({ type: 'ai', name: 'Claude', model: 'gpt-5' }), 'claude');
});

test('detectAiProvider uses generic fallback for unrecognized or boundary non-matching AI strings', () => {
  const genericNames = [
    'Reviewer Agent',
    'AI Reviewer',
    'Metadata Bot',
    'Seeded Checker',
    'Amused',
    'Museum Guide',
    'foo3bar',
    'o365',
    '',
  ];
  for (const name of genericNames) {
    assert.equal(detectAiProvider({ type: 'ai', name, model: '' }), 'generic', `Expected generic for "${name}"`);
  }
});

test('human authors never receive AI vendor logos even if named after AI models', () => {
  for (const name of ['Claude', 'Gemini', 'Codex', 'Grok', 'Cursor', 'Copilot']) {
    assert.equal(detectAiProvider({ type: 'user', name, model: 'gpt-5' }), null);
    assert.equal(detectAiProvider({ name }), null);
    const markup = buildAuthorMarkup({ type: 'user', name });
    assert.ok(markup.includes('cc-author-user'));
    assert.ok(!markup.includes('avatar-ai'));
    assert.ok(!markup.includes('data-provider='));
  }
  assert.equal(detectAiProvider(null), null);
});

test('aiProviderSvg provides valid inline geometric SVGs for all 15 providers and generic', () => {
  assert.equal(AI_PROVIDERS.length, 15);
  for (const provider of [...AI_PROVIDERS, 'generic']) {
    const svg = aiProviderSvg(provider);
    assert.ok(svg.startsWith('<svg '), `Missing <svg> for ${provider}`);
    assert.ok(svg.includes('viewBox="0 0 24 24"'), `Unexpected viewBox for ${provider}`);
    assert.ok(svg.includes('aria-hidden="true"'), `Missing aria-hidden for ${provider}`);
    assert.ok(/<(?:path|polygon|rect|circle)\b/.test(svg), `Missing vector shape for ${provider}`);
    assert.ok(!/https?:\/\//i.test(svg), `Unexpected external URL in ${provider} SVG`);
  }
});

test('humanTone is deterministic across case/whitespace and bounded to 0..7', () => {
  for (const name of ['You', 'Alice', 'Bob', 'Ada Reviewer', '张伟', '  alice  ', '']) {
    const tone = humanTone(name);
    assert.equal(Number.isInteger(tone), true);
    assert.ok(tone >= 0 && tone < AVATAR_TONE_COUNT);
  }
  assert.equal(humanTone('Alice'), humanTone('  alice  '));
  assert.equal(humanTone('Bob'), humanTone('BOB'));
  assert.equal(humanTone('张伟'), humanTone(' 张伟 '));
});

test('humanInitial and applyHumanAvatar handle ASCII, CJK, surrogate-pair emoji, and empty names', () => {
  assert.equal(humanInitial('alice'), 'A');
  assert.equal(humanInitial('  bob'), 'B');
  assert.equal(humanInitial('张伟'), '张');
  assert.equal(humanInitial('🦊 Fox'), '🦊');
  assert.equal(humanInitial(''), '?');
  assert.equal(humanInitial('   '), '?');

  const el = { textContent: '', dataset: {} };
  applyHumanAvatar(el, '  bob  ');
  assert.equal(el.textContent, 'B');
  assert.equal(el.dataset.avatarTone, String(humanTone('Bob')));

  const markup = humanAvatarMarkup('<Bob & "Co">', 'avatar collaborator');
  assert.ok(markup.includes(`data-avatar-tone="${humanTone('<Bob & "Co">')}"`));
  assert.ok(markup.includes('>&lt;<'));

  const aiHtml = buildAuthorMarkup({ type: 'ai', name: 'GPT-6.2 Astra', model: 'gpt-6.2-astra' });
  assert.ok(aiHtml.includes('class="cc-author cc-author-ai" data-provider="openai"'));
  assert.ok(aiHtml.includes('class="avatar avatar-ai" data-provider="openai"'));
});

test('locale catalogs match keys symmetrically, remove shareLocalOnly, and define owner errors', () => {
  const en = JSON.parse(readFileSync(new URL('../public/locales/en.json', import.meta.url), 'utf8'));
  const zh = JSON.parse(readFileSync(new URL('../public/locales/zh-CN.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal('shareLocalOnly' in en, false);
  assert.equal('shareLocalOnly' in zh, false);
  for (const key of ['ERR_OWNER_EXISTS', 'ERR_OWNER_REQUIRED', 'ERR_OWNER_CONFLICT', 'manageUsers']) {
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en missing ${key}`);
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh-CN missing ${key}`);
  }
});
