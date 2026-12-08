import { bindTranslation, t } from "./i18n.mjs";

// Navigation decorates the rendered paper before annotation ranges are restored.
// Keep occurrence IDs in the cached markup so reanchoring can replace DOM nodes.
export function paperNavigation({body, footnotes, references, popover, highlight, openComment, onJump}) {
  const stage = document.getElementById('paper-stage');
  const byId = id => document.getElementById(id);
  let triggerId = '', pinned = false, closeTimer, positionFrame;
  let pendingJump;
  const openEntryId = () => byId(triggerId)?.dataset.paperPreview;

  function close() {
    clearTimeout(closeTimer);
    byId(triggerId)?.setAttribute('aria-expanded', 'false');
    triggerId = '';
    pinned = false;
    popover.hidden = true;
    popover.replaceChildren();
  }

  function position() {
    if (popover.hidden) return;
    const anchor = byId(triggerId);
    if (!anchor) return close();
    const rect = anchor.getBoundingClientRect();

    const margin = 8;
    const topLimit = document.querySelector('.topbar').getBoundingClientRect().bottom + margin;
    const sheet = document.querySelector('.mobile-sheet-open .margin-pane');
    const bottomLimit = document.documentElement.clientHeight - (sheet?.offsetHeight || 0) - margin;
    popover.style.maxHeight = `min(18rem, ${Math.max(1, bottomLimit - topLimit)}px)`;
    const box = popover.getBoundingClientRect();
    const left = Math.min(Math.max(rect.left - 12, margin), document.documentElement.clientWidth - box.width - margin);
    const below = rect.bottom + 5;
    const above = rect.top - box.height - 5;
    const top = below + box.height <= bottomLimit ? below : above;
    popover.style.left = left + 'px';
    popover.style.top = Math.max(topLimit, Math.min(top, bottomLimit - box.height)) + 'px';
  }

  function schedulePosition() {
    if (popover.hidden || positionFrame) return;
    positionFrame = requestAnimationFrame(() => { positionFrame = 0; position(); });
  }
  window.addEventListener('scroll', schedulePosition, {capture: true, passive: true});
  window.addEventListener('resize', schedulePosition);

  function backLink(id, text, key, vars) {
    const a = document.createElement('a');
    a.href = '#' + id;
    a.className = 'paper-jump';
    a.textContent = text;
    bindTranslation(a, 'title', key, vars);
    bindTranslation(a, 'aria-label', key, vars);
    return a;
  }

  function prepare() {
    close();
    const citations = new Map();
    let section = 'Abstract';

    function indexTrigger(a) {
      const entry = byId(a.hash.slice(1));
      if (!entry) return;
      const note = a.closest('.fn-ref');
      if (note) {
        a.id = 'call-' + entry.id;
        note.removeAttribute('title');
        bindTranslation(a, 'aria-label', 'footnoteNumber', {number: a.textContent});
        const number = entry.querySelector('sup');
        number.replaceChildren(backLink(a.id, number.textContent, 'returnToFootnote', {number: a.textContent}));
        entry.querySelectorAll('.cite-link').forEach(indexTrigger);
      } else {
        const occurrences = citations.get(entry.id) || [];
        a.id = 'call-' + entry.id + '-' + (occurrences.length + 1);
        occurrences.push({id: a.id, section});
        citations.set(entry.id, occurrences);
        bindTranslation(a, 'aria-label', 'referenceNumber', {number: a.textContent});
      }
      a.removeAttribute('title');
      a.dataset.paperPreview = entry.id;
      a.setAttribute('aria-haspopup', 'dialog');
      a.setAttribute('aria-controls', popover.id);
      a.setAttribute('aria-expanded', 'false');
    }
    for (const block of body.children) {
      if (block === references) continue;
      if (block.matches('h2, h3, h4')) section = (block.querySelector('.sec-num')?.textContent || block.textContent).replace(/\.$/, '');
      block.querySelectorAll('.fn-ref a, .cite-link').forEach(indexTrigger);
    }

    for (const [entryId, occurrences] of citations) {
      const entry = byId(entryId);
      const number = entry.querySelector('.ref-num');
      const main = backLink(occurrences[0].id, number.textContent, 'returnToReference', {number: number.textContent});
      number.replaceChildren(main);
      if (occurrences.length < 2) continue;
      const nav = document.createElement('span');
      nav.className = 'ref-returns';
      nav.append('↩');
      occurrences.forEach(({id, section}, i) => {
        const a = backLink(id, String(i + 1), 'citationOccurrence', {section, number: i + 1});
        nav.append(' ', a);
      });
      entry.lastElementChild.append(' ', nav);
    }

    for (const root of [body, footnotes]) {
      for (const a of root.querySelectorAll('.ref-link')) {
        if (!byId(a.hash.slice(1))) {
          a.removeAttribute('href');
          bindTranslation(a, 'title', 'missingReference');
          continue;
        }
        const prefix = a.previousSibling;
        const match = prefix?.nodeType === Node.TEXT_NODE &&
          prefix.data.match(/\b(?:Sections?|Secs?\.|Figures?|Figs?\.|Tables?|Equations?|Eqs?\.|Appendix|App\.)\s+$/i);
        if (match) a.prepend(prefix.splitText(match.index));
      }
      root.querySelectorAll('.ref-app').forEach(el => { bindTranslation(el, 'title', 'missingAppendix'); });
    }
  }

  function copyEntry(entry) {
    const content = entry.querySelector('.entry-text').cloneNode(true);
    // Preview links navigate via the indexed occurrence in the bottom list.
    content.querySelectorAll('[id]').forEach(el => { el.dataset.origin = el.id; el.removeAttribute('id'); });
    return content;
  }

  function refreshFootnote(id) {
    if (popover.hidden || openEntryId() !== id) return;
    const current = popover.querySelector('.entry-text');
    const next = copyEntry(byId(id));
    if (!current.isEqualNode(next)) current.replaceWith(next);
    position();
  }

  function revealActiveMark() {
    const mark = popover.querySelector('[data-comment-id].is-active');
    if (!mark) return;
    const rect = mark.getBoundingClientRect();
    const box = popover.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) popover.scrollTop += rect.top - box.top - 8;
  }

  function pinFootnote() {
    if (!popover.hidden && footnotes.contains(byId(openEntryId()))) {
      clearTimeout(closeTimer);
      pinned = true;
    }
  }
  popover.addEventListener('pointerdown', pinFootnote);

  function show(a, pin) {
    clearTimeout(closeTimer);
    const id = a.dataset.paperPreview;
    const entry = byId(id);
    if (!entry) return;
    if (triggerId !== a.id || popover.hidden) {
      const labelKey = a.dataset.i18nAriaLabel;
      const vars = {number: a.textContent};
      const heading = document.createElement('strong');
      heading.className = 'preview-label';
      bindTranslation(heading, '', labelKey, vars);
      byId(triggerId)?.setAttribute('aria-expanded', 'false');
      popover.replaceChildren(heading, copyEntry(entry));
      const destination = references.contains(entry) ? 'references' : 'footnotes';
      const actions = document.createElement('div');
      actions.className = 'preview-actions';
      const jump = backLink(entry.id, t(destination), 'jumpTo', {target: {key: destination}});
      bindTranslation(jump, '', destination);
      actions.append(jump);
      const mark = a.closest('[data-comment-id]') || a.querySelector('[data-comment-id]');
      if (mark && !footnotes.contains(entry)) {
        const button = document.createElement('button');
        button.type = 'button';
        bindTranslation(button, '', 'viewComment');
        button.addEventListener('click', () => { close(); openComment(mark.dataset.commentId); });
        actions.append(button);
      }
      popover.append(actions);
      bindTranslation(popover, 'aria-label', labelKey, vars);
      popover.hidden = false;
      popover.scrollTop = 0;
      triggerId = a.id;
      a.setAttribute('aria-expanded', 'true');
    }
    pinned = pin;
    position();
  }

  const triggerSelector = '[data-paper-preview]';
  document.addEventListener('pointerover', e => {
    if (e.pointerType === 'touch' || e.buttons || pinned) return;
    if (popover.contains(e.target)) { clearTimeout(closeTimer); return; }
    const a = e.target.closest(triggerSelector);
    if (a && getSelection().isCollapsed) show(a, false);
  });
  document.addEventListener('pointerout', e => {
    if (popover.hidden || pinned || e.pointerType === 'touch') return;
    const anchor = byId(triggerId);
    if (!anchor?.contains(e.target) && !popover.contains(e.target)) return;
    if (anchor?.contains(e.relatedTarget) || popover.contains(e.relatedTarget)) return;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(close, 180);
  });

  function alignAfterScroll(target, desiredTop, whenAligned) {
    pendingJump?.abort();
    const controller = new AbortController();
    pendingJump = controller;
    const {signal} = controller;
    // Late font layout can move a distant destination during native smooth scrolling.
    // Align once at arrival, relinquishing the scroll as soon as the reader interacts.
    async function finish() {
      await document.fonts.ready;
      if (signal.aborted) return;
      controller.abort();
      if (!target.isConnected) return;
      const delta = target.getBoundingClientRect().top - desiredTop();
      if (Math.abs(delta) > 1) stage.scrollTo({top: stage.scrollTop + delta, behavior: 'instant'});
      whenAligned?.();
    }
    for (const type of ['pointerdown', 'wheel', 'keydown', 'touchstart']) {
      window.addEventListener(type, () => controller.abort(), {once: true, passive: true, signal});
    }
    let settleTimer;
    function afterScroll() {
      clearTimeout(settleTimer);
      settleTimer = setTimeout(finish, 100);
    }
    stage.addEventListener('scroll', afterScroll, {passive: true, signal});
    signal.addEventListener('abort', () => clearTimeout(settleTimer), {once: true});
    afterScroll();
  }

  function jump(target) {
    const id = target.id;
    if (target.dataset.replacedBy) {
      const commentId = CSS.escape(target.dataset.replacedBy);
      target = body.querySelector(`.ann-accepted-block[data-comment-id="${commentId}"]`) || target;
    } else if (target.dataset.blockId && target.parentElement.matches('[data-block-group]')) {
      target = target.parentElement;
    }
    onJump();
    close();
    alignAfterScroll(target, () => stage.getBoundingClientRect().top + (parseFloat(getComputedStyle(target).scrollMarginTop) || 0), () => highlight(target));
    if (!target.hasAttribute('tabindex') && !target.matches('a[href]')) target.tabIndex = -1;
    if (location.hash !== '#' + id) history.pushState(null, '', '#' + id);
    target.focus({preventScroll: true});
    target.scrollIntoView({block: 'start', inline: 'nearest',
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
  }

  function rememberCitation(a) {
    if (a?.matches('.cite-link')) {
      const back = byId(a.dataset.paperPreview)?.querySelector('.ref-num a');
      if (back) back.href = '#' + a.id;
    }
  }

  document.addEventListener('click', e => {
    const a = e.target.closest('a');
    const noteId = openEntryId();
    const card = e.target.closest('.comment-card');
    const workingOnNote = pinned && footnotes.contains(byId(noteId)) && (
      e.target.closest('#selection-btn, #editor-overlay, #status-filter') ||
      (card && byId(noteId).querySelector(`[data-comment-id="${CSS.escape(card.dataset.commentId)}"]`))
    );
    if (!workingOnNote && !popover.contains(e.target) && !a?.matches(triggerSelector)) close();
    if (popover.contains(e.target) && e.target.closest('[data-comment-id]')) {
      if (a) e.preventDefault();
      if (getSelection().isCollapsed) openComment(e.target.closest('[data-comment-id]').dataset.commentId);
      return;
    }
    if (!a || e.button || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (!a.closest('#paper-sheet, #paper-popover, #toc-nav')) return;
    if (!a.matches('[data-paper-preview], .paper-jump, .ref-link[href], .toc-item')) return;
    if (stage.hidden && a.matches('.toc-item')) return;
    e.preventDefault();
    if (!getSelection().isCollapsed && e.detail > 0) return;
    if (a.matches(triggerSelector)) {
      const origin = byId(a.dataset.origin || a.id);
      if (!origin) return;
      rememberCitation(origin);
      if (pinned && triggerId === origin.id && !origin.closest('.fn-ref')) return close();
      show(origin, true);
      if (!e.detail) popover.focus({preventScroll: true});
    } else {
      if (popover.contains(a)) rememberCitation(byId(triggerId));
      const target = byId(a.hash.slice(1));
      if (target) jump(target);
    }
  }, true);

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !popover.hidden && byId('editor-overlay').hidden) {
      const a = byId(triggerId);
      const restoreFocus = popover.contains(document.activeElement);
      close();
      if (restoreFocus) a?.focus({preventScroll: true});
    }
  });
  function showPinned(a) {
    show(a, true);
    revealActiveMark();
  }
  return {prepare, close, refreshFootnote, pinFootnote, showPinned, jump, alignAfterScroll, schedulePosition};
}
