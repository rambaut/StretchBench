// The sampling domain shared by the base histograms, the stretch pipeline and the GPU
// transfer table.
//
// Linear astro data lives in a tiny range near zero, so [0, 1] is sampled with relative
// rather than absolute resolution. A value x is placed by the float32 bit pattern of
//
//     t = x + OFFSET
//
// taking the exponent and the top MANTISSA_BITS of the mantissa as the cell number. Cells
// are therefore uniform within each binade, at most 1/4096 of the value wide, and the
// fraction within a cell is linear in x. For float32 x the sum is exact (OFFSET is a whole
// number of its units in the last place), so placing a pixel loses none of its precision:
// that matters because a stretch can amplify the input by a factor of 10^4 or more. The
// same integer arithmetic runs in JavaScript (`locate`) and in the fragment shader
// (`GLSL_DOMAIN`).
//
// A layer that clips softly (see apply.js) hands on values outside [0, 1], so the domain
// goes further: up to LIMIT in the same way, EXTRA_BINADES more binades, and below 0 as
// the mirror image of what is above it. The nodes are numbered in increasing order of
// value from -LIMIT to LIMIT: node ZERO is 0 and node ONE is 1, and between those two the
// domain is the same as it would be without the rest. (From 1 up float32 has no room for
// OFFSET, which is left out there.)

export const MANTISSA_BITS = 12;
export const BINADES = 24; // of [0, 1]
export const EXTRA_BINADES = 4; // beyond 1
/** The furthest from 0 that a value can be: a softly clipped layer is clipped here. */
export const LIMIT = 2 ** EXTRA_BINADES;
export const CELLS_PER_BINADE = 1 << MANTISSA_BITS;
const UNIT_CELLS = BINADES * CELLS_PER_BINADE; // cells of [0, 1]
const SIDE_CELLS = (BINADES + EXTRA_BINADES) * CELLS_PER_BINADE; // cells of [0, LIMIT]
export const CELL_COUNT = 2 * SIDE_CELLS;
export const NODE_COUNT = CELL_COUNT + 1;
/** The nodes that stand for 0 and for 1. */
export const ZERO = SIDE_CELLS;
export const ONE = ZERO + UNIT_CELLS;

export const OFFSET = 2 ** -BINADES;
export const SHIFT = 23 - MANTISSA_BITS; // float32 mantissa bits below a cell
export const BASE = ((127 - BINADES) << 23) >>> SHIFT; // cell number of t = OFFSET, before rebasing
const FRACTION_MASK = (1 << SHIFT) - 1;
const FRACTION_SCALE = 1 / (1 << SHIFT);

// A transfer table is stored in a 2D texture as two blocks, each TABLE_ROWS high with one
// entry per texel: the value at every node, then the curvature term of every cell. Within a
// cell the curve is  mix(a, b, f) + q * f * (1 - f),  where a and b are the node values at
// its ends, f the fraction through it and q the curvature term. The texture holds one
// table per stage of the stretch (see Pipeline.program), stacked TABLE_HEIGHT rows apart.
export const TABLE_WIDTH_BITS = 10;
export const TABLE_WIDTH = 1 << TABLE_WIDTH_BITS;
export const TABLE_ROWS = Math.ceil(NODE_COUNT / TABLE_WIDTH);
export const TABLE_HEIGHT = 2 * TABLE_ROWS;
export const TABLE_BLOCK = TABLE_WIDTH * TABLE_ROWS; // texels per block

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** Input value at node i (0 … CELL_COUNT). */
export function nodeValue(i) {
  if (i < ZERO) return -nodeValue(2 * ZERO - i);
  const above = i - ZERO;
  const binade = Math.floor(above / CELLS_PER_BINADE);
  const t = 2 ** (binade - BINADES) * (1 + (above % CELLS_PER_BINADE) / CELLS_PER_BINADE);
  // In float32, 1 + OFFSET rounds to 1, so node ONE stands for x = 1.
  return above >= UNIT_CELLS ? t : t - OFFSET;
}

/**
 * Position of x in node units: the cell number plus the fraction within the cell. Values
 * beyond LIMIT either way are placed at the end of the domain.
 */
export function locate(x) {
  const size = x < 0 ? -x : x;
  f32[0] = size >= 1 ? (size < LIMIT ? size : LIMIT) : size + OFFSET;
  const bits = u32[0];
  const cell = (bits >>> SHIFT) - BASE;
  const above = cell >= SIDE_CELLS ? SIDE_CELLS : cell + (bits & FRACTION_MASK) * FRACTION_SCALE;
  return x < 0 ? ZERO - above : ZERO + above;
}

/**
 * The cell that a position is counted in. A value of exactly 1 belongs to the cell below
 * it, with the rest of [0, 1], and one at the end of the domain to the last cell.
 */
export function cellOf(position) {
  if (position === ONE) return ONE - 1;
  return position < CELL_COUNT ? position | 0 : CELL_COUNT - 1;
}

/**
 * Value at x of a function sampled at the nodes, with optional per-cell curvature terms;
 * the CPU twin of the shader lookup.
 */
export function interpolate(values, x, curvature = null) {
  const position = locate(x);
  if (position >= CELL_COUNT) return values[CELL_COUNT];
  const cell = position | 0;
  const f = position - cell;
  const a = values[cell];
  const y = a + (values[cell + 1] - a) * f;
  return curvature ? y + curvature[cell] * f * (1 - f) : y;
}

