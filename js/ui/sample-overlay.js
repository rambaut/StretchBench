// The samples of a sample-stretch layer, drawn over the image where they can be placed,
// moved and removed.
//
// The overlay shows the samples of one `target` at a time, supplied by the layer's card
// (see samples-editor.js):
//   samples()      → [{ id, x, y, size, tag, name, tint, selected }], x and y being the
//                    image pixel at the sample's centre and size its side in image pixels
//   placing()      → whether a click on the image places a sample
//   place(x, y), move(id, x, y), select(id | null), remove(id), stopPlacing()

import { el } from './fields.js';

const MIN_SIDE = 12; // CSS pixels: a sample is never drawn smaller than this

export class SampleOverlay {
  /**
   * @param {HTMLElement} viewport  the element that holds the viewer's canvas
   * @param {import('../viewer.js').Viewer} viewer
   */
  constructor(viewport, viewer) {
    this.viewport = viewport;
    this.viewer = viewer;
    this.target = null;
    this.markers = new Map(); // sample id → { element, tag, sample }
    this.element = el('div', { class: 'sample-overlay' });
    viewer.canvas.after(this.element);
  }

  /** Show the samples of `target`, or none. */
  setTarget(target) {
    this.target = target;
    this.refresh();
  }

  /** A click on the image at `point` (image pixels). Returns true if it was put to use. */
  click(point) {
    const { target, viewer } = this;
    if (!target || !viewer.image) return false;
    if (!target.placing()) {
      target.select(null);
      return false;
    }
    const x = Math.floor(point.x);
    const y = Math.floor(point.y);
    if (x < 0 || y < 0 || x >= viewer.image.width || y >= viewer.image.height) return false;
    target.place(x, y);
    return true;
  }

  /** Stop placing samples, if that is going on. Returns whether it was. */
  stopPlacing() {
    if (!this.target?.placing()) return false;
    this.target.stopPlacing();
    return true;
  }

  /** Bring the markers in line with the target's samples. */
  refresh() {
    const samples = this.viewer.image && this.target ? this.target.samples() : [];
    const live = new Set(samples.map((sample) => sample.id));
    for (const [id, marker] of this.markers) {
      if (!live.has(id)) {
        marker.element.remove();
        this.markers.delete(id);
      }
    }
    for (const sample of samples) {
      let marker = this.markers.get(sample.id);
      if (!marker) {
        marker = this.createMarker(sample.id);
        this.markers.set(sample.id, marker);
        this.element.append(marker.element);
      }
      marker.sample = sample;
      marker.tag.textContent = sample.tag;
      marker.element.style.setProperty('--tint', sample.tint);
      marker.element.classList.toggle('selected', !!sample.selected);
      marker.element.setAttribute('aria-label', `${sample.name} at ${sample.x}, ${sample.y}`);
      marker.element.title = `${sample.name}: drag to move, double-click to remove`;
    }
    this.viewport.classList.toggle('placing', !!this.target?.placing());
    this.position();
  }

  /** Put the markers where their samples are in the current view. */
  position() {
    if (!this.viewer.image || this.markers.size === 0) return;
    const frame = this.element.getBoundingClientRect();
    for (const { element, sample } of this.markers.values()) {
      const half = (sample.size - 1) / 2;
      const corner = this.viewer.imageToClient(sample.x - half, sample.y - half);
      const side = sample.size * corner.scale;
      // A sample smaller than a marker can be is drawn at that size about its centre.
      const shown = Math.max(side, MIN_SIDE);
      element.style.left = `${corner.x - frame.left - (shown - side) / 2}px`;
      element.style.top = `${corner.y - frame.top - (shown - side) / 2}px`;
      element.style.width = element.style.height = `${shown}px`;
    }
  }

  createMarker(id) {
    const tag = el('span', { class: 'sample-tag' });
    const element = el('div', { class: 'sample-marker', role: 'button', tabIndex: 0 }, tag);
    const marker = { element, tag, sample: null };
    const { viewer } = this;
    // Where the sample is now. The markers are brought up to date once a frame, and two
    // key presses can come within one.
    const current = () => this.target.samples().find((sample) => sample.id === id) ?? marker.sample;
    const moveTo = (x, y) => {
      const { width, height } = viewer.image;
      const nx = Math.min(width - 1, Math.max(0, Math.round(x)));
      const ny = Math.min(height - 1, Math.max(0, Math.round(y)));
      const now = current();
      if (nx !== now.x || ny !== now.y) this.target.move(id, nx, ny);
    };

    let grab = null; // from the sample's centre to where it was picked up, in image pixels
    element.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      element.focus({ preventScroll: true });
      element.setPointerCapture(event.pointerId);
      const point = viewer.clientToImage(event.clientX, event.clientY);
      const now = current();
      grab = { x: point.x - now.x, y: point.y - now.y };
      this.target.select(id);
    });
    element.addEventListener('pointermove', (event) => {
      if (!grab) return;
      const point = viewer.clientToImage(event.clientX, event.clientY);
      moveTo(point.x - grab.x, point.y - grab.y);
    });
    const release = () => {
      grab = null;
    };
    element.addEventListener('pointerup', release);
    element.addEventListener('pointercancel', release);
    element.addEventListener('dblclick', (event) => {
      event.preventDefault();
      this.target.remove(id);
    });
    element.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? 10 : 1;
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        this.target.remove(id);
      } else if (moves[event.key]) {
        event.preventDefault();
        const now = current();
        moveTo(now.x + moves[event.key][0], now.y + moves[event.key][1]);
      }
    });
    element.addEventListener('focus', () => {
      if (!marker.sample.selected) this.target.select(id);
    });
    // Scrolling over a sample zooms the image beneath it all the same.
    element.addEventListener('wheel', (event) => {
      event.preventDefault();
      viewer.canvas.dispatchEvent(new WheelEvent('wheel', event));
    }, { passive: false });
    return marker;
  }
}
