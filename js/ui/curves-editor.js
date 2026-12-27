// Controls for a Curves layer: control points edited directly on the plot.
//
// Click the plot to add a point on the curve and drag it; double-click a point (or press
// Delete) to remove it. A point's input can be anywhere the plot goes, which is beyond 0–1
// when a layer above clips softly; its output stays within 0–1.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField } from './fields.js';
import { curves, MIN_POINT_GAP } from '../stretch/types/curves.js';
import { LIMIT } from '../stretch/domain.js';

const HIT_RADIUS = 9; // CSS pixels
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function curvesEditor(ctx) {
  let selected = -1;
  let dragging = -1;

  const points = () => ctx.params().points;
  const setPoints = (next) => ctx.setParams({ points: next });
  const copy = () => points().map((point) => [...point]);

  // The inset keeps points at outputs 0 and 1 whole.
  const view = new HistogramView({ height: 200, inset: 6 });
  view.source = ctx.source;
  view.canvas.tabIndex = 0;
  view.canvas.setAttribute('aria-label', 'Curve editor');

  /** Limits on a point's input so that it stays between its neighbours. */
  const inputLimits = (index, all) => {
    const gap = Math.max(MIN_POINT_GAP, (view.range[1] - view.range[0]) / Math.max(1, view.width));
    const [least, most] = view.bounds();
    return [
      index > 0 ? all[index - 1][0] + gap : least,
      index < all.length - 1 ? all[index + 1][0] - gap : most,
    ];
  };

  const movePoint = (index, x, y) => {
    const next = copy();
    const [lo, hi] = inputLimits(index, next);
    if (lo <= hi) next[index][0] = clamp(x, lo, hi);
    next[index][1] = clamp(y, 0, 1);
    setPoints(next);
  };

  const removePoint = (index) => {
    if (index < 0 || points().length <= 2) return;
    selected = -1;
    setPoints(copy().filter((_, i) => i !== index));
  };

  const hit = ({ x, y }) => {
    let best = -1;
    let bestDistance = HIT_RADIUS;
    points().forEach(([px, py], i) => {
      const distance = Math.hypot(view.xOf(px) - x, view.yOf(py) - y);
      if (distance <= bestDistance) {
        best = i;
        bestDistance = distance;
      }
    });
    return best;
  };

  view.overlay = (g) => {
    points().forEach(([px, py], i) => {
      g.beginPath();
      g.arc(view.xOf(px), view.yOf(py), 4, 0, 2 * Math.PI);
      g.fillStyle = i === selected ? '#f4f4f4' : '#1c1c1c';
      g.fill();
      g.lineWidth = 1.5;
      g.strokeStyle = '#f4f4f4';
      g.stroke();
    });
  };

  view.onPointerDown = (event, point) => {
    let index = hit(point);
    if (index < 0) {
      // Add a point where the curve passes under the pointer, ready to be dragged.
      const x = clamp(point.value, ...view.bounds());
      const next = copy();
      const gap = (view.range[1] - view.range[0]) / Math.max(1, view.width);
      if (next.some(([px]) => Math.abs(px - x) < Math.max(MIN_POINT_GAP, gap))) return true;
      next.push([x, clamp(ctx.curve()(x), 0, 1)]);
      next.sort((a, b) => a[0] - b[0]);
      index = next.findIndex(([px]) => px === x);
      setPoints(next);
    }
    selected = dragging = index;
    view.canvas.focus({ preventScroll: true });
    refresh();
    return true;
  };
  view.onPointerMove = (event, point) => {
    if (dragging >= 0) movePoint(dragging, point.value, point.level);
  };
  view.onPointerUp = () => {
    dragging = -1;
  };
  view.onDoubleClick = (event, point) => {
    removePoint(hit(point));
    return true; // a double-click never changes the zoom here
  };
  view.canvas.addEventListener('keydown', (event) => {
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      removePoint(selected);
    }
  });

  const input = numberField({
    label: 'Input', min: -LIMIT, max: LIMIT, onChange: (value) => selected >= 0 && movePoint(selected, value, points()[selected][1]),
  });
  const output = numberField({
    label: 'Output', onChange: (value) => selected >= 0 && movePoint(selected, points()[selected][0], value),
  });
  const removeButton = button('Delete point', () => removePoint(selected));

  const element = el('div', { class: 'editor' },
    view.element,
    el('div', { class: 'field-row' }, input.element, output.element),
    el('div', { class: 'button-row' },
      removeButton,
      button('Reset', () => {
        selected = -1;
        ctx.setParams(curves.defaults());
      })));

  function refresh() {
    const all = points();
    if (selected >= all.length) selected = -1;
    view.curve = ctx.curve();
    const point = all[selected];
    input.set(point ? point[0] : NaN);
    output.set(point ? point[1] : NaN);
    input.input.disabled = output.input.disabled = !point;
    removeButton.disabled = !point || all.length <= 2;
    view.draw();
  }

  return { element, refresh };
}
