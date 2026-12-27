// The Layers section of the control panel: one card per layer, in the order the layers are
// applied. After it, in the Results section, which can be closed, is a card showing the
// result of the whole stack. The buttons that act on the whole stack (undo, redo, its menu
// and Add layer) go in the panel's title bar, which stays in view while the cards scroll.

import { HistogramView } from './histogram-view.js';
import { button, el } from './fields.js';
import { openMenu } from './menu.js';
import { levelsEditor } from './levels-editor.js';
import { curvesEditor } from './curves-editor.js';
import { ghsEditor } from './ghs-editor.js';
import { samplesEditor } from './samples-editor.js';
import { maskEditor } from './mask-editor.js';
import { unmaskEditor } from './unmask-editor.js';
import { layerTypes } from '../stretch/types/index.js';
import { applyToPixel, compileStack, isLuminance, isSoft } from '../stretch/apply.js';
import { MAX_MASK_TEXTURES } from '../stretch/pipeline.js';
import { formatPercent } from '../format.js';

const EDITORS = {
  levels: levelsEditor, curves: curvesEditor, ghs: ghsEditor, samples: samplesEditor, mask: maskEditor,
  unmask: unmaskEditor,
};

// Histogram fills are added together, so where the three channels overlap they sum to grey.
const CHANNEL_FILLS = ['rgb(150, 30, 30)', 'rgb(30, 150, 30)', 'rgb(30, 30, 150)'];
const MONO_FILL = 'rgb(170, 170, 170)';
const LUMINANCE_FILL = 'rgb(150, 150, 150)';
const CHANNEL_CURVES = ['#e08080', '#80d080', '#8098e8'];
const CHANNEL_LABELS = ['R', 'G', 'B'];
const DIMMED = 0.3;
// How far a fitted histogram reaches either side of the median, in standard deviations
// (estimated from the MAD).
const FIT_BELOW = 8;
const FIT_ABOVE = 12;
const DRAG_START = 4; // CSS pixels the pointer must travel before a card is picked up
// An arrow curving back to the left; Redo is its mirror image.
const UNDO_PATH = 'M6 3.5 2.5 7 6 10.5M2.5 7H9a3.5 3.5 0 0 1 0 7H6.5';

/** A 16 px line icon drawn from one path. */
function lineIcon(path, mirrored = false) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  if (mirrored) svg.style.transform = 'scaleX(-1)';
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('d', path);
  svg.append(line);
  return svg;
}

/**
 * A range that frames data whose bulk lies between `low` and `high`, within `extent`:
 * 0–1, or further where the data goes further (see Pipeline.extent).
 */
