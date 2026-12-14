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

export const MANTISSA_BITS = 12;
export const BINADES = 24;
export const CELLS_PER_BINADE = 1 << MANTISSA_BITS;
export const CELL_COUNT = BINADES * CELLS_PER_BINADE;
export const NODE_COUNT = CELL_COUNT + 1;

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
export const TABLE_WIDTH_BITS = 9;
export const TABLE_WIDTH = 1 << TABLE_WIDTH_BITS;
export const TABLE_ROWS = Math.ceil(NODE_COUNT / TABLE_WIDTH);
export const TABLE_HEIGHT = 2 * TABLE_ROWS;
export const TABLE_BLOCK = TABLE_WIDTH * TABLE_ROWS; // texels per block

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** Input value at node i (0 … CELL_COUNT). */
export function nodeValue(i) {
  // In float32, 1 + OFFSET rounds to 1, so the last node stands for x = 1.
  if (i >= CELL_COUNT) return 1;
  const binade = Math.floor(i / CELLS_PER_BINADE);
  return 2 ** (binade - BINADES) * (1 + (i % CELLS_PER_BINADE) / CELLS_PER_BINADE) - OFFSET;
}

/** Position of x in node units: the cell number plus the fraction within the cell. */
export function locate(x) {
  f32[0] = (x < 0 ? 0 : x > 1 ? 1 : x) + OFFSET;
  const bits = u32[0];
  const cell = (bits >>> SHIFT) - BASE;
  if (cell >= CELL_COUNT) return CELL_COUNT;
  return cell + (bits & FRACTION_MASK) * FRACTION_SCALE;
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
 */
export function cellCurvature(values, out = new Float64Array(CELL_COUNT)) {
  const x = nodeValues();
  // Second derivative at interior node i, allowing for unequal spacing at binade joins.
  const second = (i) => {
    const h0 = x[i] - x[i - 1];
    const h1 = x[i + 1] - x[i];
    return (2 * ((values[i + 1] - values[i]) / h1 - (values[i] - values[i - 1]) / h0)) / (h0 + h1);
  };
  let left = second(1); // stands in for node 0, which has no left neighbour
  for (let cell = 0; cell < CELL_COUNT; cell++) {
    const right = cell + 1 < CELL_COUNT ? second(cell + 1) : left;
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
 * histogram is derived. Returns one Uint32Array(CELL_COUNT) per channel.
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
        histogram[cell < CELL_COUNT ? cell : CELL_COUNT - 1]++;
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
const uint DOMAIN_CELLS = ${CELL_COUNT}u;
const float DOMAIN_OFFSET = ${OFFSET.toExponential(12)};

// The cell containing x, and the fraction of the way through it.
uint locate(float x, out float fraction) {
  float t = clamp(x, 0.0, 1.0) + DOMAIN_OFFSET;
  uint bits = floatBitsToUint(t);
  uint cell = (bits >> DOMAIN_SHIFT) - DOMAIN_BASE;
  if (cell >= DOMAIN_CELLS) {
    fraction = 1.0;
    return DOMAIN_CELLS - 1u;
  }
  fraction = float(bits & ${FRACTION_MASK}u) * ${FRACTION_SCALE.toExponential(12)};
  return cell;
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
