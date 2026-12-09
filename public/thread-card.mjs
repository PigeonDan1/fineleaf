import { buildAuthorMarkup } from './avatars.mjs';
import { canDeleteEntry, canEditEntry, canResolveThreads } from './core/roles.mjs';
import { currentLanguage, t } from './i18n.mjs';
import { escapeHtml } from './latex-preview.mjs';

const timeFormatters = new Map();

export function formatTime(iso) {
  if (!iso) return '';
  try {
    const language = currentLanguage();
    if (!timeFormatters.has(language)) timeFormatters.set(language, new Intl.DateTimeFormat(language, {month:'short', day:'numeric', hour:'2-digit', minute:'2-digit'}));
    return timeFormatters.get(language).format(new Date(iso));
  } catch {
    return '';
  }
}

function buildAuthorHtml(author) {
  return buildAuthorMarkup(author, { fallbackHuman: t('anonymous'), fallbackAi: t('aiReviewer') });
}

function statusBadge(status) {
  return status === 'accepted' || status === 'dismissed'
    ? `<span data-thread-status class="pill pill-${status}">${t(status)}</span>`
    : '';
}

function metaText(c) {
  return [c.subsection, formatTime(c.updatedAt),
    c.replies.length && t('replyCount', {count: c.replies.length}),
    c.acceptedBy && t('acceptedBy', {name: c.acceptedBy})].filter(Boolean).join(' · ');
}

