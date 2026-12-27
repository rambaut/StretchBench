// A histogram plot with an optional transfer curve drawn over it and draggable markers
// beneath it. The x-range can be zoomed and panned, which is essential for linear data:
// there the whole histogram lies below 0.001.
//
// The plot covers 0–1, and more where the data goes further: below 0 or above 1, as a layer
// that clips softly leaves it (see stretch/apply.js). Those parts are drawn on a different
// ground, to show that what lies there would be clipped from the picture.
//
// Set these before calling draw():
//   source   { histograms(lo, hi, bins) → [{ counts, color, alpha? }], fit() → [lo, hi],
//              extent?() → [lo, hi], how far the data reaches (0–1 if it is not given) }
//   curve    (x) => y, or [{ fn, color }] for several curves; y runs 0–1 up the plot, and
//            a curve that goes above or below that leaves the plot
//   markers  [{ id, value, fill, stroke? }] shown as triangles in a strip under the plot
// and optionally: onMarkerDrag(id, value), overlay(ctx, view), onPointerDown/Move/Up and
// onDoubleClick for custom interaction (see curves-editor.js).

import { el } from './fields.js';
import { formatSample } from '../format.js';

const MARKER_STRIP = 12; // CSS pixels below the plot for the marker handles
// CSS pixels kept either side of the range, so that a marker or point at either end of it
// is not cut in half. Data that continues beyond the range is drawn there.
const GUTTER = 6;
const MIN_SPAN = 1e-9;
const LOG_GAIN = 1000;
const BACKGROUND = '#141414';
const OUTSIDE = '#211a15'; // the ground beyond 0 and 1
const EDGE = 'rgba(255, 200, 150, 0.28)'; // the lines at 0 and 1, where there is something beyond
const GRID = 'rgba(255, 255, 255, 0.06)';
const CURVE = '#ececec';
const CURVE_HALO = 'rgba(0, 0, 0, 0.55)';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class HistogramView {
  /**
   * `height` is that of the plot in CSS pixels; `inset` leaves room above output level 1
   * and below level 0 within it, for a view whose overlay draws points at those levels.
   * Markers stay within 0–1 unless `freeMarkers`, which lets them go as far as the data.
   */
  constructor({ height = 110, markerStrip = false, mode = 'fit', inset = 0, freeMarkers = false } = {}) {
    this.plotHeight = height;
    this.inset = inset;
    this.markerStrip = markerStrip;
    this.freeMarkers = freeMarkers;
    this.source = null;
    this.curve = null;
    this.markers = [];
    this.onMarkerDrag = null;
    this.overlay = null;
    this.onPointerDown = null;
    this.onPointerMove = null;
    this.onPointerUp = null;
    this.onDoubleClick = null;

    // 'fit' follows the data, 'full' is 0–1, 'all' is everything there is (see bounds), and
    // 'custom' is the user's range.
    this.mode = mode;
    this.range = [0, 1];
    this.log = false;
    this.width = 0; // CSS pixels spanned by the range

    this.canvas = el('canvas', { class: 'histogram-canvas' });
    this.canvas.style.height = `${height + (markerStrip ? MARKER_STRIP : 0)}px`;
    this.rangeLabel = el('span', { class: 'histogram-range' });
    const tool = (label, title, onclick) => el('button', {
      type: 'button', class: 'tool-button', textContent: label, title, onclick,
    });
    this.fitButton = tool('Fit', 'Fit the range to the data (double-click the plot)', () => this.setMode('fit'));
    this.fullButton = tool('0–1', 'Show the full range', () => this.setMode('full'));
    this.allButton = tool('All', 'Show everything, with what lies below 0 and above 1', () => this.setMode('all'));
    this.allButton.hidden = true;
    this.logButton = tool('Log', 'Logarithmic count scale', () => {
      this.log = !this.log;
      this.draw();
    });
    this.element = el('div', { class: 'histogram-view' },
      this.canvas,
      el('div', { class: 'histogram-tools' },
        this.rangeLabel,
        tool('−', 'Zoom out', () => this.zoomAbout((this.range[0] + this.range[1]) / 2, 2)),
        tool('+', 'Zoom in (or pinch, or Alt-scroll, over the plot)',
          () => this.zoomAbout((this.range[0] + this.range[1]) / 2, 0.5)),
        this.fitButton, this.fullButton, this.allButton, this.logButton));

    new ResizeObserver(() => this.draw()).observe(this.canvas);
    this.bindEvents();
  }

  // --- Geometry -----------------------------------------------------------

  /** As far as the range can go: 0–1, and as far beyond as the data reaches. */
  bounds() {
    const extent = this.source?.extent?.();
    return extent ? [Math.min(0, extent[0]), Math.max(1, extent[1])] : [0, 1];
  }

  /** The range nearest to [lo, hi] that lies within the bounds. */
  within(lo, hi) {
    const [least, most] = this.bounds();
    const span = Math.min(hi - lo, most - least);
    const start = Math.min(most - span, Math.max(least, lo));
    return [start, start + span];
  }

  /** CSS pixel x of a value. */
  xOf(value) {
    const [lo, hi] = this.range;
    return GUTTER + ((value - lo) / (hi - lo)) * this.width;
  }

  /** CSS pixel y of an output level (0 at the bottom of the plot, 1 at the top). */
  yOf(level) {
    return this.inset + (this.plotHeight - 2 * this.inset) * (1 - level);
  }

  valueAt(x) {
    const [lo, hi] = this.range;
    return lo + ((x - GUTTER) / this.width) * (hi - lo);
  }

  levelAt(y) {
    return 1 - (y - this.inset) / (this.plotHeight - 2 * this.inset);
  }

  /** Where a marker's handle is drawn: at the nearer end of the range if it lies outside. */
  handleX(marker) {
    return this.xOf(clamp(marker.value, this.range[0], this.range[1]));
  }

  setMode(mode) {
    this.mode = mode;
    this.draw();
  }

  /** Scale the visible span by `factor`, keeping `value` where it is. */
  zoomAbout(value, factor) {
    const [lo, hi] = this.range;
    const [least, most] = this.bounds();
    const span = Math.min(most - least, Math.max(MIN_SPAN, (hi - lo) * factor));
    const start = value - ((value - lo) / (hi - lo)) * span;
    this.setRange(start, start + span);
  }

  /** Move the range along by `delta`, if there is anywhere for it to go. */
  panBy(delta) {
    const [least, most] = this.bounds();
    if (this.range[1] - this.range[0] < most - least) this.setRange(this.range[0] + delta, this.range[1] + delta);
  }

  setRange(lo, hi) {
    this.range = this.within(lo, hi);
    this.mode = 'custom';
    this.draw();
  }

  // --- Drawing ------------------------------------------------------------

  draw() {
    const { canvas, source } = this;
    const outer = canvas.clientWidth;
    if (outer <= 2 * GUTTER || !source) return;
    const height = this.plotHeight + (this.markerStrip ? MARKER_STRIP : 0);
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.round(outer * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(outer * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const [least, most] = this.bounds();
    const beyond = least < 0 || most > 1; // whether there is anything outside 0–1
    if (this.mode === 'fit') this.range = this.within(...source.fit());
    else if (this.mode === 'full') this.range = [0, 1];
    else if (this.mode === 'all') this.range = [least, most];
    else this.range = this.within(...this.range); // the data may no longer reach so far
    this.width = outer - 2 * GUTTER;
    const [lo, hi] = this.range;

    // The plot's box covers the part of the bounds that is in view: all of the canvas when
    // zoomed in, but stopping at either end of them where the range reaches it.
    const left = Math.max(0, this.xOf(least));
    const right = Math.min(outer, this.xOf(most));
    const top = this.yOf(1);
    const bottom = this.yOf(0);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, outer, height);
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(left, top, right - left, bottom - top);
    // What lies below 0 and above 1 is on a ground of its own.
    const zero = clamp(this.xOf(0), left, right);
    const one = clamp(this.xOf(1), left, right);
    ctx.fillStyle = OUTSIDE;
    if (zero > left) ctx.fillRect(left, top, zero - left, bottom - top);
    if (one < right) ctx.fillRect(one, top, right - one, bottom - top);

    ctx.save();
    ctx.beginPath();
    ctx.rect(left, 0, right - left, this.plotHeight);
    ctx.clip();
    ctx.strokeStyle = GRID;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const q of [0.25, 0.5, 0.75]) {
      const x = Math.round(GUTTER + this.width * q) + 0.5;
      const y = Math.round(top + (bottom - top) * q) + 0.5;
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
    }
    ctx.stroke();

    if (beyond) {
      ctx.strokeStyle = EDGE;
      ctx.beginPath();
      for (const edge of [zero, one]) {
        if (edge <= left || edge >= right) continue;
        const x = Math.round(edge) + 0.5;
        ctx.moveTo(x, top);
        ctx.lineTo(x, bottom);
      }
      ctx.stroke();
    }

    const bins = Math.max(16, Math.round(right - left));
    this.drawHistograms(ctx, source.histograms(this.valueAt(left), this.valueAt(right), bins), left, right);
    this.drawCurves(ctx, left, right);
    for (const marker of this.markers) {
      if (marker.value < lo || marker.value > hi) continue;
      const x = Math.round(this.xOf(marker.value)) + 0.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
      ctx.stroke();
    }
    ctx.restore();
    this.overlay?.(ctx, this);
    this.drawMarkers(ctx);

    this.rangeLabel.textContent = `${formatSample(lo)} – ${formatSample(hi)}`;
    this.fitButton.setAttribute('aria-pressed', this.mode === 'fit');
    this.fullButton.setAttribute('aria-pressed', this.mode === 'full');
    this.allButton.hidden = !beyond;
    this.allButton.setAttribute('aria-pressed', this.mode === 'all');
    this.logButton.setAttribute('aria-pressed', this.log);
  }

  drawHistograms(ctx, series, left, right) {
    // Scale to the tallest interior bin, so a spike of clipped pixels at either end does
    // not flatten everything else.
    let peak = 0;
    for (const { counts } of series) {
      for (let i = 1; i < counts.length - 1; i++) if (counts[i] > peak) peak = counts[i];
    }
    if (!peak) for (const { counts } of series) peak = Math.max(peak, counts[0], counts.at(-1));
    if (!peak) return;
    const logScale = 1 / Math.log1p(LOG_GAIN);
    const base = this.yOf(0);
    const rise = base - this.yOf(1) - 2;

    ctx.globalCompositeOperation = 'lighter';
    for (const { counts, color, alpha = 1 } of series) {
      const step = (right - left) / counts.length;
      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.moveTo(left, base);
      for (let i = 0; i < counts.length; i++) {
        let level = Math.min(1, counts[i] / peak);
        if (this.log) level = Math.log1p(LOG_GAIN * level) * logScale;
        const y = base - level * rise;
        ctx.lineTo(left + i * step, y);
        ctx.lineTo(left + (i + 1) * step, y);
      }
      ctx.lineTo(right, base);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
  }

  drawCurves(ctx, left, right) {
    if (!this.curve) return;
    const curves = typeof this.curve === 'function' ? [{ fn: this.curve, color: CURVE }] : this.curve;
    ctx.lineJoin = 'round';
    for (const { fn, color } of curves) {
      ctx.beginPath();
      for (let x = left; ; x += 0.5) {
        const at = Math.min(x, right);
        // A curve that leaves 0–1 leaves the plot, but need not be followed far to do so.
        const y = this.yOf(clamp(fn(this.valueAt(at)), -1, 2));
        if (x === left) ctx.moveTo(at, y);
        else ctx.lineTo(at, y);
        if (x >= right) break;
      }
      ctx.strokeStyle = CURVE_HALO;
      ctx.lineWidth = 3.5;
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  drawMarkers(ctx) {
    if (!this.markerStrip) return;
    const [lo, hi] = this.range;
    const top = this.plotHeight + 1.5;
    const bottom = this.plotHeight + MARKER_STRIP - 1;
    ctx.lineWidth = 1;
    for (const marker of this.markers) {
      const inRange = marker.value >= lo && marker.value <= hi;
      const x = this.handleX(marker);
      ctx.beginPath();
      if (inRange) {
        ctx.moveTo(x, top);
        ctx.lineTo(x + 5.5, bottom);
        ctx.lineTo(x - 5.5, bottom);
      } else {
        // Out of view: an arrow in the gutter on the side it lies. Dragging it brings the
        // marker into view.
        const outward = marker.value < lo ? -1 : 1;
        const middle = (top + bottom) / 2;
        ctx.moveTo(x + (GUTTER - 0.5) * outward, middle);
        ctx.lineTo(x, top + 1);
        ctx.lineTo(x, bottom - 1);
      }
      ctx.closePath();
      ctx.globalAlpha = inRange ? 1 : 0.6;
      ctx.fillStyle = marker.fill;
      ctx.fill();
      ctx.strokeStyle = marker.stroke ?? '#9a9a9a';
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  // --- Interaction --------------------------------------------------------

  /** Pointer position: CSS pixels, plus the value and output level under it. */
  pointerPoint(event) {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    return { x, y, value: this.valueAt(x), level: this.levelAt(y) };
  }

  /** The marker whose handle is under the pointer, if any. */
  markerAt({ x, y }) {
    if (!this.markerStrip || y < this.plotHeight - 3) return null;
    const [lo, hi] = this.range;
    let best = null;
    let bestDistance = 8;
    let bestExcess = Infinity;
    for (const marker of this.markers) {
      const distance = Math.abs(this.handleX(marker) - x);
      // Markers out of view wait together at an end of the range: take the one that is
      // closest to coming into view. Otherwise a tie goes to the marker drawn on top.
      const excess = Math.max(lo - marker.value, marker.value - hi, 0);
      if (distance < bestDistance || (distance === bestDistance && excess <= bestExcess)) {
        best = marker;
        bestDistance = distance;
        bestExcess = excess;
      }
    }
    return best;
  }

  bindEvents() {
    const canvas = this.canvas;
    let drag = null;

    canvas.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.source || !this.width) return;
      const point = this.pointerPoint(event);
      const marker = this.markerAt(point);
      if (marker) {
        // A marker that is out of view sets off from the end of the range it waits at.
        const value = clamp(marker.value, this.range[0], this.range[1]);
        drag = { kind: 'marker', id: marker.id, value, x: point.x };
      } else if (point.y <= this.plotHeight && this.onPointerDown?.(event, point)) {
        drag = { kind: 'custom' };
      } else {
        drag = { kind: 'pan', x: point.x };
      }
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
    });

    canvas.addEventListener('pointermove', (event) => {
      const point = this.pointerPoint(event);
      if (!drag) {
        canvas.style.cursor = this.markerAt(point) ? 'ew-resize' : '';
        return;
      }
      const [lo, hi] = this.range;
      const perPixel = (hi - lo) / this.width;
      if (drag.kind === 'marker') {
        if (point.x === drag.x) return;
        // Shift slows the marker to a tenth of the pointer's movement.
        drag.value += (point.x - drag.x) * perPixel * (event.shiftKey ? 0.1 : 1);
        drag.x = point.x;
        this.onMarkerDrag?.(drag.id, clamp(drag.value, ...(this.freeMarkers ? this.bounds() : [0, 1])));
      } else if (drag.kind === 'custom') {
        this.onPointerMove?.(event, point);
      } else {
        const dx = point.x - drag.x;
        drag.x = point.x;
        if (dx) this.panBy(-dx * perPixel);
      }
    });

    const end = (event) => {
      if (drag?.kind === 'custom') this.onPointerUp?.(event);
      drag = null;
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);

    // Plain scrolling is left to the panel. Pinch (which arrives as ctrl+wheel) or
    // Alt/Cmd+wheel zooms; a sideways scroll pans.
    canvas.addEventListener('wheel', (event) => {
      if (!this.source || !this.width) return;
      if (event.ctrlKey || event.metaKey || event.altKey) {
        event.preventDefault();
        const delta = event.deltaY * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1);
        const about = clamp(this.pointerPoint(event).value, this.range[0], this.range[1]);
        this.zoomAbout(about, Math.exp(delta * (event.ctrlKey ? 0.01 : 0.003)));
      } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        const [lo, hi] = this.range;
        this.panBy((event.deltaX * (hi - lo)) / this.width);
      }
    }, { passive: false });

    canvas.addEventListener('dblclick', (event) => {
      if (this.onDoubleClick?.(event, this.pointerPoint(event))) return;
      this.setMode(this.mode === 'fit' ? 'full' : 'fit');
    });
  }
}
