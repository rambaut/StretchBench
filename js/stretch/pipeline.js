// Evaluates the stack of stretch layers for display: the tables the GPU interpolates per
// pixel, and the histograms and statistics shown in the panel. (apply.js defines exactly
// what a stack does; this reproduces it in a form that is quick to update.)
//
// Per-channel layers are functions of one variable, so a run of them is composed in 64-bit
// float on the nodes of the sampling domain (see domain.js) into one curve per channel.
// Because every pixel's journey through such a run is known from the cell it started in,
// the histogram entering any layer is the run's starting histogram pushed forward through
// the node values, with no need to revisit the pixels.
//
// A luminance layer or a mix (see apply.js) couples the channels, so it ends a run. What it
// does to the image's distribution is found from a fixed sample of pixels, which are
// carried through it and then counted into the domain's cells to give the starting
// histogram of the next run.
//
// The state of the data at any point in the stack is therefore { dist, values }: the
// distribution at the start of the current run and the node values of the run so far. A
// distribution is a count per domain cell for each channel, the list of occupied cells,
// and the number of pixels sitting exactly at 0 and at 1.
//
// A mask layer (see mask.js) changes nothing, but adds to the state the weight that each
// sampled pixel has in the mask. While there is one, every layer is followed through the
// samples, since what it does to a pixel depends on the pixel's weight. The weights of a
// blurred mask depend on the rest of the picture and are asked of `masks`, which is the
// viewer: it builds such masks on the GPU.
//
// A layer clips what it gives either to [0, 1] or, softly, only to the ends of the domain
// (see apply.js). The state says how far the data may reach as a result: `bounds`, the
// least and greatest that any pixel can be, and `span`, the nodes between which the run's
// node values are worked out. After hard layers that is [0, 1] and the nodes ZERO to ONE,
// so only a stack with soft layers pays for the rest of the domain.

import {
  CELL_COUNT, LIMIT, NODE_COUNT, ONE, TABLE_BLOCK, TABLE_WIDTH, TABLE_HEIGHT, ZERO, cellCurvature, cellOf,
  locate, nodeValues,
} from './domain.js';
import { isBlurredMask, layerOp } from './apply.js';
import { HUE_BINS, MASK_COMBINE, combineInto, hueBin, selectInto, wholeEffect } from './mask.js';

/**
 * Pixels sampled to follow the distribution through luminance and mix layers. Each such
 * layer costs about 70 ns per sample on every update that reaches it, and the histograms
 * after it are as smooth as the sample is large.
 */
export const SAMPLE_COUNT = 1 << 16;
/** The most stages a program may have (the size of the shader's loop). */
export const MAX_STAGES = 32;
/** The most mix stages among them (the size of the shader's matrix arrays). */
export const MAX_MIX_STAGES = 8;
/** The most mask stages among them, and the most of those that are blurred (one texture each). */
export const MAX_MASK_STAGES = 8;
export const MAX_MASK_TEXTURES = 4;
export const STAGE_CHANNELS = 0;
export const STAGE_LUMINANCE = 1;
export const STAGE_MIX = 2;
export const STAGE_MASK = 3;

const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0); // also maps NaN to 0
/** Clamp to the ends of the domain: all the clipping that a soft layer does. Maps NaN to 0. */
const limit = (v) => (v > -LIMIT ? (v < LIMIT ? v : LIMIT) : v <= -LIMIT ? -LIMIT : 0);

/** The nodes, first and last, between which every value from `lo` to `hi` is placed. */
function spanOf([lo, hi]) {
  let from = Math.floor(locate(lo));
  // A value at the very top is counted in the cell above its node, except 1 (see cellOf).
  let to = hi === 1 ? ONE : Math.min(CELL_COUNT, Math.floor(locate(hi)) + 1);
  if (to - from < 2) {
    to = Math.min(CELL_COUNT, from + 2);
    from = Math.min(from, to - 2);
  }
  return [from, to];
}

// Where the data can be after a layer that clips hard, and after one that clips softly.
const UNIT = [0, 1];
const FULL = [-LIMIT, LIMIT];
const UNIT_SPAN = spanOf(UNIT);
const FULL_SPAN = spanOf(FULL);

/**
 * Put node values through a layer's curve, clipping as the layer does, for the nodes of
 * `span`. The rest of `output` is left as it was: nothing looks there.
 */
function applyLayer(fn, input, output, soft, [from, to]) {
  if (soft) for (let i = from; i <= to; i++) output[i] = limit(fn(input[i]));
  else for (let i = from; i <= to; i++) output[i] = clamp01(fn(input[i]));
  return output;
}