export function createThreadCard(c, {auth, active, replying, draft, renderPreview}) {
  const renderLatexInlineText = text => renderPreview(text, false);
  const isAi = c.author && c.author.type === 'ai';
  const isRootAccepted = c.status === 'accepted' && c.acceptedSource === 'root';
  const hasRootSuggestion = Boolean((c.suggestion || '').trim());
  const isAiDelete = isRootAccepted && isAi && !hasRootSuggestion;
  const isExpanded = active || replying;
  const canResolve = canResolveThreads(auth.currentRole);
  const canEdit = entry => canEditEntry(auth.currentActorId, entry);
  const canDelete = entry => canDeleteEntry(auth.currentRole, auth.currentActorId, entry);
  const acceptButton = (source, accepted, style = '') => canResolve ?
    `<button type="button" class="mini-btn ${style} ${accepted ? 'is-on' : ''}" data-accept-source="${escapeHtml(source)}">
      ${accepted ? t('undo') : t('acceptPreview')}
    </button>` : '';

  const card = document.createElement('div');
  card.className = `comment-card ${c.status === 'accepted' ? 'is-accepted' : ''} ${c.status === 'dismissed' ? 'is-dismissed' : ''} ${active ? 'is-active' : ''} ${isExpanded ? '' : 'is-compact'}`;
  card.dataset.commentId = c.id;

  let sugBlock = '';
  if (hasRootSuggestion) {
    sugBlock = `
      <div data-source="root" class="cc-suggestion ${isRootAccepted ? 'is-active-source' : ''}">
        <div class="cc-sug-head">
          <span>${t('suggestion')}</span>
          <div class="cc-sug-btns">
            <button type="button" class="mini-btn" data-copy-text="${escapeHtml(c.suggestion)}">${t('copy')}</button>
            ${acceptButton('root', isRootAccepted)}
          </div>
        </div>
        <div class="cc-sug-text">${renderPreview(c.suggestion)}</div>
      </div>`;
  } else if (isAiDelete) {
    sugBlock = `
      <div data-source="root" class="cc-suggestion is-delete ${isRootAccepted ? 'is-active-source' : ''}">
        <div class="cc-sug-head">
          <span>${t('proposedDeletion')}</span>
          ${acceptButton('root', isRootAccepted, 'del-accept')}
        </div>
      </div>`;
  }

  const repliesHtml = (c.replies || []).map((r) => {
    const isRepAccepted = c.status === 'accepted' && c.acceptedSource === r.id;
    const repSugHtml = r.suggestion
      ? `<div data-source="${escapeHtml(r.id)}" class="cc-suggestion ${isRepAccepted ? 'is-active-source' : ''}" style="margin:6px 0 0;">
           <div class="cc-sug-head">
             <span>${t('suggestion')}</span>
             <div class="cc-sug-btns">
               <button type="button" class="mini-btn" data-copy-text="${escapeHtml(r.suggestion)}">${t('copy')}</button>
               ${acceptButton(r.id, isRepAccepted)}
             </div>
           </div>
           <div class="cc-sug-text">${renderPreview(r.suggestion)}</div>
         </div>`
      : '';
    return `
      <div class="reply-item" data-reply-id="${escapeHtml(r.id)}">
        <div class="reply-head">
          ${buildAuthorHtml(r.author)}
          <span>
            <span class="reply-time" style="color:var(--text-light);font-size:10.5px;">${formatTime(r.updatedAt)}</span>
            ${canEdit(r) ? `<button type="button" class="cc-act-btn" data-reply-edit="${escapeHtml(r.id)}">${t('edit')}</button>` : ''}
            ${canDelete(r) ? `<button type="button" class="cc-act-btn danger" data-reply-del="${escapeHtml(r.id)}">${t('delete')}</button>` : ''}
          </span>
        </div>
        ${r.text ? `<div class="reply-text">${renderLatexInlineText(r.text)}</div>` : ''}
        ${repSugHtml}
      </div>`;
  }).join('');


  const replyBox = replying
    ? `<form class="inline-composer" data-reply-form="${c.id}">
         <div class="inline-composer-head">
           <span>${t('reply')}</span>
           <button type="button" class="cc-act-btn" data-expand-reply="${c.id}">${t('expandReply')}</button>
         </div>
         <textarea name="text" rows="2" placeholder="${escapeHtml(t('instructionPlaceholder'))}">${escapeHtml(draft.text)}</textarea>
         <textarea name="suggestion" class="ed-mono" rows="2" placeholder="${escapeHtml(t('inlineSuggestionPlaceholder'))}">${escapeHtml(draft.suggestion)}</textarea>
         <div class="inline-composer-foot">
           <button type="button" class="btn-ghost btn-sm" data-cancel-reply>${t('cancel')}</button>
           <button type="submit" class="btn-primary btn-sm">${t('send')}</button>
         </div>
       </form>`
    : '';

  const replyCount = (c.replies || []).length;

  card.innerHTML = `
    <div class="cc-head">
      ${buildAuthorHtml(c.author)}
      <span class="cc-sync" role="status" hidden>${t('savingNote')}</span>
      <div class="cc-tags">
        ${statusBadge(c.status)}
        ${c.category ? `<span class="pill pill-cat">${escapeHtml(c.category === 'Comment' ? t('commentCategory') : c.category)}</span>` : ''}
        ${c.anchorStatus === 'orphaned' ? `<span class="pill pill-dismissed">${t('orphaned')}</span>` : ''}
      </div>
    </div>
    ${c.title ? `<div class="cc-title">${escapeHtml(c.title)}</div>` : ''}
    ${c.quote ? `<div class="cc-quote">“${renderLatexInlineText(c.quote)}”</div>` : ''}
    ${c.comment ? `<div class="cc-body">${renderLatexInlineText(c.comment)}</div>` : ''}
    ${sugBlock}
    <div class="cc-meta">${escapeHtml(metaText(c))}</div>
    <div class="cc-actions">
      <button type="button" class="cc-act-btn" data-act-reply>${t('replyButton', {count:replyCount})}</button>
      ${canEdit(c) ? `<button type="button" class="cc-act-btn" data-act-edit>${t('edit')}</button>` : ''}
      ${canResolve ? `<button type="button" class="cc-act-btn" data-act-dismiss>${c.status === 'dismissed' ? t('restore') : t('dismiss')}</button>` : ''}
      ${canDelete(c) ? `<button type="button" class="cc-act-btn danger" data-act-delete>${t('delete')}</button>` : ''}
    </div>
    ${(repliesHtml || replyBox) ? `<div class="cc-replies">
      ${repliesHtml}
      ${replyBox || `<div><button type="button" class="cc-act-btn" data-act-reply>${t('reply')}</button></div>`}
    </div>` : ''}
  `;

  return card;
}

