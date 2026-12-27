// The stack generator: a stack of layers fitted to an image, for a kind of target.
//
// Given what analyse.js has measured of an image, and what the picture is of, this builds
// the layers of a stretch and sets each one from the measurements. It follows a few
// thousand of the image's pixels (the background, and the dim, middling and bright parts
// of the object) through the stack as it grows: each layer is fitted to where the layers
// above it have put those pixels, by running them through the layers exactly as an export
// would (see ../stretch/apply.js). The one thing left out is the blur of a mask, which
// needs a pixel's neighbours; a mask is taken without it, which moves no level far.
//
// The layers, in order (see the plan in each step below):
//   Levels    the black point: the background of every channel just above black; and the
//             white point, a few times as far above it as the body of the object reaches
//   GHS       the stretch, with a curve chosen for how far above the background the
//             object reaches. It takes the background brighter than it is wanted: how far
//             a stretch can raise what is just above the background goes with how bright
//             it makes the background itself
//   Curves    the background back down to the brightness asked for, which gives the
//             picture its toe; the body of the object to where the target wants it; and
//             what is brighter than the body back under white
//   Levels ×2 colour
//   Mask …    lifts and corrections for the target and the filters, each through a mask
//   Unmask
// Every one is an ordinary layer that can be changed afterwards. Each carries a note that
// says what it is there for, which the panel shows above its card.
//
// Nothing is to come out as a flat patch of white that is not one in the data. A stretch
// that shows what is faint takes all that is many times brighter (stars, the core of a
// galaxy, the middle of a bright nebula) to white or as good as. So the Levels layer and
// the stretch clip softly: with the white point not far above the body of the object,
// what is brighter still comes out of the stretch above white, in proportion and with
// nothing lost, and the Curves layer brings it back. Its points run on past white as far
// as the brightest of the data, which is the only thing it puts at white (and that only if
// the data is burnt out there): a core is put just short of it, and the levels between
// are spread evenly by their ratios, as the eye takes brightness. The layers after the
// curve are then tried on the pixels being followed, and if they would take to white what
// the curve has left short of it, the curve is built again leaving them more room.
//
// The stretch and the contrast curve act on the channels, not on luminance. Stretching
// luminance keeps a pixel's colour, but by the factor that a stretch of linear data needs
// (a hundred or more) it takes any pixel that noise has left strongly coloured straight
// to white in its highest channel, and a faint nebula is full of those. A curve applied to
// each channel cannot overshoot: the pixel's highest channel goes exactly where the curve
// puts it, which is also what makes its place easy to fit. The colour that such a
// stretch washes out is put back afterwards.
//
// Nothing here touches the page.

import { applyOps, compileStack } from '../stretch/apply.js';
import { layerTypes } from '../stretch/types/index.js';
import { ghs } from '../stretch/types/ghs.js';
import { LUMINANCE_WEIGHTS } from '../stretch/weights.js';
import { BLUR_MAX } from '../stretch/mask.js';
import { LIMIT } from '../stretch/domain.js';

export const STRENGTHS = ['gentle', 'medium', 'strong'];
export const STARS = ['auto', 'present', 'removed'];
/** The range of background brightness on offer. */
export const BACKGROUND_RANGE = [0.04, 0.2];

/**
 * What differs between targets. Where there are three numbers they are for a gentle, a
 * medium and a strong stretch.
 *   noun        what the object is called in the notes on the layers
 *   background  the background brightness to start from
 *   colour      the colour boost to start from, for a picture taken through broadband filters
 *   bright      where the stretch puts the bright end of the object
 *   body        where the contrast curve tries to put the middle of the object,
 *   slope       and the most it may steepen the picture above the background to do it
 *   lift        how far the dim parts are then raised towards the middle (0: not at all)
 *   crest       the lowest that the top of the body of the object is put to leave room
 *               above it for what is brighter, such as stars (see TOP)
 *   core        the same where the object has a core far brighter than its body: `from`
 *               for the top of the body, which leaves more of the brightness above it for
 *               the core, and `peak` for the core itself
 */
export const TARGETS = {
  galaxy: {
    label: 'Galaxy',
    noun: 'galaxy',
    background: 0.08,
    colour: 0.4,
    bright: [0.7, 0.78, 0.84],
    body: [0.22, 0.28, 0.35],
    slope: [1.1, 1.4, 1.7],
    lift: [0.15, 0.3, 0.45],
    crest: [0.74, 0.8, 0.86],
    core: { from: [0.62, 0.68, 0.74], peak: [0.9, 0.93, 0.95] },
  },
  reflection: {
    label: 'Reflection nebula',
    noun: 'nebula',
    background: 0.11,
    colour: 0.5,
    bright: [0.68, 0.76, 0.84],
    body: [0.26, 0.33, 0.4],
    slope: [1.1, 1.4, 1.7],
    lift: [0.2, 0.35, 0.5],
    crest: [0.78, 0.84, 0.88],
    core: { from: [0.66, 0.72, 0.78], peak: [0.9, 0.93, 0.95] },
  },
  emission: {
    label: 'Emission nebula',
    noun: 'nebula',
    background: 0.1,
    colour: 0.35,
    bright: [0.72, 0.8, 0.88],
    body: [0.3, 0.38, 0.46],
    slope: [1.2, 1.5, 1.8],
    lift: [0, 0, 0.25],
    crest: [0.8, 0.86, 0.9],
    core: { from: [0.7, 0.76, 0.82], peak: [0.9, 0.93, 0.95] },
  },
};

