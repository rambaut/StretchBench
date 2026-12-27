// Controls for a Levels layer: black, midtone and white arrows under the input histogram.
// Black and white can be put outside 0–1, as far as the data entering the layer goes: that
// is how to bring back what a layer above, clipping softly, has left there.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField } from './fields.js';
import { levels } from '../stretch/types/levels.js';
import { LIMIT } from '../stretch/domain.js';

const MIN_RANGE = 1e-9; // smallest allowed white − black
const MID_LIMIT = 1e-6;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * `ctx` (see layer-panel.js) gives access to the layer: params(), setParams(patch),
 * curve(), inputSummary() and the histogram `source`.
 *
 * Auto fits the stretch to the data entering the layer. For a colour image there are two
 * ways of doing that to the channels: linked, where one fit to them all is given to every
 * channel, and unlinked, where each channel is given a fit of its own.
 */
export function levelsEditor(ctx) {
  const set = {
    black: (value) => ctx.setParams({ black: Math.min(value, ctx.params().white - MIN_RANGE) }),
    white: (value) => ctx.setParams({ white: Math.max(value, ctx.params().black + MIN_RANGE) }),
    mid: (value) => ctx.setParams({ mid: clamp(value, MID_LIMIT, 1 - MID_LIMIT) }),
  };

  const view = new HistogramView({ height: 110, markerStrip: true, freeMarkers: true });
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

  const black = numberField({
    label: 'Black', title: 'Input value mapped to 0', min: -LIMIT, max: LIMIT, onChange: set.black,
  });
  const mid = numberField({
    label: 'Midtones',
    title: 'Fraction of the black–white range mapped to 0.5 (0.5 leaves midtones unchanged)',
    onChange: set.mid,
  });
  const white = numberField({
    label: 'White', title: 'Input value mapped to 1', min: -LIMIT, max: LIMIT, onChange: set.white,
  });

  // What Auto does, for the tooltips.
  const AUTO = 'Clip just below the background and bring the median up to 0.25';
  const auto = button('Auto', () => ctx.setParams(levels.auto(ctx.inputSummary())), { title: AUTO });
  const autoLinked = button('Auto linked', () => ctx.setLinkedParams(levels.auto(ctx.combinedSummary())), {
    title: `${AUTO}, with the same settings for every channel: the colours keep their balance`,
  });
  const autoUnlinked = button('Auto unlinked',
    () => ctx.setEachParams(ctx.channelSummaries().map((summary) => levels.auto(summary))), {
      title: `${AUTO}, for each channel on its own: the background comes out a neutral grey, `
        + 'and the balance of the colours changes. R, G and B then have their own settings.',
    });

  const element = el('div', { class: 'editor' },
    view.element,
    el('div', { class: 'field-row' }, black.element, mid.element, white.element),
    el('div', { class: 'button-row' },
      auto, autoLinked, autoUnlinked,
      button('Reset', () => ctx.setParams(levels.defaults()))));

  return {
    element,
    refresh() {
      const params = ctx.params();
      // The choice is between ways of treating the channels, so there is none for an image
      // with one channel, nor while the layer works on luminance.
      const choice = ctx.channels() > 1 && ctx.layer.mode === 'rgb';
      auto.hidden = choice;
      autoLinked.hidden = !choice;
      autoUnlinked.hidden = !choice;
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
