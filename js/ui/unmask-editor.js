// The card of an Unmask layer. There is nothing to set, so it only says what the layer
// does where it stands.

import { el } from './fields.js';

/** `ctx` (see layer-panel.js) gives isMasked(): whether a mask reaches this layer. */
export function unmaskEditor(ctx) {
  const note = el('p', { class: 'editor-note' });
  return {
    element: el('div', { class: 'editor' }, note),
    refresh() {
      note.textContent = ctx.isMasked()
        ? 'Ends the mask above: the layers below act on the whole picture.'
        : 'There is no mask above this layer to remove.';
    },
  };
}
