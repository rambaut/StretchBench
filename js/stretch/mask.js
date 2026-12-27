// Masks: where in the picture the layers below a Mask layer act.
//
// A mask gives every pixel a weight from 0 to 1. A layer applied through it leaves a pixel
// of weight 0 as it was, changes a pixel of weight 1 as usual, and in between mixes the
// two: old + weight × (new − old). The weight is found in three steps.
//
//   Selection  From the pixel itself, as it arrives at the mask layer and as it would be
//              shown: clamped to [0, 1], whatever a softly clipped layer has let through
//              (see apply.js). Its level (its
//              luminance, or its value in a mono image) is compared with a range given by
//              four levels a ≤ b ≤ c ≤ d: the weight rises from 0 at a to 1 at b, stays 1
//              up to c and falls to 0 at d. If the mask is limited to a range of hues, the
//              weight is multiplied by how far the pixel's hue is inside that range (1
//              within `half` degrees of `centre`, falling to 0 over a further `soft`
//              degrees) and by its saturation relative to `saturation` (at most 1). A grey
//              pixel has no hue and gets 0. Last, the weight may be inverted.
//
//   Blur       A Gaussian blur of the selection across the picture, sigma pixels wide, to
//              soften its edges. So that any width is quick, a wide blur is made on a
//              smaller copy: the selection is halved `levels` times with a 1 3 3 1 filter,
//              blurred there with a small Gaussian, and read back at full size through a
//              cubic B-spline. The small Gaussian's width is chosen so that the whole has
//              the variance asked for. The result of this step is a "blurred mask":
//              { data, width, height, cell }, with `cell` image pixels to each of its own.
//
//   Combining  With the mask already in force, the one set by a Mask layer above, in the
//              way the layer asks (`combine`). 'new' takes no notice of it: this mask
//              replaces it. 'add' takes the larger of the two weights, which selects
//              what either mask does; 'intersect' the smaller, what both do; and
//              'subtract' the smaller of the weight above and what this mask leaves
//              (1 − its weight): what the mask above selects and this one does not.
//              With no mask above there is nothing to combine with: 'add' and
//              'intersect' give this mask alone, and 'subtract' everything but it.
//              The first two steps make the layer's own mask, which is what is kept
//              wherever a mask is built; this one is done wherever a mask is used.
//
// Everything here exists twice: in JavaScript, for exporting and for checking, and in GLSL
// for the display (the snippets at the end, and the passes in viewer.js). The two follow
// the same steps in the same order so that they agree to the last few bits.

/** The widest blur on offer, in image pixels. */
export const BLUR_MAX = 500;
/** The most taps either side of the centre in one pass of the small Gaussian. */
export const MAX_RADIUS = 13;
/** Bins of the hue histogram shown in a mask layer's card. */
export const HUE_BINS = 120;

// The small Gaussian is never narrower than this, in pixels of the copy it is made on: the
// spline that reads it back is then smooth to well under a thousandth.
const MIN_REDUCED_SIGMA = 2;
const MIN_REDUCED_SIDE = 8; // pixels: a copy is not halved below this

/** Hue in degrees of a colour whose largest channel is `max` and whose channels span `spread` > 0. */
function hueOf(r, g, b, max, spread) {
  const h = max === r ? (g - b) / spread : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return (h * 60 + 360) % 360;
}

/**
 * The selection as a function of a pixel, (r, g, b) → weight (or (value) → weight for a mono
 * image), from { channels, weights, range: [a, b, c, d], hue: { centre, half, soft,
 * saturation } | null, invert }.
 */
