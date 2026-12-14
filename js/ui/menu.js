// A small pop-up menu anchored to a button.

import { el } from './fields.js';

let closeCurrent = null;

/**
 * Open a menu below `anchor`. Items are { label, action, disabled?, checked? }, where
 * `checked` (true or false) makes the item one of a set of choices, or { separator: true }.
 * The menu lines up with the anchor's right edge unless `align` is 'left'.
 */
export function openMenu(anchor, items, { align = 'right' } = {}) {
  closeCurrent?.();
  const menu = el('div', { class: 'menu', role: 'menu' });
  const controller = new AbortController();
  const close = () => {
    controller.abort();
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    closeCurrent = null;
  };
  closeCurrent = close;

  const choices = items.some((item) => item.checked !== undefined);
  for (const item of items) {
    if (item.separator) {
      menu.append(el('hr', { class: 'menu-separator' }));
      continue;
    }
    const choice = item.checked !== undefined;
    const button = el('button', {
      type: 'button',
      class: 'menu-item',
      role: choice ? 'menuitemradio' : 'menuitem',
      disabled: !!item.disabled,
      onclick: () => {
        close();
        item.action();
      },
    },
    // Room for a tick beside every item if any item can have one.
    choices ? el('span', { class: 'menu-check', 'aria-hidden': 'true', textContent: item.checked ? '✓' : '' }) : null,
    el('span', { textContent: item.label }));
    if (choice) button.setAttribute('aria-checked', item.checked);
    menu.append(button);
  }
  document.body.append(menu);
  anchor.setAttribute('aria-expanded', 'true');

  // Line up with the anchor, flipping above it if there is no room below.
  const rect = anchor.getBoundingClientRect();
  const wanted = align === 'left' ? rect.left : rect.right - menu.offsetWidth;
  const left = Math.max(8, Math.min(wanted, innerWidth - menu.offsetWidth - 8));
  const below = rect.bottom + 4;
  const top = below + menu.offsetHeight > innerHeight - 8 ? rect.top - 4 - menu.offsetHeight : below;
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.max(8, top)}px`;

  const enabled = () => [...menu.querySelectorAll('.menu-item:not(:disabled)')];
  enabled()[0]?.focus();
  const { signal } = controller;
  menu.addEventListener('keydown', (event) => {
    const options = enabled();
    const index = options.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') options[(index + 1) % options.length]?.focus();
    else if (event.key === 'ArrowUp') options[(index - 1 + options.length) % options.length]?.focus();
    else if (event.key === 'Escape') {
      close();
      anchor.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }, { signal });
  document.addEventListener('pointerdown', (event) => {
    if (!menu.contains(event.target)) close();
  }, { capture: true, signal });
  window.addEventListener('blur', close, { signal });
  window.addEventListener('resize', close, { signal });
  document.addEventListener('scroll', close, { capture: true, signal });
}
