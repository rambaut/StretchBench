// Registry of stretch layer types.
//
// A type is pure maths, usable on any thread:
//   id, name            (and optionally `label`, a shorter name for the layer's card)
//   defaults(summary?)  → parameters for a new layer; `summary` describes the layer's input
//   compile(params)     → (x) => y, a function on [0, 1]; results are clamped by the caller
//   normalise(params)   → valid parameters from anything read from a file
//   auto?(summary)      → parameters fitted to the layer's input statistics
// A type that is more than one curve also has
//   op(layer, channels) → the operation for apply.js, in place of compile()
//   modes               what the layer can work on (see stack.js)
//   measures            true if it needs `layer.measured` (see ../measure.js)
//
// The controls for each type live in js/ui/.

import { levels } from './levels.js';
import { curves } from './curves.js';
import { ghs } from './ghs.js';
import { samples } from './samples.js';

export const layerTypes = { levels, curves, ghs, samples };