export function selection({ channels, weights, range, hue, invert }) {
  const [a, b, c, d] = range;
  const [wr, wg, wb] = weights;
  const inRange = (level) => {
    let m = level >= b ? 1 : level <= a ? 0 : (level - a) / (b - a);
    if (level > c) m *= level >= d ? 0 : (d - level) / (d - c);
    return m;
  };
  const shown = (v) => (v > 0 ? (v < 1 ? v : 1) : 0);
  if (channels === 1) {
    return (value) => {
      const m = inRange(shown(value));
      return invert ? 1 - m : m;
    };
  }
  return (red, green, blue) => {
    const r = shown(red);
    const g = shown(green);
    const bl = shown(blue);
    let m = inRange(wr * r + wg * g + wb * bl);
    if (hue && m > 0) {
      const max = Math.max(r, g, bl);
      const spread = max - Math.min(r, g, bl);
      if (spread > 0) {
        const away = Math.abs(((hueOf(r, g, bl, max, spread) - hue.centre + 540) % 360) - 180);
        m *= away <= hue.half ? 1 : away >= hue.half + hue.soft ? 0 : 1 - (away - hue.half) / hue.soft;
        if (hue.saturation > 0) m *= Math.min(1, spread / max / hue.saturation);
      } else {
        m = 0;
      }
    }
    return invert ? 1 - m : m;
  };
}

/** The selection of mask operation `op` for `n` pixels held as planes, into `out`. */
export function selectInto(op, planes, n, out) {
  const { select } = op;
  if (planes.length === 1) {
    const [k] = planes;
    for (let i = 0; i < n; i++) out[i] = select(k[i]);
  } else {
    const [r, g, b] = planes;
    for (let i = 0; i < n; i++) out[i] = select(r[i], g[i], b[i]);
  }
  return out;
}

/** The ways a mask may be combined with the mask above. A shader knows each by its place here. */
export const MASK_COMBINE = ['new', 'add', 'subtract', 'intersect'];

/**
 * Combine, for `n` pixels, the weights `own` of a mask with the weights `above` of the mask
 * in force before it (null if there is none) in the way `how`, into `out`. `out` may be
 * `above`, but not `own`.
 */
export function combineInto(how, above, own, n, out) {
  if (how === 'subtract') {
    if (!above) {
      for (let i = 0; i < n; i++) out[i] = 1 - own[i];
    } else {
      for (let i = 0; i < n; i++) {
        const rest = 1 - own[i];
        const held = above[i];
        out[i] = rest < held ? rest : held;
      }
    }
  } else if (!above || (how !== 'add' && how !== 'intersect')) {
    for (let i = 0; i < n; i++) out[i] = own[i];
  } else if (how === 'add') {
    for (let i = 0; i < n; i++) {
      const held = above[i];
      out[i] = own[i] > held ? own[i] : held;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const held = above[i];
      out[i] = own[i] < held ? own[i] : held;
    }
  }
  return out;
}

/**
 * What a mask operation that selects everything comes to, which no pixel need be looked at
 * to know: 'none' if there is no mask from it on (it replaces the mask above, or is added
 * to it), or 'same' if the mask above stands as it was (it is intersected with it). It is
 * null for an operation that has to be worked out: one that does not select everything,
 * or that takes everything out of the mask above.
 */
export function wholeEffect(op) {
  if (!op.all || op.combine === 'subtract') return null;
  return op.combine === 'intersect' ? 'same' : 'none';
}

/** What the hue histogram counts for a pixel: its bin, or -1 for a grey, and its weight. */
export function hueBin(r, g, b) {
  const max = Math.max(r, g, b);
  const spread = max - Math.min(r, g, b);
  if (!(spread > 0)) return -1;
  return Math.min(HUE_BINS - 1, Math.floor((hueOf(r, g, b, max, spread) * HUE_BINS) / 360));
}

// --- The blur -------------------------------------------------------------------

/**
 * How a blur of `sigma` pixels is carried out on an image of the given size:
 *   levels   times the selection is halved first
 *   cell     image pixels per pixel of the copy that is blurred (2^levels)
 *   width, height   the size of that copy
 *   sigma    width of the Gaussian applied to the copy, in its own pixels
 *   radius, weights   that Gaussian as taps: weights[i] at distance i, to `radius`
 *
 * Halving adds a variance of 3/4 (in pixels² of the copy it reads) and the spline 1/3 (of
 * the copy it reads back), so over `levels` halvings the Gaussian is left to supply
 * sigma² / 4^levels − (1 − 4^-levels) / 4 − 1/3.
 */
