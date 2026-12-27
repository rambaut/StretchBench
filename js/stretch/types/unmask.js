// Unmask: put an end to the mask of a Mask layer above.
//
// The layer changes nothing itself and has nothing to set. From it on, the layers below
// act on the whole picture again, until the next Mask layer. To the rest of the program
// it is a mask that selects every pixel in full, which is no mask at all (see ../apply.js).

const identity = (x) => x;
const everything = () => 1;

export const unmask = {
  id: 'unmask',
  name: 'Unmask',
  /** There is nothing to choose between: not channels, nor anything else. */
  modes: ['rgb'],
  /** It decides where the layers after it act, and changes nothing itself. */
  setsMask: true,

  defaults: () => ({}),
  normalise: () => ({}),

  /** The layer is not a curve; see `op`. */
  compile: () => identity,

  /**
   * The operation for apply.js: a mask (see mask.js) that selects everything. `bare` says
   * that there is no selection behind it that anyone could want to look at.
   */
  op(layer, channels) {
    return {
      kind: 'mask',
      id: layer.id,
      channels,
      weights: [1, 0, 0],
      range: [0, 0, 1, 1],
      hue: null,
      invert: false,
      sigma: 0,
      combine: 'new',
      all: true,
      bare: true,
      select: everything,
    };
  },
};
