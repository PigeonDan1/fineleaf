import { bindTranslation } from "./i18n.mjs";

// Keep native scrolling, keyboard navigation and touch momentum in each pane.
export function overlayScrollbar(scroller, content, label, onDrag) {
  const thumb = document.createElement('div');
  const pane = scroller.closest('.margin-pane') || scroller;
  thumb.className = 'scroll-thumb';
  thumb.dataset.scroller = scroller.id;
  thumb.setAttribute('role', 'scrollbar');
  thumb.setAttribute('aria-controls', scroller.id);
  bindTranslation(thumb, 'aria-label', label);
  thumb.setAttribute('aria-orientation', 'vertical');
  thumb.tabIndex = 0;
  document.getElementById('app').append(thumb);

  let frame, timer, drag;
  function position() {
    frame = 0;
    const rect = scroller.getBoundingClientRect();
    const height = scroller.clientHeight, max = scroller.scrollHeight - height;
    thumb.hidden = !height || max <= 0 || pane.hidden || pane.inert;
    if (thumb.hidden) return;
    const length = Math.min(height - 4, Math.max(24, (height - 4) * height / scroller.scrollHeight));
    const travel = height - length - 4;
    const fraction = Math.min(1, Math.max(0, scroller.scrollTop / max));
    thumb.style.height = length + 'px';
    thumb.style.transform = `translate(${rect.right - 12}px, ${rect.top + 2 + travel * fraction}px)`;
    thumb.setAttribute('aria-valuenow', Math.round(100 * fraction));
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(position);
  }
  function reveal() {
    thumb.classList.add('scrolling');
    clearTimeout(timer);
    timer = setTimeout(() => thumb.classList.remove('scrolling'), 650);
    schedule();
  }
  scroller.addEventListener('scroll', reveal, {passive:true});
  scroller.addEventListener('pointerenter', () => {thumb.classList.add('over-pane'); schedule();});
  scroller.addEventListener('pointerleave', () => thumb.classList.remove('over-pane'));
  thumb.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    onDrag?.(scroller);
    thumb.setPointerCapture(e.pointerId);
    drag = {y:e.clientY, top:scroller.scrollTop,
      ratio:(scroller.scrollHeight - scroller.clientHeight) / Math.max(1, scroller.clientHeight - thumb.offsetHeight - 4)};
    thumb.classList.add('dragging');
  });
  thumb.addEventListener('pointermove', e => {
    if (!drag || !thumb.hasPointerCapture(e.pointerId)) return;
    onDrag?.(scroller);
    scroller.scrollTo({top:drag.top + (e.clientY - drag.y) * drag.ratio, behavior:'instant'});
  });
  thumb.addEventListener('lostpointercapture', () => {
    drag = null;
    thumb.classList.remove('dragging');
    reveal();
  });
  thumb.addEventListener('keydown', e => {
    const step = scroller.clientHeight;
    const deltas = {ArrowUp:-40, ArrowDown:40, PageUp:-step, PageDown:step, Home:-scroller.scrollHeight, End:scroller.scrollHeight};
    if (!(e.key in deltas)) return;
    e.preventDefault();
    onDrag?.(scroller);
    scroller.scrollBy({top:deltas[e.key], behavior:'instant'});
  });
  const resize = new ResizeObserver(schedule);
  resize.observe(scroller);
  if (content) resize.observe(content);
  else {
    // The annotation rail has independently sized cards and a changing filter.
    const observeCards = new MutationObserver(records => {
      for (const record of records) {
        for (const card of record.removedNodes) if (card.nodeType === 1) resize.unobserve(card);
        for (const card of record.addedNodes) if (card.nodeType === 1) resize.observe(card);
      }
      schedule();
    });
    observeCards.observe(scroller, {childList:true});
  }
  pane.addEventListener('transitionend', schedule);
  return schedule;
}