export function blurPlan(sigma, width, height) {
  if (!(sigma > 0)) {
    return { levels: 0, cell: 1, width, height, sigma: 0, radius: 0, weights: Float32Array.of(1) };
  }
  const blur = Math.min(sigma, BLUR_MAX);
  const left = (levels) => Math.sqrt(
    (blur * blur) / 4 ** levels - (1 - 4 ** -levels) / 4 - (levels > 0 ? 1 / 3 : 0));
  let levels = 0;
  let w = width;
  let h = height;
  while (left(levels + 1) >= MIN_REDUCED_SIGMA && Math.min(w, h) >= 2 * MIN_REDUCED_SIDE) {
    levels++;
    w = (w + 1) >> 1;
    h = (h + 1) >> 1;
  }
  // A picture too small to halve any further makes do with the widest Gaussian there is.
  const reduced = Math.min(left(levels), MAX_RADIUS / 3);
  const radius = Math.min(MAX_RADIUS, Math.ceil(3 * reduced));
  const weights = new Float32Array(radius + 1);
  let sum = 0;
  for (let i = 0; i <= radius; i++) {
    weights[i] = Math.exp(-(i * i) / (2 * reduced * reduced));
    sum += i ? 2 * weights[i] : weights[i];
  }
  for (let i = 0; i <= radius; i++) weights[i] /= sum;
  return { levels, cell: 2 ** levels, width: w, height: h, sigma: reduced, radius, weights };
}

/** Halve an image with a 1 3 3 1 filter each way; a side of odd length rounds up. */
function halve(source, width, height) {
  const w = (width + 1) >> 1;
  const h = (height + 1) >> 1;
  const lastX = width - 1;
  const across = new Float32Array(w * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let o = y * w;
    for (let i = 0; i < w; i++, o++) {
      const x = 2 * i;
      const a = source[row + (x > 0 ? x - 1 : 0)];
      const b = source[row + x];
      const c = source[row + (x + 1 < lastX ? x + 1 : lastX)];
      const d = source[row + (x + 2 < lastX ? x + 2 : lastX)];
      across[o] = (a + 3 * (b + c) + d) * 0.125;
    }
  }
  const out = new Float32Array(w * h);
  const lastY = height - 1;
  for (let j = 0; j < h; j++) {
    const y = 2 * j;
    const a = (y > 0 ? y - 1 : 0) * w;
    const b = y * w;
    const c = (y + 1 < lastY ? y + 1 : lastY) * w;
    const d = (y + 2 < lastY ? y + 2 : lastY) * w;
    const o = j * w;
    for (let i = 0; i < w; i++) out[o + i] = (across[a + i] + 3 * (across[b + i] + across[c + i]) + across[d + i]) * 0.125;
  }
  return { data: out, width: w, height: h };
}

/** Blur an image in place with the taps of a plan, along rows and then along columns. */
function gaussian(data, width, height, weights, radius) {
  if (radius === 0) return;
  const w0 = weights[0];
  const temp = new Float32Array(data.length);
  const lastX = width - 1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = w0 * data[row + x];
      if (x >= radius && x + radius <= lastX) {
        for (let i = 1; i <= radius; i++) sum += weights[i] * (data[row + x - i] + data[row + x + i]);
      } else {
        // Beyond an edge the edge pixel stands in.
        for (let i = 1; i <= radius; i++) {
          sum += weights[i] * (data[row + (x - i > 0 ? x - i : 0)] + data[row + (x + i < lastX ? x + i : lastX)]);
        }
      }
      temp[row + x] = sum;
    }
  }
  const lastY = height - 1;
  const sums = new Float64Array(width);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) sums[x] = w0 * temp[row + x];
    for (let i = 1; i <= radius; i++) {
      const up = (y - i > 0 ? y - i : 0) * width;
      const down = (y + i < lastY ? y + i : lastY) * width;
      const weight = weights[i];
      for (let x = 0; x < width; x++) sums[x] += weight * (temp[up + x] + temp[down + x]);
    }
    for (let x = 0; x < width; x++) data[row + x] = sums[x];
  }
}

/**
 * Blur a selection (a Float32Array with one weight per image pixel, which is used up).
 * Returns the blurred mask { data, width, height, cell }; read it with maskAt or maskRows.
 */
