// Controls for a Levels layer: black, midtone and white arrows under the input histogram.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField } from './fields.js';
import { levels } from '../stretch/types/levels.js';

const MIN_RANGE = 1e-9; // smallest allowed white − black
const MID_LIMIT = 1e-6;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * `ctx` (see layer-panel.js) gives access to the layer: params(), setParams(patch),
 * curve(), inputSummary() and the histogram `source`.
 */
export function levelsEditor(ctx) {
  const set = {
    black: (value) => ctx.setParams({ black: Math.min(value, ctx.params().white - MIN_RANGE) }),
    white: (value) => ctx.setParams({ white: Math.max(value, ctx.params().black + MIN_RANGE) }),
    mid: (value) => ctx.setParams({ mid: clamp(value, MID_LIMIT, 1 - MID_LIMIT) }),
  };

  const view = new HistogramView({ height: 110, markerStrip: true });
  view.source = ctx.source;
  view.onMarkerDrag = (id, value) => {
    if (id !== 'mid') {
      set[id](value);
    } else {
      // The midtone arrow sits at the input value that maps to 0.5.
      const { black, white } = ctx.params();
      set.mid((value - black) / (white - black));
    }
  };

  const black = numberField({ label: 'Black', title: 'Input value mapped to 0', onChange: set.black });
  const mid = numberField({
    label: 'Midtones',
    title: 'Fraction of the black–white range mapped to 0.5 (0.5 leaves midtones unchanged)',
    onChange: set.mid,
  });
  const white = numberField({ label: 'White', title: 'Input value mapped to 1', onChange: set.white });

  const element = el('div', { class: 'editor' },
    view.element,
    el('div', { class: 'field-row' }, black.element, mid.element, white.element),
    el('div', { class: 'button-row' },
      button('Auto', () => ctx.setParams(levels.auto(ctx.inputSummary())), {
        title: 'Clip just below the background and bring the median up to 0.25',
      }),
      button('Reset', () => ctx.setParams(levels.defaults()))));

  return {
    element,
    refresh() {
      const params = ctx.params();
      view.curve = ctx.curve();
      view.markers = [
        { id: 'black', value: params.black, fill: '#0c0c0c' },
        { id: 'mid', value: params.black + params.mid * (params.white - params.black), fill: '#808080' },
        { id: 'white', value: params.white, fill: '#f2f2f2' },
      ];
      black.set(params.black);
      mid.set(params.mid);
      white.set(params.white);
      view.draw();
    },
  };
}