/**
 * The filters a colour picture was taken through. `hue`, for narrowband, is the colour
 * that is given a correction of its own: the teal of OIII, which is lifted, or the green
 * that Hα gives an SHO picture, which is taken down.
 */
export const FILTERS = {
  broadband: { label: 'Broadband', short: 'Broadband', narrow: false },
  'ha-oiii': { label: 'Hα + OIII', short: 'Hα + OIII', narrow: true, hue: 'teal' },
  'oiii-sii': { label: 'OIII + SII', short: 'OIII + SII', narrow: true, hue: 'teal' },
  sho: { label: 'Hα + OIII + SII (SHO)', short: 'SHO', narrow: true, hue: 'green' },
};

/** The colour boost to start from with narrowband filters, whatever the target. */
const NARROW_COLOUR = 0.7;

/** Sigmas of noise left between black and the background, by strength. */
const PEDESTAL_SIGMAS = [3.6, 3.3, 3.1];
/**
 * How much brighter than it is wanted the stretch makes the background, by strength, for
 * the contrast curve to take down again. This is what sets how hard the stretch is: a
 * signal one sigma above the background comes out above it by about the brightness the
 * stretch gives the background, over the sigmas of the pedestal.
 */
const OVERSHOOT = [0.04, 0.12, 0.22];
/** The brightest that the stretch makes the background. */
const BRIGHTEST_BACKGROUND = 0.4;
/**
 * The most sigmas left there where the dark end reaches further than its noise would take
 * it. A picture with no sky has no such limit: its dark end is all there is to go by.
 */
const PEDESTAL_LIMIT = 6;
const MIN_PEDESTAL = 1e-5;
/** The range of GHS intensity (b) that a stretch is chosen from. */
const INTENSITY = [1, 12];
/** With stars the bright end of the object is put this much lower, leaving them room. */
const STAR_HEADROOM = 0.04;
/**
 * Where the top of the body of the object is put if nothing is brighter: short of white.
 * It is put lower by RATE for each doubling of brightness that there is above it, as far
 * down as the target's crest, and what is above it rises at that rate, as far as white.
 */
const TOP = 0.97;
const RATE = 0.05;
/** Levels closer than this are not given points of their own on a curve, nor a mask between. */
const GAP = 0.03;
/** How many sigmas above the background's middle the top of its noise is taken to be. */
const PIVOT_SIGMAS = 1.5;
/**
 * How far above where the target wants it the bright end of the object may finish. What
 * comes after the stretch (colour most of all) moves it, so the stack is built again with
 * the stretch aiming lower until it does not, at most this many times in all.
 */
const CEILING_SLACK = 0.02;
const PASSES = 4;
/**
 * And nothing is to finish at white that is not the brightest of the data: of the pixels
 * followed that are short of that (by SHORT), all but the few brightest (one in SPILL_FEW)
 * are to finish below SPILL. What takes them over is the colour, which brightens the
 * highest channel of a coloured pixel. The curve is built again leaving room for it above
 * the crest: up to ROOM, which is as much as a boost of colour is worth in brightness.
 */
const SPILL = 0.99;
const SPILL_FEW = 1000;
const SHORT = 0.98;
const ROOM = 0.15;
/** Less room than this is not worth building the stack again for: it is a level of a screen's 255. */
const SETTLED = 0.004;
/**
 * A core is given a place of its own if it is at least this many times as far above black
 * as the top of the body of the object.
 */
const CORE_LEAST = 3;
/** The most that a core is given of the brightness, for each doubling between it and the body. */
const CORE_RATE = 0.1;
/** With a core, the stretch aims the bright end of the object this far below the top of its body. */
const LEAD = 0.08;
/**
 * The white point: this many times as far above black as the top of the body of the
 * object, which leaves the stretch its natural shape over the body; and no less than
 * leaves the brightest of the data HEADROOM times as bright as white. A layer that clips
 * softly keeps what is up to LIMIT times white (see ../stretch/domain.js).
 */
const WHITE = 4;
const HEADROOM = LIMIT - 1;
/** The most of the brightness the stretch gives the background that it may have beforehand. */
const GROUND = 0.5;
/**
 * A curve is given a point for every so many doublings of brightness above the body. Where
 * the stretch leaves each level is found from pixels that are followed through it: STEPS
 * of them between one known level and the next.
 */
const RUNG = 2;
const MOST_RUNGS = 3;
const STEPS = 32;
/** The least that a curve climbs between the bright end of the object and its top. */
const LEAST_SLOPE = 0.5;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fixed = (v, digits) => Number(v.toFixed(digits));
const significant = (v, digits) => Number(v.toPrecision(digits));