export function blurMask(source, width, height, sigma) {
  const plan = blurPlan(sigma, width, height);
  let image = { data: source, width, height };
  for (let level = 0; level < plan.levels; level++) image = halve(image.data, image.width, image.height);
  gaussian(image.data, image.width, image.height, plan.weights, plan.radius);
  return { ...image, cell: plan.cell };
}

/** Weights of the four pixels around a point a fraction t past the second of them. */
function splineWeights(t, out) {
  const t2 = t * t;
  const t3 = t2 * t;
  const s = 1 - t;
  out[0] = (s * s * s) / 6;
  out[1] = (3 * t3 - 6 * t2 + 4) / 6;
  out[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
  out[3] = t3 / 6;
  return out;
}

const wx = new Float64Array(4);
const wy = new Float64Array(4);

/** The weight a blurred mask gives image pixel (x, y). */
export function maskAt(mask, x, y) {
  const { data, width, height, cell } = mask;
  if (cell === 1) return data[y * width + x];
  const u = (x + 0.5) / cell - 0.5;
  const v = (y + 0.5) / cell - 0.5;
  const i = Math.floor(u);
  const j = Math.floor(v);
  splineWeights(u - i, wx);
  splineWeights(v - j, wy);
  let sum = 0;
  for (let r = 0; r < 4; r++) {
    const row = Math.min(height - 1, Math.max(0, j + r - 1)) * width;
    let across = 0;
    for (let c = 0; c < 4; c++) across += wx[c] * data[row + Math.min(width - 1, Math.max(0, i + c - 1))];
    sum += wy[r] * across;
  }
  return sum;
}

/** The weights a blurred mask gives the image pixels with the given indices (y × width + x). */
export function maskValues(mask, indices, imageWidth) {
  const out = new Float32Array(indices.length);
  for (let n = 0; n < indices.length; n++) {
    const x = indices[n] % imageWidth;
    out[n] = maskAt(mask, x, (indices[n] - x) / imageWidth);
  }
  return out;
}

/** The weights a blurred mask gives `rows` whole rows of the image, starting at row `first`. */
export function maskRows(mask, imageWidth, first, rows) {
  const { data, width, height, cell } = mask;
  if (cell === 1) return data.slice(first * width, (first + rows) * width);
  const out = new Float32Array(imageWidth * rows);
  // Each row of the mask is spread across the image's width once and kept while in use.
  const columns = new Int32Array(imageWidth * 4);
  const weights = new Float64Array(imageWidth * 4);
  for (let x = 0; x < imageWidth; x++) {
    const u = (x + 0.5) / cell - 0.5;
    const i = Math.floor(u);
    splineWeights(u - i, wx);
    for (let c = 0; c < 4; c++) {
      columns[x * 4 + c] = Math.min(width - 1, Math.max(0, i + c - 1));
      weights[x * 4 + c] = wx[c];
    }
  }
  const spread = new Map(); // row of the mask → its values across the image's width
  const across = (row) => {
    let line = spread.get(row);
    if (!line) {
      line = new Float64Array(imageWidth);
      const start = row * width;
      for (let x = 0, o = 0; x < imageWidth; x++, o += 4) {
        line[x] = weights[o] * data[start + columns[o]] + weights[o + 1] * data[start + columns[o + 1]]
          + weights[o + 2] * data[start + columns[o + 2]] + weights[o + 3] * data[start + columns[o + 3]];
      }
      spread.set(row, line);
      if (spread.size > 8) spread.delete(spread.keys().next().value);
    }
    return line;
  };
  for (let y = 0; y < rows; y++) {
    const v = (first + y + 0.5) / cell - 0.5;
    const j = Math.floor(v);
    splineWeights(v - j, wy);
    const lines = [0, 1, 2, 3].map((r) => across(Math.min(height - 1, Math.max(0, j + r - 1))));
    const o = y * imageWidth;
    for (let x = 0; x < imageWidth; x++) {
      out[o + x] = wy[0] * lines[0][x] + wy[1] * lines[1][x] + wy[2] * lines[2][x] + wy[3] * lines[3][x];
    }
  }
  return out;
}

// --- GLSL -----------------------------------------------------------------------

/**
 * GLSL twin of `selection`. Expects, for mask number `index`:
 *   uniform vec4 uMaskRange[]     a, b, c, d
 *   uniform vec3 uMaskWeights[]   luminance weights (1, 0, 0 for a mono image)
 *   uniform vec4 uMaskHue[]       centre, half, soft, saturation
 *   uniform ivec4 uMaskOptions[]  x: limited to hues; y: inverted
 */
export const GLSL_SELECT = `
float maskSelect(vec3 rgb, int index) {
  vec4 range = uMaskRange[index];
  rgb = clamp(rgb, 0.0, 1.0);
  float level = dot(rgb, uMaskWeights[index]);
  float m = level >= range.y ? 1.0 : level <= range.x ? 0.0 : (level - range.x) / (range.y - range.x);
  if (level > range.z) m *= level >= range.w ? 0.0 : (range.w - level) / (range.w - range.z);
  if (uMaskOptions[index].x != 0 && m > 0.0) {
    vec4 hue = uMaskHue[index];
    float top = max(rgb.r, max(rgb.g, rgb.b));
    float spread = top - min(rgb.r, min(rgb.g, rgb.b));
    if (spread > 0.0) {
      float h = top == rgb.r ? (rgb.g - rgb.b) / spread
        : top == rgb.g ? (rgb.b - rgb.r) / spread + 2.0 : (rgb.r - rgb.g) / spread + 4.0;
      h = mod(h * 60.0 + 360.0, 360.0);
      float away = abs(mod(h - hue.x + 540.0, 360.0) - 180.0);
      m *= away <= hue.y ? 1.0 : away >= hue.y + hue.z ? 0.0 : 1.0 - (away - hue.y) / hue.z;
      if (hue.w > 0.0) m *= min(1.0, spread / top / hue.w);
    } else {
      m = 0.0;
    }
  }
  return uMaskOptions[index].y != 0 ? 1.0 - m : m;
}
`;

/**
 * GLSL twin of `combineInto` for one pixel: the weight in force after a mask that gives the
 * pixel `w`, combined in the way `how` (its place in MASK_COMBINE) with the weight `m` of
 * the mask above, if `masked` says that there is one.
 */
export const GLSL_COMBINE = `
float maskCombine(int how, bool masked, float m, float w) {
  if (how == ${MASK_COMBINE.indexOf('subtract')}) return masked ? min(m, 1.0 - w) : 1.0 - w;
  if (!masked) return w;
  if (how == ${MASK_COMBINE.indexOf('add')}) return max(m, w);
  if (how == ${MASK_COMBINE.indexOf('intersect')}) return min(m, w);
  return w;
}
`;

/**
 * GLSL twin of `maskAt` for a mask smaller than the image: the value at position `u`, in
 * the mask's own pixels. Expects `float maskFetch(int slot, ivec2 p)` and
 * `uniform ivec2 uMaskSize[]`.
 */
export const GLSL_SPLINE = `
vec4 splineWeights(float t) {
  float t2 = t * t;
  float t3 = t2 * t;
  float s = 1.0 - t;
  return vec4(s * s * s, 3.0 * t3 - 6.0 * t2 + 4.0, -3.0 * t3 + 3.0 * t2 + 3.0 * t + 1.0, t3) / 6.0;
}

float maskSpline(int slot, vec2 u) {
  ivec2 top = uMaskSize[slot] - 1;
  vec2 base = floor(u);
  ivec2 corner = ivec2(base) - 1;
  vec4 wx = splineWeights(u.x - base.x);
  vec4 wy = splineWeights(u.y - base.y);
  float sum = 0.0;
  for (int r = 0; r < 4; r++) {
    int y = clamp(corner.y + r, 0, top.y);
    float across = 0.0;
    for (int c = 0; c < 4; c++) across += wx[c] * maskFetch(slot, ivec2(clamp(corner.x + c, 0, top.x), y));
    sum += wy[r] * across;
  }
  return sum;
}
`;