/**
 * Curvature term of each cell for a function sampled at the nodes, so that interpolation
 * is second-order where the function is smooth. The second derivative is estimated at
 * each end of the cell from neighbouring nodes and the two are averaged, but limited to
 * twice the smaller (and dropped if they disagree in sign), so the term fades out next to
 * a corner such as a clipping point instead of ringing. Capping it at the cell's rise
 * keeps the interpolant monotone.
 *
 * `from` and `to` are the first and last node of the part of the domain that the function
 * is sampled on (at least two cells): only the cells between them are given a term.
 */
export function cellCurvature(values, out = new Float64Array(CELL_COUNT), from = 0, to = CELL_COUNT) {
  const x = nodeValues();
  // Second derivative at interior node i, allowing for unequal spacing at binade joins.
  const second = (i) => {
    const h0 = x[i] - x[i - 1];
    const h1 = x[i + 1] - x[i];
    return (2 * ((values[i + 1] - values[i]) / h1 - (values[i] - values[i - 1]) / h0)) / (h0 + h1);
  };
  let left = second(from + 1); // stands in for the first node, which has no left neighbour
  for (let cell = from; cell < to; cell++) {
    const right = cell + 1 < to ? second(cell + 1) : left;
    let q = 0;
    if (left * right > 0) {
      const h = x[cell + 1] - x[cell];
      const limit = 2 * Math.min(Math.abs(left), Math.abs(right));
      const mean = (left + right) / 2;
      q = -0.5 * h * h * (Math.abs(mean) < limit ? mean : Math.sign(mean) * limit);
      const rise = Math.abs(values[cell + 1] - values[cell]);
      if (q > rise) q = rise;
      else if (q < -rise) q = -rise;
    }
    out[cell] = q;
    left = right;
  }
  return out;
}

let nodes = null;

/** The input values of all nodes (shared; do not modify). */
export function nodeValues() {
  if (!nodes) {
    nodes = new Float64Array(NODE_COUNT);
    for (let i = 0; i < NODE_COUNT; i++) nodes[i] = nodeValue(i);
  }
  return nodes;
}

/**
 * Count the samples falling in each cell: the base histogram from which every later
 * histogram is derived. Returns one Uint32Array(CELL_COUNT) per channel. The samples are
 * taken as clipped to [0, 1], which is how a stack takes them.
 */
export function computeHistograms(data, pixelCount, channels) {
  const CHUNK = 1 << 14;
  const scratch = new Float32Array(CHUNK);
  const bits = new Uint32Array(scratch.buffer);
  const histograms = [];
  for (let c = 0; c < channels; c++) {
    const histogram = new Uint32Array(CELL_COUNT);
    const end = (c + 1) * pixelCount;
    for (let start = c * pixelCount; start < end; start += CHUNK) {
      const n = Math.min(CHUNK, end - start);
      for (let j = 0; j < n; j++) {
        const x = data[start + j];
        scratch[j] = (x < 0 ? 0 : x > 1 ? 1 : x) + OFFSET;
      }
      for (let j = 0; j < n; j++) {
        const cell = (bits[j] >>> SHIFT) - BASE;
        histogram[ZERO + (cell < UNIT_CELLS ? cell : UNIT_CELLS - 1)]++;
      }
    }
    histograms.push(histogram);
  }
  return histograms;
}

/** GLSL twin of `locate`, plus the table lookup. Expects `uniform sampler2D uTransfer`. */
export const GLSL_DOMAIN = `
const uint DOMAIN_SHIFT = ${SHIFT}u;
const uint DOMAIN_BASE = ${BASE}u;
const uint DOMAIN_SIDE = ${SIDE_CELLS}u; // cells either side of 0
const float DOMAIN_OFFSET = ${OFFSET.toExponential(12)};
const float DOMAIN_LIMIT = ${LIMIT.toFixed(1)};

// The cell containing x, and the fraction of the way through it.
uint locate(float x, out float fraction) {
  float size = min(abs(x), DOMAIN_LIMIT);
  uint bits = floatBitsToUint(size >= 1.0 ? size : size + DOMAIN_OFFSET);
  uint cell = (bits >> DOMAIN_SHIFT) - DOMAIN_BASE;
  float f = float(bits & ${FRACTION_MASK}u) * ${FRACTION_SCALE.toExponential(12)};
  if (cell >= DOMAIN_SIDE) {
    cell = DOMAIN_SIDE - 1u;
    f = 1.0;
  }
  // Below 0 the cells are those above it in reverse, each run through backwards.
  if (x < 0.0) {
    fraction = 1.0 - f;
    return DOMAIN_SIDE - 1u - cell;
  }
  fraction = f;
  return DOMAIN_SIDE + cell;
}

// Entry \`index\` of a stage's node-value block (0) or cell-curvature block (1).
vec3 transferEntry(uint index, uint block, int stage) {
  uint row = (index >> ${TABLE_WIDTH_BITS}u) + block * ${TABLE_ROWS}u + uint(stage) * ${TABLE_HEIGHT}u;
  return texelFetch(uTransfer, ivec2(int(index & ${TABLE_WIDTH - 1}u), int(row)), 0).rgb;
}

// Look x up in one channel (0, 1 or 2) of a stage's table.
float transfer(float x, int stage, int channel) {
  float f;
  uint cell = locate(x, f);
  float a = transferEntry(cell, 0u, stage)[channel];
  float b = transferEntry(cell + 1u, 0u, stage)[channel];
  float q = transferEntry(cell, 1u, stage)[channel];
  return mix(a, b, f) + q * f * (1.0 - f);
}
`;