function fitRange(low, high, extent = [0, 1]) {
  const span = high - low;
  const pad = Math.max(span * 0.25, 1e-9);
  const from = Math.max(extent[0], low - pad);
  const to = Math.min(extent[1], high + pad);
  // Data that is spread out is seen against the whole of 0–1.
  return span >= 0.25 ? [Math.min(0, from), Math.max(1, to)] : [from, to];
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * The part of a summary worth framing. Stars, bright cores and blank borders put the
 * extremes of linear data far from the background peak that the controls work on, so stay
 * near the peak.
 */
function bulk(summary) {
  const sigma = 1.4826 * summary.mad;
  if (!(sigma > 0)) return [summary.low, summary.high];
  return [
    Math.max(summary.low, summary.median - FIT_BELOW * sigma),
    Math.min(summary.high, summary.median + FIT_ABOVE * sigma),
  ];
}

export class LayerPanel {
  /**
   * @param {HTMLElement} root
   * @param {{ stack, pipeline, history, overlay, sync: () => void, showMask: (layer) => void, actions: { saveStack, loadStack }, tools: HTMLElement, results: HTMLDetailsElement }} context
   *   `sync` brings the pipeline up to date with the stack immediately, for code that needs
   *   to read from it. `overlay` shows the samples of a sample-stretch layer on the image.
   *   `showMask` puts the mask of a mask layer on the screen in place of the picture, or
   *   (given null) the picture back. `tools` is where the stack's buttons are put: an
   *   element of the panel's title bar. `results` is the section, which the user can
   *   close, that the card showing the result of the stack is put in.
   */
  constructor(root, { stack, pipeline, history, overlay, sync, showMask = () => {}, actions, tools, results }) {
    this.stack = stack;
    this.pipeline = pipeline;
    this.history = history;
    this.overlay = overlay;
    this.sync = sync;
    this.onShowMask = showMask;
    this.shownMask = null; // id of the mask layer whose mask is on the screen
    this.activeSamples = null; // id of the layer whose samples are on the image
    this.cards = new Map(); // layer id → card
    this.ready = false;
    this.truncated = false;
    this.unblurred = false;

    const icon = (label, title, onclick, props = {}) => el('button', {
      type: 'button', class: 'icon-button', textContent: label, title, 'aria-label': title,
      disabled: true, onclick, ...props,
    });
    this.undoButton = icon('', 'Undo', () => history.undo());
    this.undoButton.append(lineIcon(UNDO_PATH));
    this.redoButton = icon('', 'Redo', () => history.redo());
    this.redoButton.append(lineIcon(UNDO_PATH, true));
    this.moreButton = icon('⋯', 'Stack actions', () => openMenu(this.moreButton, [
      { label: 'Generate stack…', action: actions.generateStack, disabled: !this.ready },
      { separator: true },
      { label: 'Save stack…', action: actions.saveStack, disabled: stack.layers.length === 0 },
      { label: 'Load stack…', action: actions.loadStack },
      { separator: true },
      { label: 'Remove all layers', action: () => stack.clear(), disabled: stack.layers.length === 0 },
    ]), { 'aria-haspopup': 'menu' });
    this.addButton = button('Add layer', () => this.openAddMenu(), {
      disabled: true, 'aria-haspopup': 'menu',
    });
    this.list = el('div', { class: 'layers' });
    this.empty = el('p', {
      class: 'placeholder', hidden: true, textContent: 'No layers: the image is shown as it is.',
    });
    // What of the stack the screen cannot show. It is said under the layers it concerns,
    // where it is seen whether or not the results are open.
    this.warning = el('p', { class: 'stack-note warning-note', hidden: true });
    this.result = this.createResult();
    this.results = results;
    // Opening and closing every card at once, beside the section's heading.
    const fold = (label, title, collapsed) => el('button', {
      type: 'button', class: 'tool-button', textContent: label, title, disabled: true,
      onclick: () => stack.setAllCollapsed(collapsed),
    });
    this.expandButton = fold('Expand all', 'Open every layer’s card to show its controls', false);
    this.collapseButton = fold('Collapse all', 'Close every layer’s card, down to its title line', true);
    tools.append(this.undoButton, this.redoButton, this.moreButton, this.addButton);
    root.append(
      el('div', { class: 'section-header' },
        el('h2', { textContent: 'Layers' }),
        el('div', { class: 'section-tools' }, this.expandButton, this.collapseButton)),
      this.list, this.warning, this.empty);
    results.append(this.result.element);
    // Nothing is worked out for the results while they are closed, so it is as they open.
    results.addEventListener('toggle', () => {
      if (results.open && this.ready) this.result.refresh();
    });
  }

  // --- Reading the pipeline -----------------------------------------------

  /**
   * Histogram source for the data entering the layer at `index()`. `layer`, if given, is the
   * layer whose card it is for: the channels it does not edit are dimmed, and when it works
   * on luminance (or, a mask, reads it) the luminance is shown over them.
   *
   * The data may reach outside 0–1 if a layer above clips softly, and the source says how
   * far (`extent`), unless it is `clipped`: then it is for a view of 0–1 alone, as the
   * finished picture is and as a mask sees its input.
   */
  sourceAt(index, layer = null, clipped = false) {
    const { pipeline } = this;
    const onLuminance = () => !!layer && pipeline.hasLuminance(index());
    const extent = () => (clipped ? [0, 1] : pipeline.extent(index()));
    return {
      extent,
      histograms: (lo, hi, bins) => {
        const k = index();
        const luminance = onLuminance();
        const series = Array.from({ length: pipeline.channels }, (_, c) => ({
          counts: pipeline.histogram(k, c, lo, hi, bins),
          color: pipeline.channels === 1 ? MONO_FILL : CHANNEL_FILLS[c],
          alpha: !layer || (!luminance && (layer.linked || c === layer.channel)) ? 1 : DIMMED,
        }));
        if (luminance) {
          series.push({ counts: pipeline.luminanceHistogram(k, lo, hi, bins), color: LUMINANCE_FILL });
        }
        return series;
      },
      fit: () => {
        if (onLuminance()) return fitRange(...bulk(pipeline.luminanceSummary(index())), extent());
        let low = Infinity;
        let high = -Infinity;
        for (let c = 0; c < pipeline.channels; c++) {
          const [from, to] = bulk(pipeline.summary(index(), c));
          low = Math.min(low, from);
          high = Math.max(high, to);
        }
        return fitRange(low, high, extent());
      },
    };
  }

  /** Statistics of the data entering layer `index`, combined over `channels`. */
  summaryAt(index, channels) {
    this.sync();
    const summaries = channels.map((c) => this.pipeline.summary(index, c));
    const mean = (key) => summaries.reduce((sum, s) => sum + s[key], 0) / summaries.length;
    return {
      median: mean('median'),
      mad: mean('mad'),
      min: Math.min(...summaries.map((s) => s.min)),
      max: Math.max(...summaries.map((s) => s.max)),
    };
  }

  /** Statistics of what the layer's curve is applied to: its channels, or the luminance. */
  inputSummary(layer) {
    this.sync();
    const index = this.stack.indexOf(layer.id);
    if (this.pipeline.hasLuminance(index)) return this.pipeline.luminanceSummary(index);
    return this.summaryAt(index, layer.linked ? this.allChannels() : [layer.channel]);
  }

  allChannels() {
    return Array.from({ length: this.pipeline.channels }, (_, c) => c);
  }

  // --- Layers ---------------------------------------------------------------

  openAddMenu() {
    openMenu(this.addButton, Object.values(layerTypes).map((type) => ({
      label: type.name,
      action: () => {
        // A new layer goes last, so its input is the current output of the stack.
        const summary = this.summaryAt(this.stack.layers.length, this.allChannels());
        this.stack.add(type.id, type.defaults(summary));
      },
    })));
  }

  createCard(layer) {
    const { stack } = this;
    const type = layerTypes[layer.type];
    const ctx = {
      layer,
      pipeline: this.pipeline,
      params: () => stack.editedParams(layer),
      setParams: (patch) => stack.setParams(layer.id, patch),
      /** What the layer makes of a value: its curve, clipped as the layer clips. */
      curve: () => {
        const fn = type.compile(stack.editedParams(layer), isSoft(layer));
        return isSoft(layer) ? fn : (x) => clamp01(fn(x));
      },
      inputSummary: () => this.inputSummary(layer),
      /** Statistics of all the channels entering the layer taken together, and of each alone. */
      combinedSummary: () => this.summaryAt(stack.indexOf(layer.id), this.allChannels()),
      channelSummaries: () => this.allChannels().map((c) => this.summaryAt(stack.indexOf(layer.id), [c])),
      /** One setting for every channel, or one for each, as a single step. */
      setLinkedParams: (patch) => {
        stack.setChannel(layer.id, 'all');
        stack.setParams(layer.id, patch);
      },
      setEachParams: (patches) => stack.setEachParams(layer.id, patches),
      source: this.sourceAt(() => stack.indexOf(layer.id), layer, !!type.setsMask),
      channels: () => stack.channels,
      index: () => stack.indexOf(layer.id),
      sync: () => this.sync(),
      fitRange: (summary) => fitRange(...bulk(summary)),
      /** Show this layer's samples on the image. */
      activate: () => {
        this.activeSamples = layer.id;
        this.syncOverlay();
      },
      /** How many of the layers above this one are applied. */
      layersAbove: () => stack.layers.slice(0, stack.indexOf(layer.id)).filter((other) => other.enabled).length,
      /** Put this layer first and switch every other layer off, so that it sees the image as loaded. */
      useOnOriginal: () => {
        stack.moveTo(layer.id, 0);
        for (const other of stack.layers) if (other !== layer && other.enabled) stack.setEnabled(other.id, false);
      },
      /** Whether this layer is applied through a mask set by a layer above. */
      isMasked: () => this.pipeline.isMasked(stack.indexOf(layer.id)),
      /** How many layers come after this one. */
      layersBelow: () => stack.layers.length - 1 - stack.indexOf(layer.id),
      /** Put this (mask) layer's mask on the screen in place of the picture, or take it off. */
      showMask: (on) => this.showMask(on ? layer : null),
      maskShown: () => this.shownMask === layer.id,
    };
    const editor = EDITORS[layer.type](ctx);
    if (editor.overlayTarget) this.activeSamples = layer.id;

    const card = { editor };
    const grip = el('span', {
      class: 'drag-handle',
      title: 'Drag to change the order',
      'aria-hidden': 'true',
      onpointerdown: (event) => this.startReorder(card, layer, event),
    });
    const enabled = el('input', {
      type: 'checkbox',
      title: 'Apply this layer',
      'aria-label': `Apply ${type.name} layer`,
      onchange: () => stack.setEnabled(layer.id, enabled.checked),
    });
    const title = el('button', {
      type: 'button',
      class: 'layer-title',
      title: type.name,
      onclick: () => stack.setCollapsed(layer.id, !layer.collapsed),
    },
    el('span', { class: 'chevron', 'aria-hidden': 'true' }),
    el('span', { class: 'layer-name', textContent: type.label ?? type.name }));

    const channelButtons = [];
    if (stack.channels === 3) {
      const options = type.modes
        ? [['all', 'RGB', 'Stretch every channel alike']]
        : [['all', 'RGB', 'One setting for all channels. If the channels differ, '
          + 'this keeps the settings of the channel shown.']];
      if (!type.modes) CHANNEL_LABELS.forEach((label, c) => options.push([c, label, `Give ${label} its own settings`]));
      if (!type.modes || type.modes.includes('luminance')) {
        options.push(['luminance', 'L', 'Apply to luminance and keep each pixel’s colour: '
          + 'all three channels are scaled alike']);
      }
      if (type.modes?.includes('colours')) {
        options.push(['colours', 'Colours', 'Give chosen colours of nebulosity a stretch of their own']);
      }
      // A type with a single way of working has nothing to choose between.
      for (const [value, label, hint] of options.length > 1 ? options : []) {
        channelButtons.push(el('button', {
          type: 'button',
          textContent: label,
          title: hint,
          onclick: () => stack.setChannel(layer.id, value),
        }));
        channelButtons.at(-1).value = String(value);
      }
    }
    const more = el('button', {
      type: 'button', class: 'icon-button', textContent: '⋯', title: 'More',
      'aria-label': 'More layer actions', 'aria-haspopup': 'menu',
      onclick: () => {
        const index = stack.indexOf(layer.id);
        const items = [
          { label: 'Move up', action: () => stack.move(layer.id, -1), disabled: index === 0 },
          { label: 'Move down', action: () => stack.move(layer.id, 1), disabled: index === stack.layers.length - 1 },
          { label: 'Duplicate', action: () => stack.duplicate(layer.id) },
        ];
        if (layer.note) items.push({ label: 'Remove note', action: () => stack.removeNote(layer.id) });
        if (isLuminance(layer, stack.channels) || (type.readsLuminance && stack.channels === 3)) {
          items.push(
            { separator: true },
            {
              label: 'Luminance weighted for the eye (Rec. 709)',
              checked: layer.weights === 'rec709',
              action: () => stack.setWeights(layer.id, 'rec709'),
            },
            {
              label: 'Luminance as the mean of R, G and B',
              checked: layer.weights === 'equal',
              action: () => stack.setWeights(layer.id, 'equal'),
            });
        }
        if (!type.setsMask) {
          // A layer that only sets the mask changes nothing, so has nothing to clip.
          items.push(
            { separator: true },
            { label: 'Clip to 0–1', checked: !isSoft(layer), action: () => stack.setClip(layer.id, 'hard') },
            {
              label: 'Clip softly: keep what is outside 0–1 for the layers below',
              checked: isSoft(layer),
              action: () => stack.setClip(layer.id, 'soft'),
            });
        }
        items.push({ separator: true }, { label: 'Delete', action: () => stack.remove(layer.id) });
        openMenu(more, items);
      },
    });

    const body = el('div', { class: 'layer-body' }, editor.element);
    const maskedTag = el('span', {
      class: 'masked-tag', textContent: 'masked', hidden: true,
      title: 'This layer acts only where the Mask layer above it selects',
    });
    const softTag = el('span', {
      class: 'soft-tag', textContent: 'soft', hidden: true,
      title: 'This layer clips softly: what it puts below 0 or above 1 is kept for the layers below, '
        + 'and clipped only in the finished picture',
    });
    // What the layer is for, if it came with a note (see stack.js): above its card.
    const note = el('p', { class: 'layer-note', hidden: true });
    card.element = el('article', { class: `layer type-${layer.type}` },
      note,
      el('div', { class: 'layer-card' },
        el('header', { class: 'layer-header' },
          grip, enabled, title, maskedTag, softTag,
          channelButtons.length
            ? el('div', { class: 'channel-select', role: 'group', 'aria-label': 'Channels' }, ...channelButtons)
            : null,
          // Controls of the editor's own that belong where they show while the card is closed.
          editor.header ?? null,
          more),
        body));
    /** Mark the card as that of a layer applied through a mask, or not. */
    card.setMasked = (masked) => {
      card.element.classList.toggle('masked', masked);
      maskedTag.hidden = !masked;
    };
    /** Bring the header in line with the layer's state. */
    card.update = () => {
      enabled.checked = layer.enabled;
      card.element.classList.toggle('disabled', !layer.enabled);
      card.element.classList.toggle('collapsed', layer.collapsed);
      title.setAttribute('aria-expanded', !layer.collapsed);
      softTag.hidden = !isSoft(layer);
      note.textContent = layer.note ?? '';
      note.hidden = !layer.note;
      const active = layer.mode !== 'rgb' ? layer.mode : layer.linked ? 'all' : String(layer.channel);
      for (const option of channelButtons) option.setAttribute('aria-pressed', option.value === active);
    };
    return card;
  }

  /**
   * Drag a card by its handle to a new place in the list. While it is held every card
   * shrinks to its header, so that the whole stack is within reach.
   */
  startReorder(card, layer, event) {
    if (event.button !== 0 || this.stack.layers.length < 2) return;
    event.preventDefault();
    const { list, stack } = this;
    const handle = event.currentTarget;
    const scroller = list.closest('.panel-body') ?? document.scrollingElement;
    const startY = event.clientY;
    let drag = null; // set once the pointer has moved far enough to pick the card up

    const pickUp = () => {
      // Shrinking the cards moves this one: scroll so that it stays under the pointer, and
      // make up in its offset whatever scrolling could not.
      const before = card.element.getBoundingClientRect().top;
      list.classList.add('sorting');
      scroller.scrollTop += card.element.getBoundingClientRect().top - before;
      const items = [...list.children];
      const tops = items.map((item) => item.getBoundingClientRect().top);
      const from = items.indexOf(card.element);
      card.element.classList.add('dragging');
      drag = {
        items,
        from,
        target: from,
        pitch: items.length > 1 ? tops[1] - tops[0] : 0,
        offset: before - tops[from],
      };
    };

    const move = (clientY) => {
      const { items, from, pitch } = drag;
      const shift = clientY - startY + drag.offset;
      drag.target = Math.min(items.length - 1, Math.max(0, from + Math.round(shift / pitch)));
      card.element.style.transform = `translateY(${shift}px)`;
      items.forEach((item, index) => {
        if (index === from) return;
        // The cards between the old place and the new one step aside.
        let step = 0;
        if (index > from && index <= drag.target) step = -pitch;
        else if (index < from && index >= drag.target) step = pitch;
        item.style.transform = step ? `translateY(${step}px)` : '';
      });
    };

    const finish = (commit) => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      if (!drag) return;
      for (const item of drag.items) item.style.transform = '';
      card.element.classList.remove('dragging');
      list.classList.remove('sorting');
      if (commit && drag.target !== drag.from) stack.moveTo(layer.id, drag.target);
      this.sync();
      card.element.scrollIntoView({ block: 'nearest' });
    };
    const onMove = (moveEvent) => {
      if (!drag && Math.abs(moveEvent.clientY - startY) >= DRAG_START) pickUp();
      if (drag) move(moveEvent.clientY);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (keyEvent) => {
      if (keyEvent.key !== 'Escape') return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      finish(false);
    };
    handle.setPointerCapture(event.pointerId);
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  }

  createResult() {
    const { pipeline, stack } = this;
    const output = new HistogramView({ height: 80, mode: 'full' });
    // The finished picture is clipped to 0–1, whatever the last layer leaves outside.
    output.source = this.sourceAt(() => pipeline.stages.length, null, true);
    const transfer = new HistogramView({ height: 110 });
    transfer.source = this.sourceAt(() => 0);
    const clipping = el('p', { class: 'result-note' });
    const transferTitle = el('h3');
    // The section it is put in gives it its name.
    const element = el('article', { class: 'layer result' },
      el('div', { class: 'layer-card' },
        el('div', { class: 'layer-body' },
          el('h3', { textContent: 'Output histogram' }), output.element, clipping,
          transferTitle, transfer.element)));

    return {
      element,
      refresh: () => {
        const channels = pipeline.channels;
        // What the whole stack does to a neutral pixel of each brightness. With a luminance
        // layer the result for other pixels also depends on their colour.
        const ops = compileStack(stack.layers, channels);
        const results = new Map();
        const at = (x) => {
          let result = results.get(x);
          if (!result) results.set(x, result = applyToPixel(ops, new Array(channels).fill(x)));
          return result;
        };
        // One neutral curve if every channel gets the same treatment, else one per channel.
        const alike = ops.every((op) => op.kind === 'luminance' || op.kind === 'mask'
          || (op.kind === 'channels' && op.fns.every((fn) => fn === op.fns[0])));
        transfer.curve = alike
          ? (x) => at(x)[0]
          : this.allChannels().map((c) => ({ fn: (x) => at(x)[c], color: CHANNEL_CURVES[c] }));
        // A mask's weight for the pixel is its selection: what a blur makes of that
        // depends on the pixel's surroundings.
        if (ops.some((op) => op.kind === 'mask' && !op.all)) {
          transferTitle.textContent = 'Combined curve for a neutral pixel (masks without their blur), over the original histogram';
        } else if (ops.some((op) => op.kind !== 'channels' && op.kind !== 'mask')) {
          transferTitle.textContent = 'Combined curve for a neutral pixel, over the original histogram';
        } else {
          transferTitle.textContent = 'Combined curve over the original histogram';
        }

        const clipped = this.allChannels().map((c) => pipeline.clipping(c));
        const worst = (key) => Math.max(...clipped.map((c) => c[key]));
        clipping.textContent =
          `Clipped to black ${formatPercent(worst('black'))} · to white ${formatPercent(worst('white'))}`;
        output.draw();
        transfer.draw();
      },
    };
  }

  // --- Updating -------------------------------------------------------------

  /** Called when an image has been loaded and the pipeline is ready to be read. */
  setReady(ready) {
    this.ready = ready;
    this.addButton.disabled = !ready;
    this.moreButton.disabled = !ready;
    this.results.hidden = !ready;
    this.updateHistory();
    this.updateFolding();
  }

  /** Expand all and Collapse all have something to do only while some card is the other way. */
  updateFolding() {
    const { layers } = this.stack;
    this.expandButton.disabled = !this.ready || !layers.some((layer) => layer.collapsed);
    this.collapseButton.disabled = !this.ready || !layers.some((layer) => !layer.collapsed);
  }

  /** Bring the undo and redo buttons in line with the history. */
  updateHistory() {
    this.undoButton.disabled = !this.ready || !this.history.canUndo;
    this.redoButton.disabled = !this.ready || !this.history.canRedo;
  }

  /**
   * Put the mask of a mask layer on the screen in place of the picture, or (null) take it
   * off. Returns whether that changed anything.
   */
  showMask(layer) {
    const previous = this.shownMask;
    const id = layer ? layer.id : null;
    if (previous === id) return false;
    this.shownMask = id;
    this.onShowMask(layer);
    for (const changed of [previous, id]) {
      const card = this.cards.get(changed);
      if (card && !this.stack.layers.find((other) => other.id === changed)?.collapsed) card.editor.refresh();
    }
    return true;
  }

  /**
   * Reflect a change to the stack. Layers from index `from` have new output; `structural`
   * means layers were added, removed, reordered or had their state changed. `truncated`
   * says that the viewer could not take the whole stack, and `unblurred` that a mask's
   * blur could not be built, and why ('crowded' or 'unable'; see Pipeline.program).
   */
  update(from, structural, { truncated = false, unblurred = false } = {}) {
    const { layers } = this.stack;
    this.truncated = truncated;
    this.unblurred = unblurred;
    // A mask stays on the screen only while its layer is there, applied, and open.
    const shown = layers.find((layer) => layer.id === this.shownMask);
    if (this.shownMask !== null && (!shown || !shown.enabled || shown.collapsed)) this.showMask(null);
    if (structural) {
      const live = new Set(layers.map((layer) => layer.id));
      for (const [id, card] of this.cards) {
        if (!live.has(id)) {
          card.element.remove();
          this.cards.delete(id);
        }
      }
      layers.forEach((layer, index) => {
        let card = this.cards.get(layer.id);
        if (!card) this.cards.set(layer.id, card = this.createCard(layer));
        if (this.list.children[index] !== card.element) {
          this.list.insertBefore(card.element, this.list.children[index] ?? null);
        }
        card.update();
      });
      this.empty.hidden = !this.ready || layers.length > 0;
    }
    // A layer's own controls change with its parameters; later layers see new input.
    layers.forEach((layer, index) => {
      const card = this.cards.get(layer.id);
      card?.setMasked(layer.enabled && !layerTypes[layer.type].setsMask && this.pipeline.isMasked(index));
      // What an editor keeps in the title line is seen whether or not the card is open.
      if (structural || index >= from) card?.editor.refreshHeader?.();
      if ((structural || index >= from) && !layer.collapsed) card?.editor.refresh();
    });
    this.updateWarning();
    this.updateFolding();
    // The results are not worked out while their section is closed.
    if (this.ready && this.results.open) this.result.refresh();
    this.syncOverlay();
    this.updateHistory();
  }

  /** Say, under the layers, what of the stack the screen cannot show. */
  updateWarning() {
    const { warning } = this;
    warning.hidden = !this.truncated && !this.unblurred;
    if (this.truncated) {
      warning.textContent = 'There are more luminance, colour and mask layers than this graphics card can '
        + 'show: the last layers are missing from the picture. Exported images include them.';
    } else if (this.unblurred === 'crowded') {
      warning.textContent = `Only ${MAX_MASK_TEXTURES} blurred masks can be shown at once: the picture and the `
        + 'histograms use the ones further down without their blur. Exported images have it.';
    } else if (this.unblurred) {
      warning.textContent = 'This graphics card cannot blur a mask, so the picture and the histograms '
        + 'use masks without their blur. Exported images have it.';
    }
  }

  /**
   * Show on the image the samples of the sample-stretch layer last worked on, if its card
   * is open, or failing that of the last such layer whose card is.
   */
  syncOverlay() {
    const open = this.stack.layers.filter((layer) => !layer.collapsed && this.cards.get(layer.id)?.editor.overlayTarget);
    const layer = open.find((candidate) => candidate.id === this.activeSamples) ?? open.at(-1);
    this.overlay?.setTarget(this.ready && layer ? this.cards.get(layer.id).editor.overlayTarget : null);
  }
}