/** The least and greatest of the node values of some channels over a span. */
function rangeOf(values, [from, to]) {
  let lo = Infinity;
  let hi = -Infinity;
  values.forEach((channel, c) => {
    if (values.indexOf(channel) < c) return;
    for (let i = from; i <= to; i++) {
      const v = channel[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  });
  return [lo, hi];
}

const cellScratch = new Uint32Array(CELL_COUNT);

/** Indices of the non-empty cells of a histogram, in order. */
function occupiedCells(counts) {
  let length = 0;
  for (let cell = 0; cell < CELL_COUNT; cell++) if (counts[cell] > 0) cellScratch[length++] = cell;
  return cellScratch.slice(0, length);
}

/** Value of a function sampled at the nodes, at a position given in node units. */
function valueAt(values, position) {
  if (position >= CELL_COUNT) return values[CELL_COUNT];
  const cell = position | 0;
  const a = values[cell];
  return a + (values[cell + 1] - a) * (position - cell);
}

/** Spread each occupied cell's count over the span of values it maps to. */
function pushForward(values, counts, occupied, lo, hi, bins) {
  const out = new Float64Array(bins);
  const scale = bins / (hi - lo);
  for (let j = 0; j < occupied.length; j++) {
    const cell = occupied[j];
    const count = counts[cell];
    let a = values[cell];
    let b = values[cell + 1];
    if (a > b) [a, b] = [b, a];
    if (b < lo || a > hi) continue;
    const from = (a - lo) * scale;
    const to = (b - lo) * scale;
    if (to - from < 1e-6) {
      // Narrower than a bin by far (for instance clipped to a single value).
      out[Math.min(bins - 1, Math.max(0, Math.floor((from + to) / 2)))] += count;
      continue;
    }
    const density = count / (to - from);
    const start = Math.max(from, 0);
    const end = Math.min(to, bins);
    let bin = Math.floor(start);
    const last = Math.min(bins - 1, Math.floor(end));
    if (bin === last) {
      out[bin] += density * (end - start);
      continue;
    }
    out[bin] += density * (bin + 1 - start);
    for (bin++; bin < last; bin++) out[bin] += density;
    out[last] += density * (end - last);
  }
  return out;
}

/** Order statistics of a pushed-forward distribution. */
function summarise(values, counts, occupied, total) {
  // Each occupied cell is a segment [a, b] holding `count` pixels.
  let segments = [];
  let monotone = true;
  let previousEnd = -Infinity;
  for (let j = 0; j < occupied.length; j++) {
    const cell = occupied[j];
    const a = values[cell];
    const b = values[cell + 1];
    if (a > b || a < previousEnd) monotone = false;
    previousEnd = b;
    segments.push({ a, b, count: counts[cell] });
  }
  if (!monotone) {
    // A non-monotone curve folds the distribution; fall back to point masses in value order.
    segments = segments
      .map(({ a, b, count }) => ({ a: (a + b) / 2, b: (a + b) / 2, count }))
      .sort((p, q) => p.a - q.a);
  }
  const n = segments.length;
  const starts = new Float64Array(n);
  const before = new Float64Array(n + 1); // pixels in the segments preceding each one
  for (let i = 0; i < n; i++) {
    starts[i] = segments[i].a;
    before[i + 1] = before[i] + segments[i].count;
  }

  const quantile = (q) => {
    const target = q * total;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const middle = (lo + hi) >> 1;
      if (before[middle + 1] >= target) hi = middle;
      else lo = middle + 1;
    }
    const { a, b, count } = segments[lo];
    return a + (b - a) * Math.min(1, Math.max(0, (target - before[lo]) / count));
  };
  /** Pixels with a value below x. */
  const below = (x) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const middle = (lo + hi) >> 1;
      if (starts[middle] <= x) lo = middle + 1;
      else hi = middle;
    }
    if (lo === 0) return 0;
    const { a, b, count } = segments[lo - 1];
    return before[lo - 1] + count * (b > a ? Math.min(1, (x - a) / (b - a)) : 1);
  };

  const min = segments[0].a;
  const max = segments[n - 1].b;
  const median = quantile(0.5);
  // MAD: the half-width of the interval about the median that holds half the pixels.
  let lo = 0;
  let hi = Math.max(median - min, max - median);
  for (let i = 0; i < 60; i++) {
    const d = (lo + hi) / 2;
    if (below(median + d) - below(median - d) < total / 2) lo = d;
    else hi = d;
  }
  return {
    min, max, median, mad: (lo + hi) / 2, low: quantile(0.0005), high: quantile(0.9995),
  };
}

/**
 * A sample of the image's pixels: one from each of `count` equal runs of the image, at a
 * scrambled place within its run so that the samples do not line up in columns. Returns
 * their values per channel and which pixels they are.
 */
function takeSamples(image, count) {
  const pixels = image.width * image.height;
  const n = Math.min(count, pixels);
  const samples = Array.from({ length: image.channels }, () => new Float64Array(n));
  const indices = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const start = Math.floor((i * pixels) / n);
    const length = Math.max(1, Math.floor(((i + 1) * pixels) / n) - start);
    const index = indices[i] = start + ((Math.imul(i, 0x9e3779b1) >>> 0) % length);
    for (let c = 0; c < image.channels; c++) samples[c][i] = clamp01(image.data[c * pixels + index]);
  }
  return { samples, indices };
}

export class Pipeline {
  constructor() {
    this.channels = 0;
    this.total = 0;
    this.stats = []; // exact statistics of the image, per channel
    this.nodes = nodeValues();
    this.initial = null; // the state of the data entering the first layer
    this.stages = []; // per layer: { id, kind, after, soft?, lum?, mix?, solo?, mask? }
    this.buffers = new Map(); // layer id → arrays reused between updates
    this.maxStages = MAX_STAGES; // the viewer may lower this to what its GPU can hold
    this.gpuStages = []; // what was last put in each table: { key, source }, by position
    /**
     * Where the weights of blurred masks come from: { build({ id, index, layers, op,
     * program, indices }) → weights | null }. It is given the mask's layer and operation,
     * `program()` for the stack down to and including that layer, and the image pixels
     * whose weights are wanted, and returns null if it cannot build the mask.
     */
    this.masks = null;
    this.tables = []; // one table per program stage, reused between updates
    this.curvature = new Float64Array(CELL_COUNT); // scratch
  }

