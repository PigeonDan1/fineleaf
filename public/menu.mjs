export function createMenu({ wrap, button, menu }) {
  let pointerInside = false;
  let closingFromTab = false;
  let tabTimer = 0;

  const isOpen = () => !menu.hidden;

  function getItems() {
    return [...menu.querySelectorAll('[role="menuitem"]')].filter(
      item => !item.hidden && !item.disabled && item.getAttribute('aria-disabled') !== 'true' && !item.closest('[hidden]'),
    );
  }

  function focusItem(item) {
    if (!item) return;
    item.tabIndex = -1;
    item.focus({ preventScroll: true });
  }

  function position() {
    if (!isOpen()) return;
    const margin = 8;
    const gap = 6;
    menu.style.left = '';
    menu.style.right = '0px';
    menu.style.top = `calc(100% + ${gap}px)`;
    menu.style.bottom = '';
    menu.style.maxWidth = '';
    menu.style.maxHeight = '';

    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const wrapRect = wrap.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const scaleX = menu.offsetWidth ? menuRect.width / menu.offsetWidth : 1;
    const scaleY = menu.offsetHeight ? menuRect.height / menu.offsetHeight : 1;

    const maxViewportW = Math.max(120, vw - margin * 2);
    menu.style.maxWidth = `${Math.floor(maxViewportW / scaleX)}px`;

    const measuredRect = menu.getBoundingClientRect();
    const menuW = Math.min(measuredRect.width, maxViewportW);
    const desiredLeft = Math.max(margin, Math.min(wrapRect.right - menuW, vw - margin - menuW));
    menu.style.left = `${(desiredLeft - wrapRect.left) / scaleX}px`;
    menu.style.right = 'auto';

    const spaceBelow = Math.max(0, vh - margin - (wrapRect.bottom + gap));
    const spaceAbove = Math.max(0, wrapRect.top - gap - margin);
    const menuH = measuredRect.height;

    if (menuH <= spaceBelow || spaceBelow >= spaceAbove) {
      menu.style.top = `calc(100% + ${gap}px)`;
      menu.style.bottom = '';
      menu.style.maxHeight = `${Math.max(100, Math.floor(spaceBelow / scaleY))}px`;
    } else {
      const maxAbove = Math.max(100, Math.floor(spaceAbove / scaleY));
      menu.style.maxHeight = `${maxAbove}px`;
      menu.style.top = 'auto';
      menu.style.bottom = `calc(100% + ${gap}px)`;
    }
  }

  function open(focusTarget = null) {
    clearTimeout(tabTimer);
    closingFromTab = false;
    for (const item of menu.querySelectorAll('[role="menuitem"]')) {
      item.tabIndex = -1;
    }
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    position();
    const items = getItems();
    if (focusTarget === 'first') focusItem(items[0]);
    else if (focusTarget === 'last') focusItem(items.at(-1));
  }

  function close({ restoreFocus = false } = {}) {
    clearTimeout(tabTimer);
    closingFromTab = false;
    if (!isOpen()) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus && !button.disabled && button.offsetParent !== null) {
      button.focus({ preventScroll: true });
    }
  }

  button.addEventListener('click', () => {
    if (isOpen()) close({ restoreFocus: false });
    else open();
  });

  button.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (isOpen()) close({ restoreFocus: false });
      else open('first');
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      open('first');
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      open('last');
    }
  });

  menu.addEventListener('keydown', (event) => {
    if (!isOpen()) return;
    const items = getItems();
    if (!items.length) return;
    const index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusItem(items[(index + 1) % items.length]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusItem(items[index <= 0 ? items.length - 1 : index - 1]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusItem(items[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusItem(items.at(-1));
    }
  });

  wrap.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || !isOpen()) return;
    closingFromTab = true;
    clearTimeout(tabTimer);
    tabTimer = setTimeout(() => {
      closingFromTab = false;
      if (isOpen()) close({ restoreFocus: false });
    }, 0);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && isOpen()) {
      event.preventDefault();
      event.stopPropagation();
      close({ restoreFocus: true });
    }
  }, true);

  menu.addEventListener('click', (event) => {
    const item = event.target.closest('[role="menuitem"]');
    if (!item || item.hidden || item.disabled || item.getAttribute('aria-disabled') === 'true') return;
    close({ restoreFocus: false });
  }, true);

  wrap.addEventListener('pointerdown', () => { pointerInside = true; }, true);
  window.addEventListener('pointerup', () => { pointerInside = false; }, true);
  window.addEventListener('pointercancel', () => { pointerInside = false; }, true);

  document.addEventListener('pointerdown', (event) => {
    if (isOpen() && !wrap.contains(event.target)) {
      close({ restoreFocus: false });
    }
  }, true);

  wrap.addEventListener('focusout', (event) => {
    if (!isOpen()) return;
    if (closingFromTab) {
      closingFromTab = false;
      clearTimeout(tabTimer);
      close({ restoreFocus: false });
      return;
    }
    if (pointerInside) return;
    if (!event.relatedTarget || !wrap.contains(event.relatedTarget)) {
      close({ restoreFocus: false });
    }
  });

  window.addEventListener('blur', () => {
    pointerInside = false;
    if (isOpen()) close({ restoreFocus: false });
  });

  window.addEventListener('resize', () => {
    if (isOpen()) position();
  });

  return { open, close, isOpen, reposition: position };
}
