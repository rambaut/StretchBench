// The list of stretch layers, in the order they are applied. Plain data throughout, so a
// stack can be serialised as JSON.
//
// A layer is { id, type, enabled, collapsed, linked, channel, mode, weights, clip, params }:
//   params   one parameter object per image channel
//   linked   the channels are kept identical; otherwise `channel` is the one that the
//            layer's controls edit
//   mode     'rgb' applies the curve to each channel; 'luminance' applies it to the pixel's
//            luminance and keeps its colour (see apply.js); 'colours', for a type that
//            offers it, works on colours of the layer's own choosing. Luminance and
//            colours layers are linked.
//   weights  which luminance a luminance layer uses: 'rec709' or 'equal'
//   clip     'hard' clips what the layer gives to [0, 1]; 'soft' keeps what is outside for
//            the layers after it, and only the finished picture is clipped (see apply.js)
// A layer may also have `note`: a line or two about what it is for, which is shown above
// its card and changes nothing. The stack generator gives one to each layer it makes.
// A layer of a type that measures the image also carries `measured` (see measure.js),
// which follows from the rest and is not part of a snapshot. A Mask layer (types/mask.js)
// changes nothing itself but decides where the layers after it act, until the next one or
// an Unmask layer (types/unmask.js), which has no parameters at all.

import { layerTypes } from './types/index.js';

let nextId = 1;

export class Stack {
  constructor() {
    this.layers = [];
    this.channels = 1;
    this.listeners = new Set();
  }

  /**
   * Listen for changes: ({ from, structural }). `from` is the index of the first layer whose
   * output may have changed (layers.length when none has); `structural` is set when layers
   * were added, removed, reordered or had their state (not parameters) changed.
   */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(from, structural) {
    for (const listener of this.listeners) listener({ from, structural });
  }

  indexOf(id) {
    return this.layers.findIndex((layer) => layer.id === id);
  }

  /** The parameters the layer's controls currently show. */
  editedParams(layer) {
    return layer.params[layer.linked ? 0 : layer.channel];
  }

  /** Empty the stack for an image with the given number of channels. */
  reset(channels) {
    this.channels = channels;
    this.layers = [];
    this.emit(0, true);
  }

  add(type, params = layerTypes[type].defaults()) {
    const layer = {
      id: nextId++,
      type,
      enabled: true,
      collapsed: false,
      linked: true,
      channel: 0,
      mode: 'rgb',
      weights: 'rec709',
      clip: 'hard',
      params: Array.from({ length: this.channels }, () => structuredClone(params)),
    };
    this.layers.push(layer);
    this.emit(this.layers.length - 1, true);
    return layer;
  }

  remove(id) {
    const index = this.indexOf(id);
    if (index < 0) return;
    this.layers.splice(index, 1);
    this.emit(index, true);
  }

  /** Remove every layer. */
  clear() {
    if (this.layers.length === 0) return;
    this.layers = [];
    this.emit(0, true);
  }

  /** Move a layer to position `target` in the list. */
  moveTo(id, target) {
    const index = this.indexOf(id);
    if (index < 0 || target === index || target < 0 || target >= this.layers.length) return;
    const [layer] = this.layers.splice(index, 1);
    this.layers.splice(target, 0, layer);
    this.emit(Math.min(index, target), true);
  }

  move(id, delta) {
    this.moveTo(id, this.indexOf(id) + delta);
  }

  duplicate(id) {
    const index = this.indexOf(id);
    if (index < 0) return;
    // (A note says what the layer is for where it is: the copy is another layer.)
    const { note, ...copy } = structuredClone(this.layers[index]);
    this.layers.splice(index + 1, 0, { ...copy, id: nextId++ });
    this.emit(index + 1, true);
  }

  /** Take away the note above a layer's card. */
  removeNote(id) {
    const index = this.indexOf(id);
    if (index < 0 || this.layers[index].note === undefined) return;
    delete this.layers[index].note;
    this.emit(this.layers.length, true);
  }

  setEnabled(id, enabled) {
    const index = this.indexOf(id);
    if (index < 0) return;
    this.layers[index].enabled = enabled;
    this.emit(index, true);
  }

  setCollapsed(id, collapsed) {
    const index = this.indexOf(id);
    if (index < 0) return;
    this.layers[index].collapsed = collapsed;
    this.emit(this.layers.length, true);
  }