  /** Start on a new image: { width, height, channels, data, histograms, stats }. */
  setImage(image) {
    this.channels = image.channels;
    this.total = image.width * image.height;
    this.stats = image.stats;
    this.initial = {
      values: image.histograms.map(() => this.nodes),
      dist: {
        counts: image.histograms,
        occupied: image.histograms.map(occupiedCells),
        zeros: image.stats.map((stats) => stats.zeros ?? 0),
        ones: image.stats.map((stats) => stats.ones ?? 0),
      },
      samples: null,
      positions: null,
      mask: null,
      summaries: [],
      bounds: UNIT,
      span: UNIT_SPAN,
    };
    const { samples, indices } = takeSamples(image, SAMPLE_COUNT);
    this.initial.samples = samples;
    this.initial.positions = samples.map((plane) => plane.map(locate));
    this.indices = indices; // the image pixels that the samples are
    this.stages = [];
    this.buffers.clear();
    this.gpuStages = [];
  }

  /**
   * Recompute the layers from index `from` onward; earlier layers are unchanged.
   * `prepare(k)`, if given, is called before layer k is evaluated, when the layers above
   * it are up to date: the moment for a layer to measure its input.
   */
  update(layers, from = 0, prepare = null) {
    const start = Math.min(from, this.stages.length);
    for (let k = start; k < layers.length; k++) {
      prepare?.(k);
      const layer = layers[k];
      const before = this.stateBefore(k);
      const op = layer.enabled ? layerOp(layer, this.channels) : null;
      if (!op) {
        // A layer that is switched off, or has nothing to do, passes its input through.
        this.stages[k] = { id: layer.id, kind: 'identity', after: before };
      } else if (op.kind === 'mask') {
        this.maskStage(layer, op, before, k, layers);
      } else if (op.kind === 'luminance') {
        this.stages[k] = this.luminanceStage(layer, op, before);
      } else if (op.kind === 'mix') {
        this.stages[k] = this.mixStage(layer, op, before);
      } else if (before.mask) {
        this.stages[k] = this.soloStage(layer, op, before);
      } else {
        this.stages[k] = this.channelsStage(layer, op, before);
      }
    }
    this.stages.length = layers.length;
    if (this.buffers.size > layers.length) {
      const live = new Set(layers.map((layer) => layer.id));
      for (const id of this.buffers.keys()) if (!live.has(id)) this.buffers.delete(id);
    }
  }

  buffersFor(layer) {
    let buffers = this.buffers.get(layer.id);
    if (!buffers) this.buffers.set(layer.id, buffers = { values: [] });
    return buffers;
  }

  channelsStage(layer, op, before) {
    const buffers = this.buffersFor(layer);
    const previous = before.values;
    const values = [];
    for (let c = 0; c < this.channels; c++) {
      // Channels that arrive identical and go through the same curve leave identical.
      let twin = 0;
      while (twin < c && (previous[twin] !== previous[c] || op.fns[twin] !== op.fns[c])) twin++;
      if (twin < c) {
        values[c] = values[twin];
      } else {
        values[c] = applyLayer(
          op.fns[c], previous[c], buffers.values[c] ??= new Float64Array(NODE_COUNT), op.soft, before.span);
      }
    }
    // How far a soft layer lets the data go is how far the next stage's table has to reach.
    const bounds = op.soft ? rangeOf(values, before.span) : UNIT;
    return { id: layer.id, kind: 'channels', soft: !!op.soft, after: { ...before, values, bounds, summaries: [] } };
  }

  /**
   * A per-channel layer under a mask cannot join a run: what it does to a pixel depends on
   * the pixel's weight. The sampled pixels are brought up to date, put through the layer's
   * curves (read from their node values) as far as their weights say, and counted.
   */
  soloStage(layer, op, before) {
    const n = before.samples[0].length;
    const all = Array.from({ length: this.channels }, (_, c) => c);
    const buffers = this.buffersFor(layer);
    const solo = buffers.solo ??= {
      values: all.map(() => new Float64Array(NODE_COUNT)),
      samples: all.map(() => new Float64Array(n)),
      positions: all.map(() => new Float64Array(n)),
      dist: all.map(() => new Float64Array(CELL_COUNT)),
    };
    const { mask } = before;
    const soft = !!op.soft;
    const clip = soft ? limit : clamp01;
    const span = spanOf(before.bounds); // the curves are entered with the pixels as they arrive
    const weight = this.total / n;
    const curves = [];
    const zeros = [];
    const ones = [];
    for (const c of all) {
      const twin = op.fns.indexOf(op.fns[c]);
      const curve = curves[c] = twin < c ? curves[twin] : applyLayer(op.fns[c], this.nodes, solo.values[c], soft, span);
      const values = before.values[c];
      const untouched = values === this.nodes;
      const samples = before.samples[c];
      const positions = before.positions[c];
      const out = solo.samples[c];
      const outPositions = solo.positions[c];
      const counts = solo.dist[c];
      counts.fill(0);
      let zero = 0;
      let one = 0;
      for (let i = 0; i < n; i++) {
        const x = untouched ? samples[i] : valueAt(values, positions[i]);
        const m = mask[i];
        let y;
        if (m > 0) {
          const full = valueAt(curve, untouched ? positions[i] : locate(x));
          y = m >= 1 ? full : clip(x + m * (full - x));
        } else {
          y = clip(x);
        }
        out[i] = y;
        const position = outPositions[i] = locate(y);
        counts[cellOf(position)] += weight;
        if (y === 0) zero += weight;
        else if (y === 1) one += weight;
      }
      zeros[c] = zero;
      ones[c] = one;
    }
    return {
      id: layer.id,
      kind: 'solo',
      solo: { values: curves, span, soft },
      after: {
        values: all.map(() => this.nodes),
        dist: { counts: solo.dist, occupied: solo.dist.map(occupiedCells), zeros, ones },
        samples: solo.samples,
        positions: solo.positions,
        mask,
        summaries: [],
        bounds: soft ? FULL : UNIT,
        span: soft ? FULL_SPAN : UNIT_SPAN,
      },
    };
  }

