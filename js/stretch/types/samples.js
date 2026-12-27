// Sample stretch: a stretch fitted to patches of the picture.
//
// The user marks samples of empty sky (the background) and of dim, mid and bright
// nebulosity, and gives each of those zones a target brightness. The layer's curve passes
// through (measured level, target) for every zone.
//
// The parameters hold where the samples are; what they measure there depends on the image
// and on the layers above, and is supplied separately as `layer.measured` (see
// ../measure.js):
//   { samples:   { [id]: [level per channel] }, median of each sample at the layer's input
//     luminance: { [id]: level },                likewise of its pixels' luminance
//     noise:     [sigma per channel] | null,     from the background samples
//     input:     [{ median, mad } per channel] } of the layer's whole input
//
// The layer works in one of three ways, chosen by `layer.mode`:
//   rgb        every channel gets the curve, placed on that channel's own background;
//   luminance  the curve is applied to luminance, keeping each pixel's colour;
//   colours    the pixel above the background is split into amounts of up to three chosen
//              colours, and each amount gets a curve fitted to that colour's own samples.

import { levels } from './levels.js';
import { monotoneCubic, tangents } from './curves.js';
import { weightsOf } from '../weights.js';

export const ZONES = ['background', 'dim', 'mid', 'bright'];
export const NEBULA_ZONES = ['dim', 'mid', 'bright'];
export const MAX_COLOURS = 3;
export const SIZE_RANGE = [3, 201]; // side of a sample, in image pixels
export const SHADOWS_RANGE = [0.1, 10]; // black point, in sigmas below the background
export const DEFAULT_TARGETS = { background: 0.1, dim: 0.22, mid: 0.45, bright: 0.8 };
// An input whose median is below this has not been stretched yet.
const LINEAR_INPUT = 0.05;
// Telling colours apart multiplies the noise. Past the first factor the card says so; past
// the second (hues some 4° apart) there is nothing left but noise, and a colour is left out.
const NOISY = 2.5;
const HOPELESS = 20;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);
const mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
const identity = (x) => x;

function median(values) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

// --- Colour ---------------------------------------------------------------------

/** Hue of an RGB colour in degrees (0 red, 120 green, 240 blue), or null for a grey. */
export function hueOf([r, g, b]) {
  const max = Math.max(r, g, b);
  const range = max - Math.min(r, g, b);
  if (!(range > 0)) return null;
  let h;
  if (max === r) h = (g - b) / range;
  else if (max === g) h = (b - r) / range + 2;
  else h = (r - g) / range + 4;
  return ((h * 60) + 360) % 360;
}

/** The fully saturated colour of a hue, with its largest channel at 1. */
export function pureColour(hue) {
  const h = ((((hue % 360) + 360) % 360) / 60);
  const x = 1 - Math.abs((h % 2) - 1);
  return [[1, x, 0], [x, 1, 0], [0, 1, x], [0, x, 1], [x, 0, 1], [1, 0, x]][Math.floor(h) % 6];
}

const determinant = ([a, b, c, d, e, f, g, h, i]) => a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);

