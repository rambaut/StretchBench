// Registry of stretch layer types.
//
// A type is pure maths, usable on any thread:
//   id, name            (and optionally `label`, a shorter name for the layer's card)
//   defaults(summary?)  → parameters for a new layer; `summary` describes the layer's input
//   compile(params, soft?) → (x) => y, a function of any x a value can be (see ../domain.js);
//                       results are clamped by the caller. With `soft` the layer clips
//                       softly (see ../apply.js), and the curve should run on past its
//                       ends instead of levelling off there
//   normalise(params)   → valid parameters from anything read from a file
//   auto?(summary)      → parameters fitted to the layer's input statistics
// A type that is more than one curve also has
//   op(layer, channels) → the operation for apply.js, in place of compile()
//   modes               what the layer can work on (see stack.js)
//   measures            true if it needs `layer.measured` (see ../measure.js)
//   readsLuminance      true if it reads the pixel's luminance whatever its mode
//   setsMask            true if it changes nothing itself, but decides where the layers
//                       after it act (see ../mask.js)
//
// The controls for each type live in js/ui/.

import { levels } from './levels.js';
import { curves } from './curves.js';
import { ghs } from './ghs.js';
import { samples } from './samples.js';
import { mask } from './mask.js';
import { unmask } from './unmask.js';

export const layerTypes = { levels, curves, ghs, samples, mask, unmask };
