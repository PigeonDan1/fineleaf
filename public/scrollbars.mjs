import { bindTranslation } from "./i18n.mjs";

// Keep native scrolling, keyboard navigation and touch momentum in each pane.
export function overlayScrollbar(scroller, content, label, onDrag, {horizontal = false, isDisabled} = {}) {
  const thumb = document.createElement('div');
  const pane = scroller.closest('.margin-pane') || scroller;
  thumb.className = 'scroll-thumb';
  thumb.dataset.scroller = scroller.id;
  thumb.setAttribute('role', 'scrollbar');
  thumb.setAttribute('aria-controls', scroller.id);
  bindTranslation(thumb, 'aria-label', label);
  thumb.setAttribute('aria-orientation', horizontal ? 'horizontal' : 'vertical');
  thumb.tabIndex = 0;
  document.getElementById('app').append(thumb);

  let frame, timer, drag;
  const metrics = () => horizontal
    ? {viewport:scroller.clientWidth, size:scroller.scrollWidth, offset:scroller.scrollLeft}
    : {viewport:scroller.clientHeight, size:scroller.scrollHeight, offset:scroller.scrollTop};
  const dimension = horizontal ? 'width' : 'height';
  const coordinate = horizontal ? 'clientX' : 'clientY';
  const axis = horizontal ? 'left' : 'top';
  const gutter = horizontal ? 12 : 0;
  function position() {
    frame = 0;
    const rect = scroller.getBoundingClientRect();
    const {viewport, size, offset} = metrics();
    const max = size - viewport;
    thumb.hidden = viewport <= gutter + 4 || max <= 0 || pane.hidden || pane.inert;
    if (isDisabled) {
      const disabled = isDisabled();
      thumb.setAttribute('aria-disabled', String(disabled));
      thumb.tabIndex = disabled ? -1 : 0;
    }
    if (thumb.hidden) return;
    const track = viewport - gutter - 4;
    const length = Math.min(track, Math.max(24, track * viewport / size));
    const fraction = Math.min(1, Math.max(0, offset / max));
    const along = 2 + (track - length) * fraction;
    thumb.style[dimension] = length + 'px';
    thumb.style.transform = horizontal
      ? `translate(${rect.left + along}px, ${rect.bottom - 12}px)`
      : `translate(${rect.right - 12}px, ${rect.top + along}px)`;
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
    if (e.button !== 0 || isDisabled?.()) return;
    e.preventDefault();
    onDrag?.(scroller);
    thumb.setPointerCapture(e.pointerId);
    const {viewport, size, offset} = metrics();
    drag = {start:e[coordinate], offset,
      ratio:(size - viewport) / Math.max(1, viewport - parseFloat(thumb.style[dimension]) - gutter - 4)};
    thumb.classList.add('dragging');
  });
  thumb.addEventListener('pointermove', e => {
    if (!drag || isDisabled?.() || !thumb.hasPointerCapture(e.pointerId)) return;
    onDrag?.(scroller);
    scroller.scrollTo({[axis]:drag.offset + (e[coordinate] - drag.start) * drag.ratio, behavior:'instant'});
  });
  thumb.addEventListener('lostpointercapture', () => {
    drag = null;
    thumb.classList.remove('dragging');
    reveal();
  });
  thumb.addEventListener('keydown', e => {
    if (isDisabled?.()) return;
    const {viewport, size} = metrics();
    const arrows = horizontal ? {ArrowLeft:-40, ArrowRight:40} : {ArrowUp:-40, ArrowDown:40};
    const deltas = {...arrows, PageUp:-viewport, PageDown:viewport, Home:-size, End:size};
    if (!(e.key in deltas)) return;
    e.preventDefault();
    onDrag?.(scroller);
    scroller.scrollBy({[axis]:deltas[e.key], behavior:'instant'});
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
