// Small DOM helpers and form controls used by the layer editors.

import { formatParam } from '../format.js';

/** Create an element. Props are set as properties where they exist, else as attributes. */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

/**
 * A text input for a number in [min, max]. Up and Down nudge the value (Shift for larger
 * steps). Returns { input, set(value) }; `set` leaves the text alone while it is being
 * edited. `input.editing()` says whether the text has been changed but not yet entered.
 */
export function numberInput({ min = 0, max = 1, digits = 6, step, onChange }) {
  const input = el('input', {
    type: 'text', inputMode: 'decimal', spellcheck: false, autocomplete: 'off',
  });
  let current = NaN;
  let shown = ''; // the text last put in the field, as opposed to typed there
  const show = (value) => {
    shown = input.value = formatParam(value, digits);
  };
  input.editing = () => input.value !== shown;
  const commit = (value) => {
    const clamped = Math.min(max, Math.max(min, value));
    show(clamped);
    if (clamped !== current) {
      current = clamped;
      onChange(clamped);
    }
  };
  input.addEventListener('change', () => {
    const value = Number(input.value);
    if (input.value.trim() === '' || !Number.isFinite(value)) show(current);
    else commit(value);
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      if (!Number.isFinite(current)) return;
      const size = (step ?? Math.max(Math.abs(current), 1e-6) * 0.01) * (event.shiftKey ? 10 : 1);
      commit(current + (event.key === 'ArrowUp' ? size : -size));
    } else if (event.key === 'Escape') {
      show(current);
      input.blur();
    }
  });
  return {
    input,
    set(value) {
      current = value;
      if (!input.editing()) show(value);
    },
  };
}

/** A labelled number input. Returns { element, input, set(value) }. */
export function numberField({ label, title, ...options }) {
  const number = numberInput(options);
  const element = el('label', { class: 'field', title }, el('span', { textContent: label }), number.input);
  return { element, ...number };
}

/** A labelled slider with a number input beside it. Returns { element, set(value) }. */
export function sliderField({ label, title, min, max, step, digits = 4, onChange }) {
  const range = el('input', { type: 'range', min, max, step, 'aria-label': label });
  const number = numberInput({ min, max, digits, step, onChange });
  number.input.setAttribute('aria-label', label);
  range.addEventListener('input', () => onChange(Number(range.value)));
  const element = el('div', { class: 'slider-field', title },
    el('span', { textContent: label }), range, number.input);
  return {
    element,
    set(value) {
      number.set(value);
      range.value = value;
    },
  };
}

export function button(label, onclick, props = {}) {
  return el('button', { type: 'button', class: 'button small', textContent: label, onclick, ...props });
}