  /**
   * A mask layer leaves the data as it is and sets the weights that the layers after it
   * are applied with: its own, or what its own and those of the mask above come to if the
   * layer is combined with it (see mask.js), and none if that is everything. The sampled
   * pixels are brought up to date, and clamped to [0, 1] as a mask sees them (see
   * mask.js), to find their selection and to count what the layer's card shows: the
   * luminance that the level range is compared with, and the hues present. A blurred mask
   * is then built by `masks`, which gives back the samples' weights in it; without that,
   * the selection stands in unblurred. Only MAX_MASK_TEXTURES blurred masks are built at
   * once: the ones nearest the top of the stack.
   *
   * An Unmask layer (a `bare` mask) has no card to count anything for: it only puts an
   * end to the weights.
   */
  maskStage(layer, op, before, k, layers) {
    if (op.bare) {
      return this.stages[k] = {
        id: layer.id,
        kind: 'mask',
        lum: null,
        mask: { op, hues: null, coverage: 1, built: null, crowded: false },
        after: { ...before, mask: null },
      };
    }
    const n = before.samples[0].length;
    const colour = this.channels === 3;
    const buffers = this.buffersFor(layer);
    const scratch = buffers.mask ??= {
      samples: before.samples.map(() => new Float64Array(n)),
      selected: new Float32Array(n),
      counts: new Float64Array(CELL_COUNT),
      hues: new Float64Array(HUE_BINS),
    };
    before.samples.forEach((samples, c) => {
      const values = before.values[c];
      const positions = before.positions[c];
      const out = scratch.samples[c];
      if (values === this.nodes) for (let i = 0; i < n; i++) out[i] = clamp01(samples[i]);
      else for (let i = 0; i < n; i++) out[i] = clamp01(valueAt(values, positions[i]));
    });
    const weight = this.total / n;
    let lum = null;
    if (colour) {
      const [wr, wg, wb] = op.weights;
      const [r, g, b] = scratch.samples;
      scratch.counts.fill(0);
      scratch.hues.fill(0);
      for (let i = 0; i < n; i++) {
        const position = locate(wr * r[i] + wg * g[i] + wb * b[i]);
        scratch.counts[cellOf(position)] += weight;
        // Hues are counted by how colourful the pixel is, so that noise about grey counts for little.
        const bin = hueBin(r[i], g[i], b[i]);
        if (bin >= 0) scratch.hues[bin] += Math.max(r[i], g[i], b[i]) - Math.min(r[i], g[i], b[i]);
      }
      lum = { values: this.nodes, weights: op.weights, counts: scratch.counts, occupied: occupiedCells(scratch.counts), summary: null };
    }
    const stage = this.stages[k] = {
      id: layer.id,
      kind: 'mask',
      lum,
      mask: { op, hues: colour ? scratch.hues : null, coverage: 1, built: null, crowded: false },
      after: { ...before, mask: null },
    };
    const whole = wholeEffect(op);
    if (whole === 'none') return stage;
    if (whole === 'same') {
      // Everything, intersected with the mask above, is the mask above.
      const held = before.mask;
      let sum = held ? 0 : n;
      if (held) for (let i = 0; i < n; i++) sum += held[i];
      stage.mask.coverage = sum / n;
      stage.after.mask = held;
      return stage;
    }

    let weights = selectInto(op, scratch.samples, n, scratch.selected);
    if (isBlurredMask(op)) {
      let held = 0;
      for (let j = 0; j < k; j++) if (this.stages[j].kind === 'mask' && this.stages[j].mask.built) held++;
      stage.mask.crowded = held >= MAX_MASK_TEXTURES;
      const built = stage.mask.crowded ? null : this.masks?.build({
        id: layer.id, index: k, layers, op, program: () => this.program(k + 1), indices: this.indices,
      }) ?? null;
      stage.mask.built = !!built;
      if (built) weights = built;
    }
    // Those are the layer's own weights. Joined to a mask above, they make another.
    if (op.combine !== 'new' && (before.mask || op.combine === 'subtract')) {
      weights = combineInto(op.combine, before.mask, weights, n, scratch.combined ??= new Float32Array(n));
    }
    let sum = 0;
    for (let i = 0; i < n; i++) sum += weights[i];
    stage.mask.coverage = sum / n;
    stage.after.mask = weights;
    return stage;
  }

