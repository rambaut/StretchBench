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

import {
  CELL_COUNT, NODE_COUNT, TABLE_BLOCK, TABLE_WIDTH, TABLE_HEIGHT, cellCurvature, locate,
  nodeValues,
} from './domain.js';
import { layerOp } from './apply.js';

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
export const STAGE_CHANNELS = 0;
export const STAGE_LUMINANCE = 1;
export const STAGE_MIX = 2;

const clamp01 = (v) => (v > 0 ? (v < 1 ? v : 1) : 0); // also maps NaN to 0

function applyLayer(fn, input, output) {
  for (let i = 0; i < NODE_COUNT; i++) output[i] = clamp01(fn(input[i]));
  return output;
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
 * scrambled place within its run so that the samples do not line up in columns.
 */
function takeSamples(image, count) {
  const pixels = image.width * image.height;
  const n = Math.min(count, pixels);
  const samples = Array.from({ length: image.channels }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    const start = Math.floor((i * pixels) / n);
    const length = Math.max(1, Math.floor(((i + 1) * pixels) / n) - start);
    const index = start + ((Math.imul(i, 0x9e3779b1) >>> 0) % length);
    for (let c = 0; c < image.channels; c++) samples[c][i] = clamp01(image.data[c * pixels + index]);
  }
  return samples;
}

export class Pipeline {
  constructor() {
    this.channels = 0;
    this.total = 0;
    this.stats = []; // exact statistics of the image, per channel
    this.nodes = nodeValues();
    this.initial = null; // the state of the data entering the first layer
    this.stages = []; // per layer: { id, kind, after, lum?, mix? }
    this.buffers = new Map(); // layer id → arrays reused between updates
    this.maxStages = MAX_STAGES; // the viewer may lower this to what its GPU can hold
    this.dirty = 0; // first layer recomputed since the last program()
    this.gpuStages = []; // the stages of the last program, by position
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
      summaries: [],
    };
    if (image.channels === 3) {
      // Only luminance layers need the samples, and a mono image cannot have one.
      this.initial.samples = takeSamples(image, SAMPLE_COUNT);
      this.initial.positions = this.initial.samples.map((plane) => plane.map(locate));
    }
    this.stages = [];
    this.buffers.clear();
    this.dirty = 0;
    this.gpuStages = [];
  }

  /** Recompute the layers from index `from` onward; earlier layers are unchanged. */
  update(layers, from = 0) {
    const start = Math.min(from, this.stages.length);
    this.dirty = Math.min(this.dirty, start);
    for (let k = start; k < layers.length; k++) {
      const layer = layers[k];
      const before = this.stateBefore(k);
      const op = layer.enabled ? layerOp(layer, this.channels) : null;
      if (!op) {
        // A layer that is switched off, or has nothing to do, passes its input through.
        this.stages[k] = { id: layer.id, kind: 'identity', after: before };
      } else if (op.kind === 'luminance') {
        this.stages[k] = this.luminanceStage(layer, op, before);
      } else if (op.kind === 'mix') {
        this.stages[k] = this.mixStage(layer, op, before);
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
        values[c] = applyLayer(op.fns[c], previous[c], buffers.values[c] ??= new Float64Array(NODE_COUNT));
      }
    }
    return { id: layer.id, kind: 'channels', after: { ...before, values, summaries: [] } };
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
    const curve = applyLayer(fn, this.nodes, lum.values);
    const weight = this.total / n; // image pixels that each sample stands for
    const last = CELL_COUNT - 1;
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
    for (let i = 0; i < n; i++) {
      let r = untouched[0] ? samplesR[i] : valueAt(valuesR, positionsR[i]);
      let g = untouched[1] ? samplesG[i] : valueAt(valuesG, positionsG[i]);
      let b = untouched[2] ? samplesB[i] : valueAt(valuesB, positionsB[i]);
      const luminance = wr * r + wg * g + wb * b;
      const position = locate(luminance);
      lum.counts[position < last ? position | 0 : last] += weight;
      const target = valueAt(curve, position);
      if (luminance > 0) {
        const scale = target / luminance;
        const peak = Math.max(r, g, b);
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
      outR[i] = r;
      outG[i] = g;
      outB[i] = b;
      const pr = outPositionsR[i] = locate(r);
      const pg = outPositionsG[i] = locate(g);
      const pb = outPositionsB[i] = locate(b);
      countsR[pr < last ? pr | 0 : last] += weight;
      countsG[pg < last ? pg | 0 : last] += weight;
      countsB[pb < last ? pb | 0 : last] += weight;
      if (r <= 0) zeros[0] += weight;
      else if (r >= 1) ones[0] += weight;
      if (g <= 0) zeros[1] += weight;
      else if (g >= 1) ones[1] += weight;
      if (b <= 0) zeros[2] += weight;
      else if (b >= 1) ones[2] += weight;
    }

    return {
      id: layer.id,
      kind: 'luminance',
      lum: {
        values: curve,
        weights,
        counts: lum.counts,
        occupied: occupiedCells(lum.counts),
        summary: null,
      },
      after: {
        values: [this.nodes, this.nodes, this.nodes],
        dist: { counts: lum.dist, occupied: lum.dist.map(occupiedCells), zeros, ones },
        samples: lum.samples,
        positions: lum.positions,
        summaries: [],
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
    // Components that share a curve share its node values, as channels do.
    const curves = [];
    for (let k = 0; k < 3; k++) {
      const twin = op.fns.indexOf(op.fns[k]);
      curves.push(twin < k ? curves[twin] : applyLayer(op.fns[k], this.nodes, mix.values[k]));
    }
    const [curve0, curve1, curve2] = curves;
    const [a0, a1, a2, a3, a4, a5, a6, a7, a8] = op.matrixIn;
    const [o0, o1, o2] = op.offsetIn;
    const [b0, b1, b2, b3, b4, b5, b6, b7, b8] = op.matrixOut;
    const [q0, q1, q2] = op.offsetOut;
    const weight = this.total / n;
    const last = CELL_COUNT - 1;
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
    for (let i = 0; i < n; i++) {
      const pr = untouched[0] ? samplesR[i] : valueAt(valuesR, positionsR[i]);
      const pg = untouched[1] ? samplesG[i] : valueAt(valuesG, positionsG[i]);
      const pb = untouched[2] ? samplesB[i] : valueAt(valuesB, positionsB[i]);
      const p0 = locate(clamp01(a0 * pr + a1 * pg + a2 * pb + o0));
      const p1 = locate(clamp01(a3 * pr + a4 * pg + a5 * pb + o1));
      const p2 = locate(clamp01(a6 * pr + a7 * pg + a8 * pb + o2));
      counts0[p0 < last ? p0 | 0 : last] += weight;
      counts1[p1 < last ? p1 | 0 : last] += weight;
      counts2[p2 < last ? p2 | 0 : last] += weight;
      const c0 = valueAt(curve0, p0);
      const c1 = valueAt(curve1, p1);
      const c2 = valueAt(curve2, p2);
      const r = outR[i] = clamp01(b0 * c0 + b1 * c1 + b2 * c2 + q0);
      const g = outG[i] = clamp01(b3 * c0 + b4 * c1 + b5 * c2 + q1);
      const b = outB[i] = clamp01(b6 * c0 + b7 * c1 + b8 * c2 + q2);
      const xr = outPositionsR[i] = locate(r);
      const xg = outPositionsG[i] = locate(g);
      const xb = outPositionsB[i] = locate(b);
      countsR[xr < last ? xr | 0 : last] += weight;
      countsG[xg < last ? xg | 0 : last] += weight;
      countsB[xb < last ? xb | 0 : last] += weight;
      if (r <= 0) zeros[0] += weight;
      else if (r >= 1) ones[0] += weight;
      if (g <= 0) zeros[1] += weight;
      else if (g >= 1) ones[1] += weight;
      if (b <= 0) zeros[2] += weight;
      else if (b >= 1) ones[2] += weight;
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
        counts: mix.counts,
        occupied: [],
        summaries: [],
      },
      after: {
        values: [this.nodes, this.nodes, this.nodes],
        dist: { counts: mix.dist, occupied: mix.dist.map(occupiedCells), zeros, ones },
        samples: mix.samples,
        positions: mix.positions,
        summaries: [],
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

  // --- For the GPU ----------------------------------------------------------

  /**
   * The stack as a list of stages for the viewer's shader, or null when nothing is applied:
   * { stages: [{ kind, weights, mix }], tables, dirtyFrom, truncated }. A run of
   * per-channel layers is one STAGE_CHANNELS stage whose table holds a curve per channel; a
   * luminance layer is a STAGE_LUMINANCE stage with its curve in the table's first channel;
   * a mix is a STAGE_MIX stage with a curve per component and, in `mix`, its matrices and
   * offsets. `tables` holds one Float32Array per stage (RGBA texels: node values, then cell
   * curvature terms; see domain.js). Those before `dirtyFrom` are unchanged since the
   * previous call. `truncated` says that the viewer cannot take every stage.
   */
  program() {
    const list = [];
    let run = null; // the per-channel stage that the current run will become
    this.stages.forEach((stage, k) => {
      if (stage.kind === 'channels') {
        run = { key: `${stage.id}:run`, layer: k, kind: STAGE_CHANNELS, values: stage.after.values };
      } else if (stage.kind === 'luminance') {
        if (run) list.push(run);
        run = null;
        list.push({
          key: `${stage.id}:lum`, layer: k, kind: STAGE_LUMINANCE, values: [stage.lum.values],
          weights: stage.lum.weights,
        });
      } else if (stage.kind === 'mix') {
        if (run) list.push(run);
        run = null;
        const { matrixIn, offsetIn, matrixOut, offsetOut } = stage.mix;
        list.push({
          key: `${stage.id}:mix`, layer: k, kind: STAGE_MIX, values: stage.mix.values,
          mix: { matrixIn, offsetIn, matrixOut, offsetOut },
        });
      }
    });
    if (run) list.push(run);
    // Keep what the viewer can hold: so many stages, and so many mixes among them.
    let keep = Math.min(list.length, this.maxStages);
    let mixes = 0;
    for (let position = 0; position < keep; position++) {
      if (list[position].kind === STAGE_MIX && ++mixes > MAX_MIX_STAGES) keep = position;
    }
    const truncated = keep < list.length;
    list.length = keep;

    let dirtyFrom = list.length;
    list.forEach((stage, position) => {
      const previous = this.gpuStages[position];
      if (previous && previous.key === stage.key && stage.layer < this.dirty) return;
      dirtyFrom = Math.min(dirtyFrom, position);
      this.fillTable(this.tables[position] ??= new Float32Array(TABLE_WIDTH * TABLE_HEIGHT * 4), stage);
    });
    this.gpuStages = list.map(({ key }) => ({ key }));
    this.dirty = Infinity;
    if (list.length === 0) return null;
    return {
      stages: list.map(({ kind, weights = [0, 0, 0], mix = null }) => ({ kind, weights, mix })),
      tables: this.tables,
      dirtyFrom,
      truncated,
    };
  }

  fillTable(out, { kind, values }) {
    const columns = kind === STAGE_LUMINANCE ? 1 : 3;
    for (let c = 0; c < columns; c++) {
      const source = values[Math.min(c, values.length - 1)];
      const twin = values.indexOf(source);
      if (twin < c) {
        // Same curve as an earlier channel: copy its column.
        for (let o = 0; o < out.length; o += 4) out[o + c] = out[o + twin];
        continue;
      }
      const curvature = cellCurvature(source, this.curvature);
      for (let i = 0, o = c; i < NODE_COUNT; i++, o += 4) out[o] = source[i];
      for (let i = 0, o = TABLE_BLOCK * 4 + c; i < CELL_COUNT; i++, o += 4) out[o] = curvature[i];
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
        // Untouched data: use the exact statistics computed when the image was loaded.
        const { min, max, median, mad } = this.stats[c];
        Object.assign(summary, { min, max, median, mad });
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

  /** Fractions of channel c's pixels at exactly 0 and exactly 1 in the final output. */
  clipping(c) {
    const { values, dist } = this.stateBefore(this.stages.length);
    const counts = dist.counts[c];
    const occupied = dist.occupied[c];
    let black = 0;
    let white = 0;
    let firstCell = false; // whether the cells at the ends of the range have been counted
    let lastCell = false;
    for (let j = 0; j < occupied.length; j++) {
      const cell = occupied[j];
      if (values[c][cell] <= 0 && values[c][cell + 1] <= 0) {
        black += counts[cell];
        if (cell === 0) firstCell = true;
      } else if (values[c][cell] >= 1 && values[c][cell + 1] >= 1) {
        white += counts[cell];
        if (cell === CELL_COUNT - 1) lastCell = true;
      }
    }
    // Pixels that entered the run at exactly 0 or 1 and are still there.
    if (!firstCell && values[c][0] <= 0) black += dist.zeros[c];
    if (!lastCell && values[c][CELL_COUNT] >= 1) white += dist.ones[c];
    return { black: black / this.total, white: white / this.total };
  }
}