export function setCardBusy(card, busy) {
  if (card.hasAttribute('aria-busy') === busy) return;
  if (busy) card.setAttribute('aria-busy', 'true');
  else card.removeAttribute('aria-busy');
  card.querySelector('.cc-sync').hidden = !busy;
  for (const el of card.querySelectorAll('button:not([data-copy-text]), textarea')) el.disabled = busy;
}

function sameAuthor(a, b) {
  return a === b || ['id', 'name', 'type', 'model'].every(key => a?.[key] === b?.[key]);
}

function setText(element, value) {
  if (element && element.textContent !== value) element.textContent = value;
}

// Content edits use the normal single-card renderer. Status and acknowledgement
// updates keep the suggestion subtree, including its math, selection and focus.
export function patchThreadCard(card, previous, next, replying) {
  if (Boolean(card.querySelector('.inline-composer')) !== replying ||
      ['quote', 'category', 'title', 'comment', 'suggestion', 'anchorStatus'].some(k => previous[k] !== next[k]) ||
      !sameAuthor(previous.author, next.author) || previous.replies.length !== next.replies.length) return false;
  const aiDeletion = next.author?.type === 'ai' && !next.suggestion?.trim() && next.acceptedSource === 'root';
  if (Boolean(card.querySelector('.cc-suggestion.is-delete')) !== aiDeletion) return false;

  if (previous.replies !== next.replies) {
    // Only remap temporary reply IDs when the server confirms the same content.
    for (const [i, r] of next.replies.entries()) {
      const old = previous.replies[i];
      if (r.text !== old.text || r.suggestion !== old.suggestion || !sameAuthor(r.author, old.author) ||
          (r.id !== old.id && !old.id.startsWith('pending-'))) return false;
    }
    for (const [i, r] of next.replies.entries()) {
      const old = previous.replies[i];
      if (old.id === r.id && old.updatedAt === r.updatedAt) continue;
      const row = card.querySelector(`[data-reply-id="${CSS.escape(old.id)}"]`);
      row.dataset.replyId = r.id;
      for (const key of ['data-source', 'data-reply-edit', 'data-reply-del', 'data-accept-source']) {
        row.querySelector('[' + key + ']')?.setAttribute(key, r.id);
      }
      setText(row.querySelector('.reply-time'), formatTime(r.updatedAt));
    }
  }
  card.dataset.commentId = next.id;
  if (previous.status !== next.status || previous.acceptedSource !== next.acceptedSource) {
    card.classList.toggle('is-accepted', next.status === 'accepted');
    card.classList.toggle('is-dismissed', next.status === 'dismissed');
    card.querySelector('[data-thread-status]')?.remove();
    card.querySelector('.cc-tags').insertAdjacentHTML('afterbegin', statusBadge(next.status));
    for (const box of card.querySelectorAll('.cc-suggestion')) {
      const accepted = next.status === 'accepted' && next.acceptedSource === box.dataset.source;
      box.classList.toggle('is-active-source', accepted);
      const button = box.querySelector('[data-accept-source]');
      button?.classList.toggle('is-on', accepted);
      setText(button, accepted ? t('undo') : t('acceptPreview'));
    }
    setText(card.querySelector('[data-act-dismiss]'), t(next.status === 'dismissed' ? 'restore' : 'dismiss'));
  }
  setText(card.querySelector('.cc-meta'), metaText(next));
  return true;
}