  /**
   * A luminance layer ends the run of per-channel layers before it. The sampled pixels are
   * brought up to date through that run, carried through this layer as apply.js does it
   * (with the curve read from its node values, which is quicker and plenty for a
   * histogram), and counted to give the distribution that the next run starts from.
   */
  luminanceStage(layer, op, before) {
    const { fn, weights } = op;
    const [wr, wg, wb] = weights;
    const n = before.samples[0].length;
    const buffers = this.buffersFor(layer);
    const lum = buffers.lum ??= {
      values: new Float64Array(NODE_COUNT),
      counts: new Float64Array(CELL_COUNT),
      samples: [0, 1, 2].map(() => new Float64Array(n)),
      positions: [0, 1, 2].map(() => new Float64Array(n)),
      dist: [0, 1, 2].map(() => new Float64Array(CELL_COUNT)),
    };
    const soft = !!op.soft;
    const clip = soft ? limit : clamp01;
    const span = spanOf(before.bounds); // a pixel's luminance lies within what its channels do
    const curve = applyLayer(fn, this.nodes, lum.values, soft, span);
    const weight = this.total / n; // image pixels that each sample stands for
    lum.counts.fill(0);
    for (const counts of lum.dist) counts.fill(0);
    const zeros = [0, 0, 0];
    const ones = [0, 0, 0];

    const [valuesR, valuesG, valuesB] = before.values;
    const [positionsR, positionsG, positionsB] = before.positions;
    const [samplesR, samplesG, samplesB] = before.samples;
    const untouched = before.values.map((values) => values === this.nodes);
    const [outR, outG, outB] = lum.samples;
    const [outPositionsR, outPositionsG, outPositionsB] = lum.positions;
    const [countsR, countsG, countsB] = lum.dist;
    const { mask } = before;
    for (let i = 0; i < n; i++) {
      let r = untouched[0] ? samplesR[i] : valueAt(valuesR, positionsR[i]);
      let g = untouched[1] ? samplesG[i] : valueAt(valuesG, positionsG[i]);
      let b = untouched[2] ? samplesB[i] : valueAt(valuesB, positionsB[i]);
      const r0 = r;
      const g0 = g;
      const b0 = b;
      const luminance = wr * r + wg * g + wb * b;
      const position = locate(luminance);
      lum.counts[cellOf(position)] += weight;
      const target = valueAt(curve, position);
      if (luminance > 0) {
        const scale = target / luminance;
        // A soft layer scales the pixel whatever that does to its brightest channel.
        const peak = soft ? 0 : Math.max(r, g, b);
        if (peak * scale > 1) {
          r /= peak;
          g /= peak;
          b /= peak;
        } else {
          r *= scale;
          g *= scale;
          b *= scale;
        }
      } else {
        r = g = b = target;
      }
      r = clip(r);
      g = clip(g);
      b = clip(b);
      if (mask && mask[i] < 1) {
        // Through a mask the pixel goes only part of the way.
        const m = mask[i];
        r = clip(m > 0 ? r0 + m * (r - r0) : r0);
        g = clip(m > 0 ? g0 + m * (g - g0) : g0);
        b = clip(m > 0 ? b0 + m * (b - b0) : b0);
      }
      outR[i] = r;
      outG[i] = g;
      outB[i] = b;
      const pr = outPositionsR[i] = locate(r);
      const pg = outPositionsG[i] = locate(g);
      const pb = outPositionsB[i] = locate(b);
      countsR[cellOf(pr)] += weight;
      countsG[cellOf(pg)] += weight;
      countsB[cellOf(pb)] += weight;
      if (r === 0) zeros[0] += weight;
      else if (r === 1) ones[0] += weight;
      if (g === 0) zeros[1] += weight;
      else if (g === 1) ones[1] += weight;
      if (b === 0) zeros[2] += weight;
      else if (b === 1) ones[2] += weight;
    }

    return {
      id: layer.id,
      kind: 'luminance',
      lum: {
        values: curve,
        weights,
        span,
        soft,
        counts: lum.counts,
        occupied: occupiedCells(lum.counts),
        summary: null,
      },
      after: {
        values: [this.nodes, this.nodes, this.nodes],
        dist: { counts: lum.dist, occupied: lum.dist.map(occupiedCells), zeros, ones },
        samples: lum.samples,
        positions: lum.positions,
        mask,
        summaries: [],
        bounds: soft ? FULL : UNIT,
        span: soft ? FULL_SPAN : UNIT_SPAN,
      },
    };
  }

