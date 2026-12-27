// Saving a stack to a file and reading one back.
//
// The file is JSON:
//   { app: 'StretchBench', kind: 'stretch-stack', version: 6,
//     image: { name, channels },            // what it was made on, for information
//     layers: [{ type, enabled, mode, weights, clip, linked, params }] }
// `params` holds one object when the layer is linked, else one per channel. Version 2
// added the Sample stretch layer, whose samples are positions in pixels of the image the
// stack was made on. Version 3 added the Mask layer. Version 4 added `clip`, for layers
// that clip softly, and let Levels and Curves reach outside [0, 1]. Version 5 added the
// Unmask layer. Version 6 let a Mask layer be combined with the mask above.
// A layer may also have `note`, the text shown above its card (see stack.js). It is no
// part of the stretch, so a file with notes is no newer a version than one without.

import { layerTypes } from './types/index.js';
import { LUMINANCE_WEIGHTS } from './apply.js';

const APP = 'StretchBench';
const KIND = 'stretch-stack';
const VERSION = 6;
/** The most of a note that is read from a file. */
const NOTE_LENGTH = 400;

/** The stack as a plain object ready for JSON.stringify. */
export function serialiseStack(stack, imageName = '') {
  return {
    app: APP,
    kind: KIND,
    version: VERSION,
    image: { name: imageName, channels: stack.channels },
    layers: stack.layers.map((layer) => ({
      type: layer.type,
      enabled: layer.enabled,
      mode: layer.mode,
      weights: layer.weights,
      clip: layer.clip === 'soft' ? 'soft' : 'hard',
      linked: layer.linked,
      params: structuredClone(layer.linked ? [layer.params[0]] : layer.params),
      ...(layer.note ? { note: layer.note } : {}),
    })),
  };
}

/**
 * Check an object read from a stack file and return its layers for Stack.load(), fitted
 * to an image with `channels` channels. Throws an Error that says what is wrong.
 *
 * A stack made on a colour image can be used on a mono one and the other way round: a
 * layer that cannot keep per-channel settings takes those of its first channel.
 */
export function parseStack(data, channels) {
  if (!data || typeof data !== 'object' || data.kind !== KIND || !Array.isArray(data.layers)) {
    throw new Error('This is not a StretchBench stack file');
  }
  if (!(data.version <= VERSION)) {
    throw new Error('This stack was saved by a newer version of StretchBench');
  }
  return data.layers.map((saved, index) => {
    const type = layerTypes[saved?.type];
    if (!type) throw new Error(`Layer ${index + 1} has an unknown type "${saved?.type}"`);
    const given = Array.isArray(saved.params) ? saved.params : [];
    const modes = channels === 3 ? type.modes ?? ['rgb', 'luminance'] : ['rgb'];
    // A type with modes of its own has one setting for all channels.
    const linked = !!type.modes || saved.linked !== false || given.length !== channels;
    const params = Array.from({ length: channels },
      (_, c) => type.normalise(given[linked ? 0 : c]));
    return {
      type: type.id,
      enabled: saved.enabled !== false,
      collapsed: false,
      linked,
      channel: 0,
      mode: linked && modes.includes(saved.mode) ? saved.mode : 'rgb',
      weights: saved.weights in LUMINANCE_WEIGHTS ? saved.weights : 'rec709',
      // A layer that only sets the mask changes nothing, so has nothing to clip.
      clip: saved.clip === 'soft' && !type.setsMask ? 'soft' : 'hard',
      params,
      ...(typeof saved.note === 'string' && saved.note.trim() ? { note: saved.note.trim().slice(0, NOTE_LENGTH) } : {}),
    };
  });
}