/** The options to start from for a target and filters. */
export function defaultOptions(analysis, target = 'emission', filters = 'broadband') {
  const recipe = TARGETS[target] ?? TARGETS.emission;
  const set = analysis.channels === 3 && FILTERS[filters] ? filters : 'broadband';
  return {
    target: TARGETS[target] ? target : 'emission',
    filters: set,
    strength: 'medium',
    background: recipe.background,
    stars: 'auto',
    colour: FILTERS[set].narrow ? NARROW_COLOUR : recipe.colour,
  };
}

/**
 * A layer as Stack.load() takes it. `params` is one object, or one for each channel;
 * `note` says what the layer is for.
 */
function makeLayer(channels, type, params, { mode = 'rgb', weights = 'rec709', clip = 'hard', note } = {}) {
  const kind = layerTypes[type];
  const each = Array.isArray(params) && channels > 1;
  const one = Array.isArray(params) ? params[0] : params;
  return {
    type,
    enabled: true,
    collapsed: true,
    linked: !each,
    channel: 0,
    mode: each || channels === 1 ? 'rgb' : mode,
    weights,
    clip,
    params: Array.from({ length: channels }, (_, c) => kind.normalise(each ? params[c] : one)),
    ...(note ? { note } : {}),
  };
}

/** The pixels being followed: the analysis's probe, taken through the layers so far. */
class Probe {
  constructor({ n, planes, sets }) {
    this.n = n;
    this.planes = planes.map((plane) => Float64Array.from(plane));
    this.sets = sets;
    this.scratch = new Float64Array(n);
    // Whether the last of the layers so far clips softly. What it has left outside 0 to 1
    // is for the layers after it, which are to take the pixels as they are.
    this.open = false;
  }

  /**
   * More pixels to follow: each is its value in every channel. They must be added before
   * any layer is run. Returns the number of the first of them.
   */
  add(pixels) {
    const first = this.n;
    this.n += pixels.length;
    this.planes = this.planes.map((plane, c) => {
      const grown = new Float64Array(this.n);
      grown.set(plane);
      pixels.forEach((pixel, i) => {
        grown[first + i] = clamp(pixel[c], 0, 1);
      });
      return grown;
    });
    this.scratch = new Float64Array(this.n);
    return first;
  }

  /** The value of one pixel: its highest channel. */
  value(pixel) {
    return Math.max(...this.planes.map((plane) => plane[pixel]));
  }

  /** Take the pixels through more layers (which are not under a mask of those before). */
  run(layers, channels) {
    applyOps(compileStack(layers, channels), this.planes, this.n, [], this.open);
    this.open = layers.at(-1).clip === 'soft';
  }

  /**
   * The values of a set, sorted. `pick` says of what: a channel, by its number; the
   * luminance, by its weights; or 'value', the pixel's highest channel, which is the one
   * that reaches white first.
   */
  sorted([start, end], pick) {
    const out = this.scratch.subarray(0, end - start);
    if (typeof pick === 'number' || this.planes.length === 1) {
      out.set(this.planes[typeof pick === 'number' ? pick : 0].subarray(start, end));
    } else if (pick === 'value') {
      const [r, g, b] = this.planes;
      for (let i = start; i < end; i++) out[i - start] = Math.max(r[i], g[i], b[i]);
    } else {
      const [r, g, b] = this.planes;
      const [wr, wg, wb] = pick;
      for (let i = start; i < end; i++) out[i - start] = wr * r[i] + wg * g[i] + wb * b[i];
    }
    return out.sort();
  }

  median(set, pick) {
    const sorted = this.sorted(set, pick);
    return sorted.length ? sorted[sorted.length >> 1] : 0;
  }

  /** The median and how far above it the values spread (one sigma, were they Gaussian). */
  spread(set, pick) {
    const sorted = this.sorted(set, pick);
    if (!sorted.length) return { median: 0, sigma: 0 };
    const median = sorted[sorted.length >> 1];
    return { median, sigma: sorted[Math.min(sorted.length - 1, Math.round(0.8413 * (sorted.length - 1)))] - median };
  }

}

/** The GHS curve of intensity `b` whose stretch takes level `from` to level `to`. */
function ghsThrough(b, from, to) {
  const curve = (stretch) => ghs.compile({ stretch, intensity: b, sp: 0, lp: 0, hp: 1 });
  let lo = 0;
  let hi = 20;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    if (curve(mid)(from) < to) lo = mid;
    else hi = mid;
  }
  const stretch = (lo + hi) / 2;
  return { stretch, fn: curve(stretch) };
}

/**
 * GHS parameters that take the background level `background` to `target`, with the
 * lowest intensity that keeps each of `limits` ([level, ceiling] pairs: the level is to
 * come out no higher than the ceiling), or as near as the range of intensity allows. A
 * higher intensity bends the curve sooner and flattens it less, so that what is bright
 * comes out lower.
 */