  /**
   * A mix ends the run before it in the same way. The sampled pixels are turned into the
   * mix's three components, which are counted (the layer's controls show them) and put
   * through its curves, and the pixels they make are counted for the next run.
   */
  mixStage(layer, op, before) {
    const n = before.samples[0].length;
    const buffers = this.buffersFor(layer);
    const mix = buffers.mix ??= {
      values: [0, 1, 2].map(() => new Float64Array(NODE_COUNT)),
      counts: [0, 1, 2].map(() => new Float64Array(CELL_COUNT)),
      samples: [0, 1, 2].map(() => new Float64Array(n)),
      positions: [0, 1, 2].map(() => new Float64Array(n)),
      dist: [0, 1, 2].map(() => new Float64Array(CELL_COUNT)),
    };
    const soft = !!op.soft;
    const clip = soft ? limit : clamp01;
    // A hard mix clamps its components to [0, 1] on their way into the curves.
    const span = soft ? FULL_SPAN : UNIT_SPAN;
    // Components that share a curve share its node values, as channels do.
    const curves = [];
    for (let k = 0; k < 3; k++) {
      const twin = op.fns.indexOf(op.fns[k]);
      curves.push(twin < k ? curves[twin] : applyLayer(op.fns[k], this.nodes, mix.values[k], soft, span));
    }
    const [curve0, curve1, curve2] = curves;
    const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = op.matrixIn;
    const [o0, o1, o2] = op.offsetIn;
    const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = op.matrixOut;
    const [q0, q1, q2] = op.offsetOut;
    const weight = this.total / n;
    for (const counts of mix.counts) counts.fill(0);
    for (const counts of mix.dist) counts.fill(0);
    const zeros = [0, 0, 0];
    const ones = [0, 0, 0];

    const [valuesR, valuesG, valuesB] = before.values;
    const [positionsR, positionsG, positionsB] = before.positions;
    const [samplesR, samplesG, samplesB] = before.samples;
    const untouched = before.values.map((values) => values === this.nodes);
    const [outR, outG, outB] = mix.samples;
    const [outPositionsR, outPositionsG, outPositionsB] = mix.positions;
    const [countsR, countsG, countsB] = mix.dist;
    const [counts0, counts1, counts2] = mix.counts;
    const { mask } = before;
    for (let i = 0; i < n; i++) {
      const pr = untouched[0] ? samplesR[i] : valueAt(valuesR, positionsR[i]);
      const pg = untouched[1] ? samplesG[i] : valueAt(valuesG, positionsG[i]);
      const pb = untouched[2] ? samplesB[i] : valueAt(valuesB, positionsB[i]);
      const p0 = locate(clip(a0 * pr + a1 * pg + a2 * pb + o0));
      const p1 = locate(clip(a3 * pr + a4 * pg + a5 * pb + o1));
      const p2 = locate(clip(a6 * pr + a7 * pg + a8 * pb + o2));
      counts0[cellOf(p0)] += weight;
      counts1[cellOf(p1)] += weight;
      counts2[cellOf(p2)] += weight;
      const c0 = valueAt(curve0, p0);
      const c1 = valueAt(curve1, p1);
      const c2 = valueAt(curve2, p2);
      let r = clip(b0 * c0 + b1 * c1 + b2 * c2 + q0);
      let g = clip(b3 * c0 + b4 * c1 + b5 * c2 + q1);
      let b = clip(b6 * c0 + b7 * c1 + b8 * c2 + q2);
      if (mask && mask[i] < 1) {
        const m = mask[i];
        r = clip(m > 0 ? pr + m * (r - pr) : pr);
        g = clip(m > 0 ? pg + m * (g - pg) : pg);
        b = clip(m > 0 ? pb + m * (b - pb) : pb);
      }
      outR[i] = r;
      outG[i] = g;
      outB[i] = b;
      const xr = outPositionsR[i] = locate(r);
      const xg = outPositionsG[i] = locate(g);
      const xb = outPositionsB[i] = locate(b);
      countsR[cellOf(xr)] += weight;
      countsG[cellOf(xg)] += weight;
      countsB[cellOf(xb)] += weight;
      if (r === 0) zeros[0] += weight;
      else if (r === 1) ones[0] += weight;
      if (g === 0) zeros[1] += weight;
      else if (g === 1) ones[1] += weight;
      if (b === 0) zeros[2] += weight;
      else if (b === 1) ones[2] += weight;
    }

    return {
      id: layer.id,
      kind: 'mix',
      mix: {
        values: curves,
        matrixIn: op.matrixIn,
        offsetIn: op.offsetIn,
        matrixOut: op.matrixOut,
        offsetOut: op.offsetOut,
        span,
        soft,
        counts: mix.counts,
        occupied: [],
        summaries: [],
      },
      after: {
        values: [this.nodes, this.nodes, this.nodes],
        dist: { counts: mix.dist, occupied: mix.dist.map(occupiedCells), zeros, ones },
        samples: mix.samples,
        positions: mix.positions,
        mask,
        summaries: [],
        bounds: soft ? FULL : UNIT,
        span: soft ? FULL_SPAN : UNIT_SPAN,
      },
    };
  }

  /** The state of the data entering layer k. `k = stages.length` gives the final output. */
  stateBefore(k) {
    return k === 0 ? this.initial : this.stages[k - 1].after;
  }

  /** Whether layer k is applied to luminance. */
  isLuminance(k) {
    return this.stages[k]?.kind === 'luminance';
  }

  /** Whether layer k is a mix. */
  isMix(k) {
    return this.stages[k]?.kind === 'mix';
  }

  /** Whether layer k has a luminance of its own to show: a luminance layer's, or a mask's. */
  hasLuminance(k) {
    return !!this.stages[k]?.lum;
  }

  /** Whether layer k is applied through a mask. */
  isMasked(k) {
    return !!this.stateBefore(Math.min(k, this.stages.length)).mask;
  }

  /**
   * What mask layer k found, or null if it is not an applied mask layer: { op, hues,
   * coverage, built, crowded }. `hues` counts the hues entering it (HUE_BINS bins, colour
   * images only), `coverage` is the mean weight of the mask in force after it (its own,
   * or the two combined), and `built` is false if the mask should be blurred but could
   * not be: because there are MAX_MASK_TEXTURES blurred masks above it (`crowded`), or
   * else because the viewer cannot make one.
   */
  maskInfo(k) {
    return this.stages[k]?.kind === 'mask' ? this.stages[k].mask : null;
  }

  // --- For the GPU ----------------------------------------------------------