  /** Collapse every layer's card, or open every one. */
  setAllCollapsed(collapsed) {
    if (this.layers.every((layer) => layer.collapsed === collapsed)) return;
    for (const layer of this.layers) layer.collapsed = collapsed;
    this.emit(this.layers.length, true);
  }

  /**
   * Choose what the layer works on and its controls edit: 'all' is every channel with one
   * setting, a channel index gives that channel its own settings, 'luminance' applies the
   * curve to luminance, keeping colour, and 'colours' is the type's own choice of colours.
   * Going back to one setting keeps the settings of the channel that was being edited.
   */
  setChannel(id, channel) {
    const index = this.indexOf(id);
    if (index < 0) return;
    const layer = this.layers[index];
    if (channel === 'all' || channel === 'luminance' || channel === 'colours') {
      const mode = channel === 'all' ? 'rgb' : channel;
      if (layer.linked && layer.mode === mode) return;
      const source = this.editedParams(layer);
      layer.params = layer.params.map(() => structuredClone(source));
      layer.linked = true;
      layer.mode = mode;
    } else {
      // Anything but one of the layer's channels is not a choice at all.
      if (!Number.isInteger(channel) || channel < 0 || channel >= layer.params.length) return;
      layer.linked = false;
      layer.channel = channel;
      layer.mode = 'rgb';
    }
    this.emit(index, true);
  }

  /** Choose the luminance that a luminance layer works on: 'rec709' or 'equal'. */
  setWeights(id, weights) {
    const index = this.indexOf(id);
    if (index < 0 || this.layers[index].weights === weights) return;
    this.layers[index].weights = weights;
    this.emit(index, true);
  }

  /** Choose how the layer clips what it gives: 'hard' or 'soft'. */
  setClip(id, clip) {
    const index = this.indexOf(id);
    if (index < 0 || (this.layers[index].clip ?? 'hard') === clip) return;
    this.layers[index].clip = clip;
    this.emit(index, true);
  }

  /** Merge `patch` into the parameters being edited (every channel while linked). */
  setParams(id, patch) {
    const index = this.indexOf(id);
    if (index < 0) return;
    const layer = this.layers[index];
    for (let c = 0; c < layer.params.length; c++) {
      if (layer.linked || c === layer.channel) Object.assign(layer.params[c], structuredClone(patch));
    }
    this.emit(index, false);
  }

  /**
   * Give every channel parameters of its own in one step: `patches` holds one for each
   * channel. The layer then works on the channels with a setting for each, and its
   * controls edit the channel they were on (the first, if they were on them all).
   */
  setEachParams(id, patches) {
    const index = this.indexOf(id);
    if (index < 0) return;
    const layer = this.layers[index];
    if (!Array.isArray(patches) || patches.length !== layer.params.length) return;
    layer.params.forEach((params, c) => Object.assign(params, structuredClone(patches[c])));
    // An image with one channel has nothing to unlink.
    if (layer.params.length > 1) {
      if (layer.linked || layer.mode !== 'rgb') layer.channel = 0;
      layer.linked = false;
      layer.mode = 'rgb';
    }
    this.emit(index, true);
  }

  // --- Whole-stack operations -------------------------------------------------

  /** A copy of the layers, for restore(). */
  snapshot() {
    return structuredClone(this.layers.map(({ measured, ...layer }) => layer));
  }

  /** A copy of the layers with what they have measured, which is all that export needs. */
  resolved() {
    return structuredClone(this.layers);
  }

  /**
   * Return to a snapshot. Layers that are still present are updated in place, since their
   * cards hold on to them, and stay collapsed or open as they are now.
   */
  restore(snapshot) {
    const current = new Map(this.layers.map((layer) => [layer.id, layer]));
    this.layers = snapshot.map((saved) => {
      const layer = current.get(saved.id) ?? {};
      const collapsed = layer.collapsed ?? saved.collapsed;
      // Emptied first: what the snapshot does not have (a note, what was measured) goes,
      // and the rest is in the snapshot's order, as History compares layers written out.
      for (const key of Object.keys(layer)) delete layer[key];
      return Object.assign(layer, structuredClone(saved), { collapsed });
    });
    this.emit(0, true);
  }

  /** Replace the stack with layers read from a file (see serialise.js), as new layers. */
  load(layers) {
    this.layers = layers.map((layer) => ({ ...structuredClone(layer), id: nextId++ }));
    this.emit(0, true);
  }
}