function fitGhs(background, target, limits) {
  const from = Math.max(background, 1e-9);
  const over = (b) => {
    const { fn } = ghsThrough(b, from, target);
    return Math.max(...limits.map(([level, ceiling]) => fn(level) - ceiling));
  };
  let [lo, hi] = INTENSITY;
  let b;
  if (over(lo) <= 0) b = lo;
  else if (over(hi) >= 0) b = hi;
  else {
    for (let i = 0; i < 12; i++) {
      const mid = (lo + hi) / 2;
      if (over(mid) > 0) lo = mid;
      else hi = mid;
    }
    b = hi;
  }
  const intensity = fixed(b, 3);
  return { stretch: fixed(ghsThrough(intensity, from, target).stretch, 4), intensity, sp: 0, lp: 0, hp: 1 };
}

/** Those of `points` that are in order and far enough apart, each rounded for the eye. */
function spaced(points) {
  const out = [];
  for (const [x, y] of points) {
    const last = out.at(-1);
    if (last && (x - last[0] < GAP / 2 || y < last[1])) continue;
    out.push([fixed(x, 4), fixed(clamp(y, 0, 1), 4)]);
  }
  return out;
}

/** Curve points that are in order and far enough apart, for a curve that ends at white. */
function curvePoints(points) {
  const out = spaced(points);
  if (out.at(-1)[0] !== 1) {
    if (out.length > 1 && 1 - out.at(-1)[0] < GAP / 2) out.pop();
    out.push([1, 1]);
  }
  return out;
}

/** The value at `x` of the straight lines through (xs[i], ys[i]), xs not decreasing; level beyond the ends. */
function along(xs, ys, x) {
  const last = xs.length - 1;
  if (x <= xs[0]) return ys[0];
  for (let i = 0; i < last; i++) {
    if (x <= xs[i + 1]) return ys[i] + ((ys[i + 1] - ys[i]) * (x - xs[i])) / Math.max(xs[i + 1] - xs[i], 1e-12);
  }
  return ys[last];
}

/**
 * Generate a stack for the image that `analysis` (see analyse.js) is of.
 * `options` is { target, filters, strength, background, stars, colour }: a key of TARGETS,
 * a key of FILTERS, one of STRENGTHS, the background brightness wanted, one of STARS, and
 * the colour boost from 0 to 1. Anything left out is as defaultOptions gives it. Returns
 * the layers, as Stack.load() takes them, each with a note that says what it is for.
 */