  /**
   * The stack as a list of stages for the viewer's shader, or null when nothing is applied:
   * { stages: [{ kind, weights, mix, mask, soft, span }], tables, dirtyFrom, truncated, unblurred }.
   * A run of per-channel layers is one STAGE_CHANNELS stage whose table holds a curve per
   * channel, and so is a single such layer under a mask; a luminance layer is a
   * STAGE_LUMINANCE stage with its curve in the table's first channel; a mix is a STAGE_MIX
   * stage with a curve per component and, in `mix`, its matrices and offsets; a mask layer
   * (or an Unmask layer, which is a mask of everything) is a STAGE_MASK stage with no table
   * and, in `mask`, its operation. `soft` says that the stage clips softly (see apply.js;
   * for a run, that its last layer does). `tables` holds one Float32Array per stage (RGBA
   * texels: node values, then cell curvature terms; see domain.js), filled between the
   * nodes of the stage's `span`, which is as far as the stage can be asked, and for one
   * node more either way, where the end values are held.
   * Those before `dirtyFrom` are unchanged since they were last handed over.
   * `truncated` says that the viewer cannot take every stage, and `unblurred` that some
   * mask's blur could not be built: 'crowded' if only for want of room among the
   * MAX_MASK_TEXTURES, 'unable' if the viewer could not make one, and otherwise false.
   *
   * `upTo` stops the program after that many layers. The viewer builds a blurred mask
   * from the program for the layers down to it.
   */
  program(upTo = this.stages.length) {
    const list = [];
    let run = null; // the per-channel stage that the current run will become
    const endRun = () => {
      if (run) list.push(run);
      run = null;
    };
    let unblurred = false;
    for (let k = 0; k < upTo; k++) {
      const stage = this.stages[k];
      if (stage.kind === 'channels') {
        run = {
          key: `${stage.id}:run`, layer: k, kind: STAGE_CHANNELS, values: stage.after.values,
          span: stage.after.span, soft: stage.soft,
        };
      } else if (stage.kind === 'solo') {
        endRun();
        const { values, span, soft } = stage.solo;
        list.push({ key: `${stage.id}:solo`, layer: k, kind: STAGE_CHANNELS, values, span, soft });
      } else if (stage.kind === 'luminance') {
        endRun();
        const { values, weights, span, soft } = stage.lum;
        list.push({ key: `${stage.id}:lum`, layer: k, kind: STAGE_LUMINANCE, values: [values], weights, span, soft });
      } else if (stage.kind === 'mix') {
        endRun();
        const { matrixIn, offsetIn, matrixOut, offsetOut, span, soft } = stage.mix;
        list.push({
          key: `${stage.id}:mix`, layer: k, kind: STAGE_MIX, values: stage.mix.values,
          mix: { matrixIn, offsetIn, matrixOut, offsetOut }, span, soft,
        });
      } else if (stage.kind === 'mask') {
        endRun();
        const { op, built, crowded } = stage.mask;
        if (built === false && unblurred !== 'unable') unblurred = crowded ? 'crowded' : 'unable';
        list.push({
          key: `${stage.id}:mask`, layer: k, kind: STAGE_MASK,
          mask: {
            id: stage.id,
            range: op.range,
            weights: op.weights,
            hue: op.hue,
            invert: op.invert,
            // How it is combined with the mask above (its place in MASK_COMBINE), and what
            // it comes to if that is known without looking at a pixel (see wholeEffect).
            combine: Math.max(0, MASK_COMBINE.indexOf(op.combine)),
            whole: wholeEffect(op),
            // A mask that could not be built is shown as its selection alone.
            sigma: isBlurredMask(op) && built !== false ? op.sigma : 0,
          },
        });
      }
    }
    endRun();
    // Keep what the viewer can hold: so many stages, and so many of each costly kind. A
    // mask whose effect is known without looking at a pixel costs nothing.
    let keep = Math.min(list.length, this.maxStages);
    let mixes = 0;
    let masks = 0;
    let textures = 0;
    for (let position = 0; position < keep; position++) {
      const { kind, mask } = list[position];
      if (kind === STAGE_MIX && ++mixes > MAX_MIX_STAGES) keep = position;
      if (kind === STAGE_MASK && !mask.whole
        && (++masks > MAX_MASK_STAGES || (mask.sigma > 0 && ++textures > MAX_MASK_TEXTURES))) {
        keep = position;
      }
    }
    const truncated = keep < list.length;
    list.length = keep;

    // A table needs filling again if its stage is new there, or its layer has been
    // recomputed since (every recomputation makes a new stage object).
    let dirtyFrom = list.length;
    list.forEach((stage, position) => {
      const source = this.stages[stage.layer];
      const previous = this.gpuStages[position];
      if (previous && previous.key === stage.key && previous.source === source) return;
      dirtyFrom = Math.min(dirtyFrom, position);
      this.gpuStages[position] = { key: stage.key, source };
      if (stage.kind === STAGE_MASK) return;
      this.fillTable(this.tables[position] ??= new Float32Array(TABLE_WIDTH * TABLE_HEIGHT * 4), stage);
    });
    if (upTo === this.stages.length) this.gpuStages.length = list.length;
    if (list.length === 0) return null;
    return {
      stages: list.map(({ kind, weights = [0, 0, 0], mix = null, mask = null, soft = false, span = null }) => (
        { kind, weights, mix, mask, soft, span })),
      tables: this.tables,
      dirtyFrom,
      truncated,
      unblurred,
    };
  }

