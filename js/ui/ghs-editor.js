// Controls for a generalised hyperbolic stretch layer.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField, sliderField } from './fields.js';
import { ghs, GHS_RANGES } from '../stretch/types/ghs.js';

export function ghsEditor(ctx) {
  // The protection points always bracket the symmetry point.
  const set = {
    sp: (value) => {
      const { lp, hp } = ctx.params();
      ctx.setParams({ sp: value, lp: Math.min(lp, value), hp: Math.max(hp, value) });
    },
    lp: (value) => ctx.setParams({ lp: Math.min(value, ctx.params().sp) }),
    hp: (value) => ctx.setParams({ hp: Math.max(value, ctx.params().sp) }),
  };

  const view = new HistogramView({ height: 110, markerStrip: true });
  view.source = ctx.source;
  view.onMarkerDrag = (id, value) => set[id](value);

  const stretch = sliderField({
    label: 'Stretch',
    title: 'Stretch factor, ln(D + 1)',
    min: GHS_RANGES.stretch[0],
    max: GHS_RANGES.stretch[1],
    step: 0.01,
    onChange: (value) => ctx.setParams({ stretch: value }),
  });
  const intensity = sliderField({
    label: 'Local intensity',
    title: 'b: how tightly the added contrast is focused around the symmetry point',
    min: GHS_RANGES.intensity[0],
    max: GHS_RANGES.intensity[1],
    step: 0.01,
    onChange: (value) => ctx.setParams({ intensity: value }),
  });
  const lp = numberField({
    label: 'Protect shadows', title: 'LP: below this the curve is a straight line', onChange: set.lp,
  });
  const sp = numberField({
    label: 'Symmetry point', title: 'SP: where the most contrast is added', onChange: set.sp,
  });
  const hp = numberField({
    label: 'Protect highlights', title: 'HP: above this the curve is a straight line', onChange: set.hp,
  });

  const element = el('div', { class: 'editor' },
    view.element,
    stretch.element,
    intensity.element,
    el('div', { class: 'field-row' }, lp.element, sp.element, hp.element),
    el('div', { class: 'button-row' },
      button('Reset', () => ctx.setParams(ghs.defaults(ctx.inputSummary())), {
        title: 'No stretch, with the symmetry point at the median of the input',
      })));

  return {
    element,
    refresh() {
      const params = ctx.params();
      view.curve = ctx.curve();
      view.markers = [
        { id: 'lp', value: params.lp, fill: '#1c1c1c', stroke: '#d0d0d0' },
        { id: 'hp', value: params.hp, fill: '#1c1c1c', stroke: '#d0d0d0' },
        { id: 'sp', value: params.sp, fill: '#f2f2f2' },
      ];
      stretch.set(params.stretch);
      intensity.set(params.intensity);
      lp.set(params.lp);
      sp.set(params.sp);
      hp.set(params.hp);
      view.draw();
    },
  };
}