function inverse(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = determinant(m);
  return [
    (e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det,
    (f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det,
    (d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det,
  ];
}

/** The 3 × 3 matrix (in row order) whose columns are the given vectors. */
const fromColumns = (columns) => [0, 1, 2].flatMap((row) => columns.map((column) => column[row]));

const PRIMARIES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const PRIMARY_SETS = { 0: [[0, 1, 2]], 1: [[0], [1], [2]], 2: [[0, 1], [0, 2], [1, 2]], 3: [[]] };

/**
 * Fill a list of up to three colours out to a basis with the primaries that are least like
 * them. Returns { matrix (colours as columns), primaries: [channel…], det }.
 */
function completeBasis(directions) {
  let best = null;
  for (const primaries of PRIMARY_SETS[3 - directions.length]) {
    const matrix = fromColumns([...directions, ...primaries.map((channel) => PRIMARIES[channel])]);
    const det = determinant(matrix);
    if (!best || Math.abs(det) > Math.abs(best.det)) best = { matrix, primaries, det };
  }
  return best;
}

// --- The curve ------------------------------------------------------------------

/**
 * The curve for one quantity: 0 at `black`, the background target at `background`, each
 * zone's target at its level (`levels[zone]` above the background, absent for a zone with
 * no samples), and 1 at 1. It is a monotone cubic in the logarithm of the distance above
 * the black point, measured in units of the background's distance above it, which keeps
 * it smooth whether the levels are close together or decades apart.
 *
 * A zone that is not brighter than the one below it, by measurement or by target, cannot
 * be honoured and is left out. Returns { fn, knots: [{ zone, x, y }], ignored: [zone…] }.
 *
 * Below the black point the curve stays at 0 and above 1 at 1, unless `soft` (the layer
 * clips softly): then it runs on either way in a straight line, with the slope it has there.
 */
export function zoneCurve({ background, black, levels: zoneLevels, targets }, soft = false) {
  const ignored = [];
  if (!(background < 1) || !(background > black)) {
    return { fn: identity, knots: [], ignored: NEBULA_ZONES.filter((zone) => zoneLevels[zone] !== undefined) };
  }
  const knots = [{ zone: 'background', x: background, y: clamp01(targets.background) }];
  for (const zone of NEBULA_ZONES) {
    if (zoneLevels[zone] === undefined) continue;
    const previous = knots.at(-1);
    const x = background + zoneLevels[zone];
    const y = clamp01(targets[zone]);
    const apart = x - previous.x > 1e-9 * (previous.x - black);
    if (apart && x < 1 && y >= previous.y) knots.push({ zone, x, y });
    else ignored.push(zone);
  }
  const scale = background - black;
  const warp = (x) => Math.log1p((x - black) / scale);
  const xs = [0, ...knots.map((knot) => warp(knot.x)), warp(1)];
  const ys = [0, ...knots.map((knot) => knot.y), 1];
  const cubic = monotoneCubic(xs, ys);
  if (!soft) return { fn: (x) => (x <= black ? 0 : x >= 1 ? 1 : cubic(warp(x))), knots, ignored };
  // The slope at each end, as the warp turns it: its own slope at x is 1 / (x − black + scale).
  const slopes = tangents(xs, ys);
  const below = slopes[0] / scale;
  const above = slopes.at(-1) / (1 - black + scale);
  const fn = (x) => (x <= black ? (x - black) * below : x >= 1 ? 1 + (x - 1) * above : cubic(warp(x)));
  return { fn, knots, ignored };
}

// --- Fitting --------------------------------------------------------------------

/** Median over the samples of each nebula zone of `valueOf(sample)`. */
function zoneLevels(samples, valueOf) {
  const out = {};
  for (const zone of NEBULA_ZONES) {
    const level = median(samples.filter((sample) => sample.zone === zone).map(valueOf));
    if (level !== undefined) out[zone] = level;
  }
  return out;
}

/**
 * Everything the layer derives from its parameters and measurements:
 * (A layer that clips softly, `layer.clip`, gets curves that run on past their ends and an
 * operation that says so: see ../apply.js.)
 *   status   'unmeasured', 'empty' (no background sample; nothing is done), 'fallback' (no
 *            background sample, but the input is still linear, so a standard automatic
 *            stretch stands in to make the picture visible) or 'fitted'
 *   op       the operation for apply.js, or null
 *   parts    what the layer's card shows, one per curve:
 *            { key, kind: 'channel' | 'luminance' | 'colour' | 'primary', channel?, id?,
 *              colour: [r, g, b], fn, knots, ignored }; a colour also has `hue`,
 *            `measuredHue`, `active` and `dropped`; the parts of a mix have `component`,
 *            their place among its three, and `pedestal`, where the background sits on
 *            the curve's input axis
 *   background, noise   per channel, at the layer's input
 *   alike    the chosen colours are alike enough for separating them to add much noise
 *   grain    how much noise the sky ends up with: about one sigma of it, as output
 *            brightness in a full-size pixel (null when the noise was not measured)
 */
export function fit(layer, channels) {
  const params = layer.params[0];
  const { measured } = layer;
  const soft = layer.clip === 'soft';
  const none = { status: 'unmeasured', op: null, parts: [], background: null, noise: null, alike: false, grain: null };
  if (!measured) return none;

  const known = params.samples.filter((sample) => measured.samples[sample.id]);
  const level = (sample) => measured.samples[sample.id];
  const sky = known.filter((sample) => sample.zone === 'background');
  if (sky.length === 0) {
    const input = {
      median: mean(measured.input.map((channel) => channel.median)),
      mad: mean(measured.input.map((channel) => channel.mad)),
    };
    if (!(input.median < LINEAR_INPUT)) return { ...none, status: 'empty' };
    const fn = levels.compile(levels.auto(input), soft);
    return { ...none, status: 'fallback', op: { kind: 'channels', fns: Array.from({ length: channels }, () => fn), soft } };
  }

  const all = Array.from({ length: channels }, (_, c) => c);
  const background = all.map((c) => median(sky.map((sample) => level(sample)[c])));
  // Noise-free data (a synthetic image) still needs a black point below the background.
  const noise = all.map((c) => Math.max(measured.noise?.[c] ?? 0, background[c] * 1e-3, 1e-9));
  const nebula = known.filter((sample) => sample.zone !== 'background');
  const above = (sample) => mean(all.map((c) => level(sample)[c] - background[c]));
  const { shadows, targets } = params;
  const result = { status: 'fitted', background, noise, alike: false, grain: null };
  const mode = channels === 3 ? layer.mode : 'rgb';
  /** What a curve makes of one sigma of noise either side of `at`. */
  const spread = (fn, at, sigma) => (fn(at + sigma) - fn(at - sigma)) / 2;
  const grainOf = (values) => (measured.noise ? mean(values) : null);

  /** One curve for each channel, placed on that channel's background. */
  const perChannel = () => {
    const brightness = zoneLevels(nebula, above);
    if (channels === 1 || !params.neutral) {
      // One curve for every channel, so the background keeps whatever colour it has.
      const curve = zoneCurve({
        background: mean(background), black: mean(background) - shadows * mean(noise), levels: brightness, targets,
      }, soft);
      return {
        ...result,
        grain: grainOf(all.map((c) => spread(curve.fn, background[c], noise[c]))),
        op: { kind: 'channels', fns: all.map(() => curve.fn), soft },
        parts: [{ key: 'all', kind: 'channel', channel: null, colour: [1, 1, 1], ...curve }],
      };
    }
    const curves = all.map((c) => zoneCurve({
      background: background[c], black: background[c] - shadows * noise[c], levels: brightness, targets,
    }, soft));
    return {
      ...result,
      grain: grainOf(all.map((c) => spread(curves[c].fn, background[c], noise[c]))),
      op: { kind: 'channels', fns: curves.map((curve) => curve.fn), soft },
      parts: curves.map((curve, c) => ({ key: `channel-${c}`, kind: 'channel', channel: c, colour: PRIMARIES[c], ...curve })),
    };
  };

  if (mode === 'rgb') return perChannel();

  if (mode === 'luminance') {
    const weights = weightsOf(layer);
    const luminance = (sample) => measured.luminance[sample.id];
    const sky0 = median(sky.map(luminance));
    const sigma = Math.hypot(...weights.map((w, c) => w * noise[c]));
    const curve = zoneCurve({
      background: sky0,
      black: sky0 - shadows * sigma,
      levels: zoneLevels(nebula, (sample) => luminance(sample) - sky0),
      targets,
    }, soft);
    return {
      ...result,
      grain: grainOf([spread(curve.fn, sky0, sigma)]),
      op: { kind: 'luminance', fn: curve.fn, weights, soft },
      parts: [{ key: 'luminance', kind: 'luminance', colour: [1, 1, 1], ...curve }],
    };
  }

  // Colours. Each chosen colour needs a direction: the colour of its samples above the
  // background. A hue it was given replaces the hue of that colour and keeps its strength,
  // so that the measured hue, given by hand, is the measured colour; with no samples to
  // go by, the hue is taken at full strength.
  const chosen = params.colours.map((colour) => {
    const own = nebula.filter((sample) => sample.colour === colour.id);
    const sum = all.map((c) => Math.max(0, own.reduce((total, sample) => total + level(sample)[c] - background[c], 0)));
    const peak = Math.max(...sum);
    const measuredDirection = peak > 0 ? sum.map((v) => v / peak) : null;
    const measuredHue = measuredDirection ? hueOf(measuredDirection) : null;
    const strength = measuredHue === null ? 1 : 1 - Math.min(...measuredDirection);
    const direction = colour.hue === null
      ? measuredDirection
      : pureColour(colour.hue).map((v) => 1 - strength * (1 - v));
    return { colour, own, direction, measuredHue };
  });
  let active = chosen.filter((entry) => entry.direction);
  const dropped = [];
  let basis = completeBasis(active.map((entry) => entry.direction));
  /** By how much separating the colours of a basis multiplies the noise, at worst. */
  const gain = ({ matrix, det }) => {
    if (!(Math.abs(det) > 1e-9)) return Infinity;
    const rows = inverse(matrix);
    return Math.max(...[0, 1, 2].map((k) => Math.hypot(rows[k * 3], rows[k * 3 + 1], rows[k * 3 + 2])));
  };
  while (active.length && gain(basis) > HOPELESS) {
    // The last colour cannot be told from the ones before it.
    dropped.push(active.at(-1).colour.id);
    active = active.slice(0, -1);
    basis = completeBasis(active.map((entry) => entry.direction));
  }
  const inactive = (entry) => ({
    key: `colour-${entry.colour.id}`,
    kind: 'colour',
    id: entry.colour.id,
    colour: entry.direction ?? [0.5, 0.5, 0.5],
    hue: entry.direction ? hueOf(entry.direction) : null,
    measuredHue: entry.measuredHue,
    active: false,
    dropped: dropped.includes(entry.colour.id),
    fn: identity,
    knots: [],
    ignored: [],
  });
  if (active.length === 0) {
    // With no colour to separate, this is the per-channel stretch.
    const plain = perChannel();
    return { ...plain, parts: [...chosen.map(inactive), ...plain.parts] };
  }

  const matrixOut = basis.matrix;
  const matrixIn = inverse(matrixOut);
  const row = (k) => matrixIn.slice(k * 3, k * 3 + 3);
  /** How much of component k there is in a sample, above the background. */
  const amount = (k) => (sample) => row(k).reduce((sum, a, c) => sum + a * (level(sample)[c] - background[c]), 0);
  // What is left over once the chosen colours are taken out follows the samples that belong
  // to no colour. Without any it gets the gentle curve of a background alone, since it is
  // mostly noise.
  const brightness = zoneLevels(nebula.filter((sample) => sample.colour === null), above);

  const components = [...active.map((entry) => ({ entry })), ...basis.primaries.map((channel) => ({ channel }))];
  const pedestals = [];
  const curves = components.map(({ entry }, k) => {
    // The component's noise sets how far below the background its black point lies; the
    // table is entered with the amount plus that distance, so that black is at 0.
    const pedestal = shadows * Math.hypot(...row(k).map((a, c) => a * noise[c]));
    pedestals.push(pedestal);
    return zoneCurve({
      background: pedestal,
      black: 0,
      levels: entry ? zoneLevels(entry.own, amount(k)) : brightness,
      targets: entry ? { background: targets.background, ...entry.colour.targets } : targets,
    }, soft);
  });

  const tint = params.neutral ? [1, 1, 1] : background.map((v) => v / (mean(background) || 1));
  const parts = chosen.map((entry) => {
    const k = active.indexOf(entry);
    if (k < 0) return inactive(entry);
    return { ...inactive(entry), active: true, component: k, pedestal: pedestals[k], ...curves[k] };
  });
  basis.primaries.forEach((channel, j) => {
    const k = active.length + j;
    parts.push({
      key: `primary-${channel}`, kind: 'primary', channel, colour: PRIMARIES[channel], component: k,
      pedestal: pedestals[k], ...curves[k],
    });
  });
  // Each component's noise, as its curve passes it on, goes into the channels of its colour.
  const passed = curves.map((curve, k) => spread(curve.fn, pedestals[k], pedestals[k] / shadows));
  return {
    ...result,
    alike: gain(basis) > NOISY,
    grain: grainOf(all.map((c) => Math.hypot(...passed.map((g, k) => g * matrixOut[c * 3 + k])))),
    op: {
      kind: 'mix',
      soft,
      matrixIn,
      offsetIn: [0, 1, 2].map((k) => pedestals[k] - row(k).reduce((sum, a, c) => sum + a * background[c], 0)),
      fns: curves.map((curve) => curve.fn),
      matrixOut,
      offsetOut: [0, 1, 2].map((c) => targets.background
        * (tint[c] - matrixOut[c * 3] - matrixOut[c * 3 + 1] - matrixOut[c * 3 + 2])),
    },
    parts,
  };
}

// --- The type ---------------------------------------------------------------------

const number = (value, [lo, hi], fallback) => (Number.isFinite(value) ? clamp(value, lo, hi) : fallback);

function normaliseTargets(given, zones) {
  return Object.fromEntries(zones.map((zone) => [zone, number(given?.[zone], [0, 1], DEFAULT_TARGETS[zone])]));
}

export const samples = {
  id: 'samples',
  name: 'Sample stretch',
  label: 'Samples',
  /** What the layer can work on, in place of the usual choice of channels. */
  modes: ['rgb', 'luminance', 'colours'],
  /** The layer needs `layer.measured` (see ../measure.js). */
  measures: true,

  /**
   * size: side of every sample in image pixels (odd); shadows: the black point, in sigmas
   * of the background noise below the background; neutral: bring the background to a
   * neutral grey; targets: output level per zone; samples: { id, x, y, zone, colour } with
   * x, y in image pixels and `colour` the id of a chosen colour or null; colours:
   * { id, hue, targets } with `hue` in degrees, or null to use the colour of its samples;
   * nextId: the next id to hand out to a sample or colour.
   */
  defaults: () => ({
    size: 31,
    shadows: 2.8,
    neutral: true,
    targets: { ...DEFAULT_TARGETS },
    samples: [],
    colours: [],
    nextId: 1,
  }),

  normalise(params) {
    const colours = (Array.isArray(params?.colours) ? params.colours : [])
      .filter((colour) => Number.isInteger(colour?.id))
      .slice(0, MAX_COLOURS)
      .map((colour) => ({
        id: colour.id,
        hue: Number.isFinite(colour.hue) ? ((colour.hue % 360) + 360) % 360 : null,
        targets: normaliseTargets(colour.targets, NEBULA_ZONES),
      }));
    const ids = new Set(colours.map((colour) => colour.id));
    const list = (Array.isArray(params?.samples) ? params.samples : [])
      .filter((sample) => Number.isInteger(sample?.id) && Number.isFinite(sample.x)
        && Number.isFinite(sample.y) && ZONES.includes(sample.zone))
      .map((sample) => ({
        id: sample.id,
        x: sample.x,
        y: sample.y,
        zone: sample.zone,
        colour: sample.zone !== 'background' && ids.has(sample.colour) ? sample.colour : null,
      }));
    const size = Math.round(number(params?.size, SIZE_RANGE, 31));
    const highest = Math.max(0, ...list.map((sample) => sample.id), ...colours.map((colour) => colour.id));
    return {
      size: size % 2 ? size : size + 1,
      shadows: number(params?.shadows, SHADOWS_RANGE, 2.8),
      neutral: params?.neutral !== false,
      targets: normaliseTargets(params?.targets, ZONES),
      samples: list,
      colours,
      nextId: Math.max(highest + 1, Number.isInteger(params?.nextId) ? params.nextId : 1),
    };
  },

  /** The layer is not a single curve; see `op`. */
  compile: () => identity,

  op: (layer, channels) => fit(layer, channels).op,
};