  fillTable(out, { kind, values, span: [from, to] }) {
    const columns = kind === STAGE_LUMINANCE ? 1 : 3;
    // One node more either way holds the end values, for a pixel that rounding has put a
    // hair outside the span.
    const first = Math.max(0, from - 1);
    const last = Math.min(CELL_COUNT, to + 1);
    const terms = TABLE_BLOCK * 4; // where the curvature terms start
    for (let c = 0; c < columns; c++) {
      const source = values[Math.min(c, values.length - 1)];
      const twin = values.indexOf(source);
      if (twin < c) {
        // Same curve as an earlier channel: copy its column.
        for (let o = first * 4; o <= last * 4; o += 4) {
          out[o + c] = out[o + twin];
          out[terms + o + c] = out[terms + o + twin];
        }
        continue;
      }
      const curvature = cellCurvature(source, this.curvature, from, to);
      for (let i = from, o = from * 4 + c; i <= to; i++, o += 4) out[o] = source[i];
      for (let i = from, o = terms + from * 4 + c; i < to; i++, o += 4) out[o] = curvature[i];
      out[first * 4 + c] = source[from];
      out[last * 4 + c] = source[to];
      out[terms + first * 4 + c] = from > first ? 0 : curvature[from];
      out[terms + to * 4 + c] = 0;
    }
  }

  // --- For the panel --------------------------------------------------------

  /** Histogram of channel c entering layer k, over [lo, hi] in `bins` equal bins. */
  histogram(k, c, lo, hi, bins) {
    const { values, dist } = this.stateBefore(k);
    return pushForward(values[c], dist.counts[c], dist.occupied[c], lo, hi, bins);
  }

  /** { min, max, median, mad, low, high } of channel c entering layer k. */
  summary(k, c) {
    const state = this.stateBefore(k);
    if (!state.summaries[c]) {
      const { values, dist } = state;
      const summary = summarise(values[c], dist.counts[c], dist.occupied[c], this.total);
      if (state.dist === this.initial.dist && values[c] === this.nodes) {
        // Untouched data: use the exact statistics computed when the image was loaded. Its
        // extremes are of the file's samples, which a stack takes clamped to [0, 1].
        const { min, max, median, mad } = this.stats[c];
        Object.assign(summary, { min: clamp01(min), max: clamp01(max), median, mad });
      }
      state.summaries[c] = summary;
    }
    return state.summaries[c];
  }

  /** Histogram of the luminance that luminance layer k works on. */
  luminanceHistogram(k, lo, hi, bins) {
    const { counts, occupied } = this.stages[k].lum;
    return pushForward(this.nodes, counts, occupied, lo, hi, bins);
  }

  /** Summary of the luminance that luminance layer k works on. */
  luminanceSummary(k) {
    const { lum } = this.stages[k];
    return lum.summary ??= summarise(this.nodes, lum.counts, lum.occupied, this.total);
  }

  /** Histogram of component c that mix layer k puts through its curves. */
  mixHistogram(k, c, lo, hi, bins) {
    const { mix } = this.stages[k];
    mix.occupied[c] ??= occupiedCells(mix.counts[c]);
    return pushForward(this.nodes, mix.counts[c], mix.occupied[c], lo, hi, bins);
  }

  /** Summary of component c of mix layer k. */
  mixSummary(k, c) {
    const { mix } = this.stages[k];
    mix.occupied[c] ??= occupiedCells(mix.counts[c]);
    return mix.summaries[c] ??= summarise(this.nodes, mix.counts[c], mix.occupied[c], this.total);
  }

  /**
   * How far the data entering layer k reaches, as a range to show it over: [0, 1], made
   * wider to take in whatever a softly clipped layer above has left outside.
   */
  extent(k) {
    const index = Math.min(k, this.stages.length);
    const { bounds } = this.stateBefore(index);
    if (bounds[0] >= 0 && bounds[1] <= 1) return [0, 1];
    let lo = 0;
    let hi = 1;
    for (let c = 0; c < this.channels; c++) {
      const { min, max } = this.summary(index, c);
      lo = Math.min(lo, min);
      hi = Math.max(hi, max);
    }
    return [Math.max(-LIMIT, lo), Math.min(LIMIT, hi)];
  }

  /**
   * Fractions of channel c's pixels that are black and that are white in the finished
   * picture: at 0 or 1, or beyond them where the last layers clip softly.
   */
  clipping(c) {
    const { values, dist } = this.stateBefore(this.stages.length);
    const counts = dist.counts[c];
    const occupied = dist.occupied[c];
    let black = 0;
    let white = 0;
    let zeroCell = false; // whether the cells that hold the pixels at 0 and at 1 have been counted
    let oneCell = false;
    for (let j = 0; j < occupied.length; j++) {
      const cell = occupied[j];
      if (values[c][cell] <= 0 && values[c][cell + 1] <= 0) {
        black += counts[cell];
        if (cell === ZERO) zeroCell = true;
      } else if (values[c][cell] >= 1 && values[c][cell + 1] >= 1) {
        white += counts[cell];
        if (cell === ONE - 1) oneCell = true;
      }
    }
    // Pixels that entered the run at exactly 0 or 1 and are still there, or beyond.
    if (!zeroCell && values[c][ZERO] <= 0) black += dist.zeros[c];
    if (!oneCell && values[c][ONE] >= 1) white += dist.ones[c];
    return { black: black / this.total, white: white / this.total };
  }
}