export function generateStack(analysis, options = {}) {
  const { channels } = analysis;
  const given = { ...defaultOptions(analysis, options.target, options.filters), ...options };
  const target = TARGETS[given.target] ? given.target : 'emission';
  const recipe = TARGETS[target];
  const colour = channels === 3;
  const filters = colour && FILTERS[given.filters] ? FILTERS[given.filters] : FILTERS.broadband;
  const narrow = filters.narrow;
  const strength = STRENGTHS.includes(given.strength) ? STRENGTHS.indexOf(given.strength) : 1;
  const wanted = clamp(Number.isFinite(given.background) ? given.background : recipe.background, ...BACKGROUND_RANGE);
  const boost = colour ? clamp(Number.isFinite(given.colour) ? given.colour : 0, 0, 1) : 0;
  const stars = given.stars === 'present' || (given.stars !== 'removed' && analysis.stars.present);

  const layer = (type, params, how) => makeLayer(channels, type, params, how);
  if (analysis.empty) {
    return [layer('levels', layerTypes.levels.defaults(),
      { note: 'There is nothing in this image to measure, so this layer changes nothing.' })];
  }
  const { noun } = recipe;

  const ceiling = recipe.bright[strength] - (stars ? STAR_HEADROOM : 0);
  let lower = 0;
  let room = 0;
  let built;
  for (let pass = 0; pass < PASSES; pass++) {
    built = build(lower, room);
    const aim = Math.max(0, built.bright);
    // (Half as much room again as was measured: with more room, the colour brightens more.)
    const more = built.top < SETTLED ? 0 : Math.min(ROOM - room, 1.5 * built.top);
    if (aim <= 0 && more <= 1e-4) break;
    lower += aim;
    room += more;
  }
  return built.layers;

  /**
   * The stack with its stretch aiming `aim` below where the target wants the bright end
   * of the object, and its curve leaving `room` more below white than the target does.
   * Returns its layers, how far over where it should be the bright end has finished (not
   * more than 0 if the stretch could not bring it lower), and how much more room the curve
   * should leave.
   */
  function build(aim, room) {
    // The luminance that masks select by, and that the layers under them work on (they
    // change a pixel by little, and keep its colour). Narrowband channels count alike: by
    // the usual weights a picture that is all red would be nearly black.
    const weights = narrow ? 'equal' : 'rec709';
    const level = colour ? LUMINANCE_WEIGHTS[weights] : 0;
    const tone = { mode: 'luminance', weights };

    const layers = [];
    const probe = new Probe(analysis.probe);
    const { sets } = probe;
    const each = Array.from({ length: channels }, (_, c) => c);
    const add = (...group) => {
      layers.push(...group);
      probe.run(group, channels);
    };
    let masked = false;
    const mask = (params, note) => {
      masked = true;
      return layer('mask', { ...layerTypes.mask.defaults(), ...params }, { weights, note });
    };

    // 1. Black point and white point. Each channel's background is left a few sigmas of
    // its noise above black (more where the dark end reaches further), so that none of it
    // is clipped. Where one curve stretches every channel they are left the same distance
    // above, which makes the background neutral; where each channel has a stretch of its
    // own, that will.
    const pedestals = each.map((c) => clamp(analysis.background[c] - analysis.floor[c],
      Math.max(MIN_PEDESTAL, PEDESTAL_SIGMAS[strength] * analysis.noise[c]),
      analysis.skyless ? 1 : Math.max(MIN_PEDESTAL, PEDESTAL_LIMIT * analysis.noise[c])));
    const shared = Math.max(...pedestals);
    const blacks = each.map((c) => analysis.background[c] - (narrow ? pedestals[c] : shared));
    const black = blacks.reduce((sum, v) => sum + v, 0) / channels;
    // A core: one that is far above the top of the body of the object (the brightest of it
    // short of the core), both taken from black.
    const bodyTop = probe.median(sets.all.topStars, 'value') - black;
    const coreLevel = sets.core ? probe.median(sets.core, 'value') - black : 0;
    const core = bodyTop > 0 && coreLevel >= CORE_LEAST * bodyTop ? recipe.core : null;
    // The bright end of the object and the very top of it. Stars, and a core, are brighter
    // than either, so with those the two are looked for lower down.
    const brightOf = (group) => (stars || core ? group.brightStars : group.bright);
    const topOf = (group) => (stars || core ? group.topStars : group.top);
    // The levels that the curve of step 3 runs through above the body of the object: its
    // top, the core, and the brightest that the data gets, each as it is in every channel.
    const topLevel = Math.max(0, probe.median(topOf(sets.all), 'value') - black);
    const topAt = each.map((c) => probe.median(topOf(sets.all), c));
    const coreAt = core && each.map((c) => probe.median(sets.core, c));
    const endAt = each.map((c) => Math.max(analysis.top[c], topAt[c], core ? coreAt[c] : 0));
    const highest = Math.max(topLevel, coreLevel, ...each.map((c) => endAt[c] - blacks[c]));
    // How many times the brightness doubles from the top of the body to the core, and from
    // there (or with no core, from the top of the body) to the brightest of the data.
    const doublings = (from, to) => (from > 0 && to > from ? Math.log2(to / from) : 0);
    const toCore = core ? doublings(topLevel, coreLevel) : 0;
    const toEnd = doublings(core ? coreLevel : topLevel, highest);
    // Pixels at even steps of brightness between those levels (as the eye takes it, which
    // is by ratio), to be followed through the stretch with the rest: they show where the
    // stretch leaves each level above the top of the body.
    const steps = (a, b) => Array.from({ length: STEPS + 1 }, (_, j) => {
      const t = j / STEPS;
      return each.map((c) => blacks[c]
        + Math.max(a[c] - blacks[c], MIN_PEDESTAL) ** (1 - t) * Math.max(b[c] - blacks[c], MIN_PEDESTAL) ** t);
    });
    const ladder = probe.add([...(core ? steps(topAt, coreAt) : []), ...steps(core ? coreAt : topAt, endAt)]);
    /** How many doublings above the top of the body each pixel of the ladder is. */
    const doubled = [
      ...(core ? Array.from({ length: STEPS + 1 }, (_, j) => (toCore * j) / STEPS) : []),
      ...Array.from({ length: STEPS + 1 }, (_, j) => toCore + (toEnd * j) / STEPS),
    ];

    // The white point goes a few times as far above black as the top of the body of the
    // object, or as much further as keeps the brightest of the data within what a softly
    // clipped layer hands on, and the background well below where the stretch is to take
    // it. Every channel is scaled alike. What is above white is left there, for the curve
    // of step 3 to bring back.
    const raised = Math.min(BRIGHTEST_BACKGROUND, wanted + OVERSHOOT[strength]);
    const span = Math.max(WHITE * topLevel, highest / HEADROOM, shared / (GROUND * raised));
    const soft = highest > span * (1 + 1e-6) ? { clip: 'soft' } : {};
    add(layer('levels', each.map((c) => (
      { black: significant(blacks[c], 6), mid: 0.5, white: significant(blacks[c] + span, 6) })), {
      ...soft,
      note: `Black and white points: ${colour ? `each ${narrow ? 'line' : 'channel'}’s background` : 'the background'} `
        + `goes just above black${colour && !narrow ? ', which makes it neutral' : ''}.${soft.clip
          ? ' Clips softly, keeping what is above white for the layers below.' : ''}`,
    }));

    // 2. The stretch. The background goes to a brightness above the one asked for, by
    // more the harder the stretch; the curve's shape is chosen for where that leaves the
    // bright end of the object: the brightness of a pixel's highest channel there.
    // With a core, the top of the body is to go lower than the bright end otherwise would.
    const under = core ? Math.max(core.from[strength], core.peak[strength] - CORE_RATE * toCore) : 1;
    const aimed = Math.max(raised + 0.1, Math.min(ceiling, under - LEAD) - aim);
    const ground = each.map((c) => Math.max(probe.median(sets.background, c), 1e-9));
    let flattest; // the curve is as flat at the top as it can be made: aiming lower changes nothing
    let stretch;
    if (!narrow) {
      // One curve for every channel: their backgrounds are at the same level.
      const fitted = fitGhs(ground.reduce((sum, v) => sum + v, 0) / channels, raised,
        [[probe.median(brightOf(sets.all), 'value'), aimed]]);
      flattest = fitted.intensity >= INTENSITY[1];
      add(stretch = layer('ghs', fitted, soft));
    } else {
      // Each line has a stretch of its own. The strongest (the one that reaches furthest
      // above its background) is fitted as above. The same shape of curve would leave the
      // others as much fainter as they were shot; the colour boost says how far towards the
      // same brightness as the strongest they are brought instead.
      const high = each.map((c) => probe.median(brightOf(sets.channel[c]), c));
      const strongest = each.reduce((best, c) => (high[c] / ground[c] > high[best] / ground[best] ? c : best), 0);
      const first = fitGhs(ground[strongest], raised, [[high[strongest], aimed]]);
      flattest = first.intensity >= INTENSITY[1];
      add(stretch = layer('ghs', each.map((c) => {
        if (c === strongest) return first;
        const asShot = ghsThrough(first.intensity, ground[c], raised).fn(high[c]);
        return fitGhs(ground[c], raised, [[high[c], asShot + boost * (aimed - asShot)]]);
      }), soft));
    }
    stretch.note = `The stretch${narrow ? ', with a curve for each line' : ''}: brings up what is faint`
      + `${narrow && boost > 0 ? ', and the fainter lines towards the strongest' : ''}.`;

    // 3. Contrast, one curve for every channel. The background comes down to the
    // brightness asked for: below it the curve is flatter than above, which is the toe
    // that keeps the dark half of the noise quiet. The middle of the object is moved
    // towards where the target wants it, as far as the steepening allowed will take it.
    //
    // Left to itself the curve would go on from there to white in a straight line, and
    // everything the stretch has left near white or above it would be white. So from the
    // target's crest up it is made to climb slowly instead, past white where the stretch
    // has left anything there, and reach white only with the brightest of the data: the
    // levels between are spread evenly by their ratios, so that every part of a star has
    // its share of the brightness. If the top of the body of the object would be above the
    // crest, it is brought down to it. A core that would come out brighter than it is
    // wanted is put where it is wanted, just short of white, and the top of the body lower
    // than the crest, which leaves the core more of the brightness. Where little is
    // brighter than the top of the body there is no need to leave room for it: the crest is
    // higher and white is not reached at all.
    let topWanted;
    let cored;
    {
      const from = each.reduce((sum, c) => sum + probe.median(sets.background, c), 0) / channels;
      const body = probe.median(sets.all.body, 'value');
      const bright = probe.median(brightOf(sets.all), 'value');
      const top = probe.median(topOf(sets.all), 'value');
      const centre = core ? probe.median(sets.core, 'value') : 0;
      // Where the stretch has left each level above the top of the body.
      const left = doubled.map((_, j) => probe.value(ladder + j));
      const total = toCore + toEnd;

      // The curve left to itself: up to the bright end of the object, and straight on from
      // there to white.
      const points = [[0, 0], [from, Math.min(from, wanted)]];
      let moved = null;
      let brightTo = null;
      if (body - from >= GAP / 2 && body < 1) {
        moved = clamp(recipe.body[strength], wanted + 0.8 * (body - from), wanted + recipe.slope[strength] * (body - from));
        if (bright - body >= GAP && Math.min(top, 1) - bright >= GAP) {
          // The bright end follows half as far, keeps at least half its lead, and goes no
          // higher than the target wants it.
          brightTo = clamp(bright + 0.5 * (moved - body), moved + 0.5 * (bright - body), Math.max(bright, ceiling));
        }
      }
      const [px, py] = brightTo !== null ? [bright, brightTo] : moved !== null ? [body, moved] : points[1];
      const natural = (x) => (px < 1 ? py + ((x - px) * (1 - py)) / (1 - px) : 1);

      const peak = core ? core.peak[strength] - room : 1;
      cored = Boolean(core) && natural(centre) > peak;
      topWanted = cored ? under : clamp(TOP - RATE * total, recipe.crest[strength], TOP);
      const crest = topWanted - room;
      // The slow climb starts with the top of the body of the object, brought down to the
      // crest, or further up: where the curve left to itself reaches the crest.
      const pressed = natural(top) >= crest;
      if (pressed) {
        // What is below the top stays below it, and not so near as to leave the curve flat.
        if (moved !== null) moved = Math.min(moved, crest - GAP);
        if (brightTo !== null) brightTo = Math.min(brightTo, crest - Math.max(GAP / 2, LEAST_SLOPE * (top - bright)));
      }
      if (moved !== null) points.push([body, moved]);
      if (brightTo !== null) points.push([bright, brightTo]);
      const start = pressed ? top : px + ((crest - py) * (1 - px)) / (1 - py);
      const first = pressed ? 0 : along(left, doubled, start);

      let note = `Contrast: takes the background down to the brightness asked for${
        moved !== null ? ` and sets how bright the ${noun} is` : ''}.`;
      let curve;
      if (!cored && first >= total - 1e-6) {
        // Nothing comes out above the crest: the curve is left to itself.
        curve = curvePoints([...points, [1, 1]]);
      } else {
        const kept = [cored ? 'the core' : '', stars ? 'the stars' : ''].filter(Boolean);
        note += ` Its top climbs slowly, so that ${kept.join(' and ') || 'the brightest parts'} ${
          kept.length === 1 && cored ? 'is' : 'are'} graded up to white and not burnt out.`;
        points.push([start, crest]);
        /** Points at even steps between two levels: `a` and `b` doublings above the top. */
        const rungs = (a, b, fromY, toY) => {
          const count = clamp(Math.round((b - a) / RUNG) - 1, 0, MOST_RUNGS);
          for (let k = 1; k <= count; k++) {
            const t = k / (count + 1);
            points.push([along(doubled, left, a + (b - a) * t), fromY + (toY - fromY) * t]);
          }
        };
        let reached = first;
        let height = crest;
        if (cored) {
          rungs(Math.min(first, toCore), toCore, crest, peak);
          reached = toCore;
          height = peak;
          points.push([centre, height]);
        }
        // (What is burnt out in the data is white, however little above the rest it is.)
        const endTo = Math.max(...endAt) >= 1 ? 1 : Math.min(1, height + RATE * (total - reached));
        rungs(reached, total, height, endTo);
        curve = spaced(points);
        // The curve ends with the brightest of the data, whatever is too near it to stay.
        const end = [fixed(left.at(-1), 4), fixed(endTo, 4)];
        while (curve.length > 2 && (end[0] - curve.at(-1)[0] < GAP / 2 || curve.at(-1)[1] > end[1])) curve.pop();
        if (end[0] - curve.at(-1)[0] >= GAP / 2) curve.push(end);
        const [[x0, y0], [x1, y1]] = curve.slice(-2);
        if (y1 < 1) {
          // Short of white: beyond the data the curve climbs on as it was climbing (but no
          // further than a softly clipped layer hands anything on).
          const climb = Math.max((y1 - y0) / (x1 - x0), (1 - y1) / Math.max(GAP, LIMIT - x1));
          curve.push([fixed(Math.max(x1 + GAP / 2, x1 + (1 - y1) / climb), 4), 1]);
        }
      }
      if (soft.clip || curve.some(([x, y]) => Math.abs(x - y) >= 0.005)) {
        add(layer('curves', { points: curve }, { note }));
        stretch.note += ' The background is left brighter than asked for: the Curves layer below takes it down again.';
      }
      if (soft.clip) stretch.note += ' Clips softly too.';
    }
    // The pixels as the curve leaves them, to see afterwards what the rest does to them.
    const curved = { layers: layers.length, planes: probe.planes.map((plane) => Float64Array.from(plane)) };

    /** Where things are now: the top of the background's noise, and the parts of the object. */
    const levelsNow = () => {
      const { median, sigma } = probe.spread(sets.background, level);
      return {
        pivot: median + PIVOT_SIGMAS * sigma,
        dim: probe.median(sets.all.dim, level),
        body: probe.median(sets.all.body, level),
        bright: probe.median(brightOf(sets.all), level),
      };
    };
    /** The range of a mask of everything from the bright end of the object up: the stars. */
    const highlights = (bright) => {
      const from = clamp(bright, 0.55, 0.8);
      return [from, Math.min(1, from + 0.15)];
    };

    // 4. Colour. Two Levels layers: the first darkens each channel by itself, which
    // spreads the channels of a coloured pixel apart; the second brightens the luminance
    // by exactly as much, which keeps them apart. A grey pixel ends where it began. With
    // stars, it is kept off them: their colour is in their fringes.
    if (boost > 0) {
      const mid = fixed(0.5 + (narrow ? 0.2 : 0.25) * boost, 4);
      const pair = [
        layer('levels', { black: 0, mid, white: 1 }, {
          note: 'Colour, first half: darkens each channel by itself, which spreads the channels of a coloured pixel apart.',
        }),
        layer('levels', { black: 0, mid: 1 - mid, white: 1 }, {
          ...tone,
          note: 'Colour, second half: brightens the luminance by as much, so greys end where they began and colours are stronger.',
        }),
      ];
      if (stars) {
        const [from, to] = highlights(levelsNow().bright);
        add(mask({ range: [0, 0, fixed(from, 4), fixed(to, 4)] },
          'Selects everything but the stars, to keep the two colour layers below off them.'), ...pair);
      } else {
        add(...pair);
      }
    }

    // 5. A colour of the filters' own.
    if (filters.hue) {
      const { pivot } = levelsNow();
      const range = [fixed(pivot, 4), fixed(Math.min(1, pivot + 0.05), 4), 1, 1];
      if (filters.hue === 'teal') {
        // OIII, in green and blue alike, is the fainter line: bring it out beside the red.
        const gain = 0.1 + 0.3 * boost;
        add(mask({ range, hueOn: true, hue: 180, hueWidth: 80, hueSoft: 40, saturation: 0.15 },
          'Selects the teal of OIII, wherever it is above the noise of the background.'),
        layer('curves', { points: curvePoints([[0, 0], [0.3, 0.3 * (1 + gain)], [1, 1]]) }, {
          ...tone, note: 'Lifts what is selected, so that OIII, the fainter line, shows beside the red.',
        }));
      } else {
        // Hα, in green, is the strongest line by far: where it is all there is the picture
        // is green, and taking green down there lets the other two lines show.
        const down = fixed(1 - (0.15 + 0.25 * boost), 4);
        const straight = { points: [[0, 0], [1, 1]] };
        add(mask({ range, hueOn: true, hue: 120, hueWidth: 70, hueSoft: 35, saturation: 0.1 },
          'Selects green: where Hα, the strongest line, is all there is.'),
        layer('curves', [straight, { points: [[0, 0], [1, down]] }, straight], {
          note: 'Takes green down where it is selected, which lets the other two lines show: gold in place of green.',
        }));
      }
    }

    // 6. The dim parts of the object, raised towards its middle: through a mask of the
    // levels between the background and the middle, softened so that it follows the object
    // and not its noise. With stars, what is near one is taken out of the mask.
    const lift = recipe.lift[strength];
    if (lift > 0) {
      const { pivot, dim, body, bright } = levelsNow();
      if (body - pivot >= GAP) {
        const full = Math.max(dim, pivot + GAP / 2);
        const upTo = Math.max(body, full + GAP / 2);
        const gone = Math.min(1, upTo + Math.max(0.05, 0.6 * (bright - body)));
        const group = [mask({ range: [pivot, full, upTo, gone].map((v) => fixed(v, 4)), blur: analysis.blur },
          `Selects the dim parts of the ${noun}, between the background and its middle: blurred, to follow the ${noun} and not its noise.`)];
        if (stars) {
          const [from, to] = highlights(bright);
          group.push(mask({
            range: [fixed(from, 4), fixed(to, 4), 1, 1], blur: Math.min(BLUR_MAX, 3 * analysis.blur), combine: 'subtract',
          }, 'Takes the stars, and what is near them, out of that selection.'));
        }
        group.push(layer('curves', {
          points: curvePoints([[0, 0], [full, full + lift * (upTo - full)], [gone, gone], [1, 1]]),
        }, { ...tone, note: `Raises the dim parts that are selected towards the middle of the ${noun}.` }));
        add(...group);
      }
    }

    // Whatever is added below the stack afterwards acts on the whole picture.
    if (masked) add(layer('unmask', {}, { note: 'Ends the masks: layers added below act on the whole picture.' }));
    // How far over the bright end is, which the stretch can bring down unless it is as flat
    // as can be; and the top of the body, the core, and whatever has been taken to white
    // that is not the brightest of the data, which the curve can make room for.
    return {
      layers,
      bright: flattest ? 0 : probe.median(brightOf(sets.all), 'value') - ceiling - CEILING_SLACK,
      top: Math.max(probe.median(topOf(sets.all), 'value') - topWanted - CEILING_SLACK,
        cored ? probe.median(sets.core, 'value') - core.peak[strength] - CEILING_SLACK : -1,
        spill()),
    };

    /**
     * How much lower the curve would have to leave the brightest pixels for the layers
     * after it not to take them to white. Those that have finished at white are taken
     * through those layers again without the clipping, to see how far past white they go.
     */
    function spill() {
      const rest = layers.slice(curved.layers);
      if (!rest.length) return -1;
      const n = analysis.probe.n; // the image's own pixels: not the ladder
      const source = analysis.probe.planes;
      const least = endAt.map((v) => SHORT * v);
      const taken = [];
      let count = 0;
      for (let i = 0; i < n; i++) {
        // Not those that are the brightest of the data: white is where they belong.
        let short = true;
        let white = false;
        for (let c = 0; c < channels; c++) {
          if (source[c][i] >= least[c]) short = false;
          if (probe.planes[c][i] > SPILL) white = true;
        }
        if (!short) continue;
        count++;
        if (white) taken.push(i);
      }
      const few = count - 1 - Math.round((1 - 1 / SPILL_FEW) * (count - 1));
      if (taken.length <= few) return -1;
      const planes = curved.planes.map((plane) => Float64Array.from(taken, (i) => plane[i]));
      const valueOf = (i) => {
        let value = planes[0][i];
        for (let c = 1; c < channels; c++) if (planes[c][i] > value) value = planes[c][i];
        return value;
      };
      const lower = Float64Array.from(taken, (_, i) => valueOf(i));
      const soft = rest.map((made) => (made.type === 'mask' || made.type === 'unmask' ? made : { ...made, clip: 'soft' }));
      applyOps(compileStack(soft, channels), planes, taken.length);
      for (let i = 0; i < lower.length; i++) {
        const after = valueOf(i);
        lower[i] = after > SPILL ? lower[i] * (1 - SPILL / after) : 0;
      }
      // The brightest but for the few.
      return lower.sort()[lower.length - 1 - few] || -1;
    }
  }
}
