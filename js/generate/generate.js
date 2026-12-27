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
//   Levels    the black point: the background of every channel just above black
//   GHS       the stretch, with a curve chosen for how far above the background the
//             object reaches. It takes the background brighter than it is wanted: how far
//             a stretch can raise what is just above the background goes with how bright
//             it makes the background itself
//   Curves    the background back down to the brightness asked for, which gives the
//             picture its toe, and the body of the object to where the target wants it
//   Levels ×2 colour
//   Mask …    lifts and corrections for the target and the filters, each through a mask
//   Unmask
// Every one is an ordinary layer that can be changed afterwards.
//
// A galaxy has a core many times brighter than the rest of it, and a stretch that shows
// its arms takes the core to white. So that it does not: the Levels layer is given a white
// point as well, at the top of the body of the galaxy, and it and the stretch clip softly.
// The core and the stars then come out of the stretch above white, in proportion and with
// nothing lost, and the Curves layer brings them back under it: its points run on past
// white to the peak of the core, which it puts just short of white, with the levels of
// the core spread evenly below.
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
 *   background  the background brightness to start from
 *   colour      the colour boost to start from, for a picture taken through broadband filters
 *   bright      where the stretch puts the bright end of the object
 *   body        where the contrast curve tries to put the middle of the object,
 *   slope       and the most it may steepen the picture above the background to do it
 *   lift        how far the dim parts are then raised towards the middle (0: not at all)
 *   core        for a target with a core to be kept from burning out: where the top of the
 *               body of the object is put (`from`), which leaves the brightness above it
 *               for the core, and where the peak of the core is put (`peak`)
 */
export const TARGETS = {
  galaxy: {
    label: 'Galaxy',
    background: 0.08,
    colour: 0.4,
    bright: [0.7, 0.78, 0.84],
    body: [0.22, 0.28, 0.35],
    slope: [1.1, 1.4, 1.7],
    lift: [0.15, 0.3, 0.45],
    core: { from: [0.62, 0.68, 0.74], peak: [0.9, 0.93, 0.95] },
  },
  reflection: {
    label: 'Reflection nebula',
    background: 0.11,
    colour: 0.5,
    bright: [0.68, 0.76, 0.84],
    body: [0.26, 0.33, 0.4],
    slope: [1.1, 1.4, 1.7],
    lift: [0.2, 0.35, 0.5],
    core: null,
  },
  emission: {
    label: 'Emission nebula',
    background: 0.1,
    colour: 0.35,
    bright: [0.72, 0.8, 0.88],
    body: [0.3, 0.38, 0.46],
    slope: [1.2, 1.5, 1.8],
    lift: [0, 0, 0.25],
    core: null,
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
/** The most that the very brightest of the object may come to: short of white. */
const TOP = 0.97;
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
 * A core is kept if its peak is at least this many times as far above black as the top of
 * the body of the object: less than that and the stretch does not burn it out.
 */
const CORE_LEAST = 3;
/**
 * The most times as bright as white that the white point leaves the peak of a core. A
 * layer that clips softly keeps what is up to LIMIT times white (see ../stretch/domain.js),
 * and the stars that are brighter than the core need some of that.
 */
const CORE_HEADROOM = 12;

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

/** A layer as Stack.load() takes it. `params` is one object, or one for each channel. */
function makeLayer(channels, type, params, { mode = 'rgb', weights = 'rec709', clip = 'hard' } = {}) {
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
  };
}

/** The pixels being followed: the analysis's probe, taken through the layers so far. */
class Probe {
  constructor({ n, planes, sets }) {
    this.n = n;
    this.planes = planes.map((plane) => Float64Array.from(plane));
    this.sets = sets;
    this.scratch = new Float64Array(n);
    // The layers at the end of the stack so far that clip softly, and the pixels as they
    // were before them. What such layers leave outside 0 to 1 is for the layers after
    // them, but pixels are taken into a run clipped, as an image is: so those layers are
    // run again together with whatever follows.
    this.open = null;
  }

  /** Take the pixels through more layers. */
  run(layers, channels) {
    let all = layers;
    if (this.open) {
      all = [...this.open.layers, ...layers];
      this.planes.forEach((plane, c) => plane.set(this.open.planes[c]));
    }
    if (all.at(-1).clip === 'soft') {
      this.open ??= { planes: this.planes.map((plane) => Float64Array.from(plane)) };
      this.open.layers = all;
    } else {
      this.open = null;
    }
    applyOps(compileStack(all, channels), this.planes, this.n);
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

/**
 * Generate a stack for the image that `analysis` (see analyse.js) is of.
 * `options` is { target, filters, strength, background, stars, colour }: a key of TARGETS,
 * a key of FILTERS, one of STRENGTHS, the background brightness wanted, one of STARS, and
 * the colour boost from 0 to 1. Anything left out is as defaultOptions gives it. Returns
 * the layers, as Stack.load() takes them.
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
  if (analysis.empty) return [layer('levels', layerTypes.levels.defaults())];

  const ceiling = recipe.bright[strength] - (stars ? STAR_HEADROOM : 0);
  let lower = 0;
  let built;
  for (let pass = 0; pass < PASSES; pass++) {
    built = build(lower);
    if (built.over <= 0 || built.stuck) break;
    lower += built.over;
  }
  return built.layers;

  /**
   * The stack with its stretch aiming `aim` below the ceiling. Returns its layers, how far
   * `over` where it should be the bright end has finished, and whether aiming lower
   * would change nothing (`stuck`).
   */
  function build(aim) {
    // The luminance that masks select by, and that the layers under them work on (they
    // change a pixel by little, and keep its colour). Narrowband channels count alike: by
    // the usual weights a picture that is all red would be nearly black.
    const weights = narrow ? 'equal' : 'rec709';
    const level = colour ? LUMINANCE_WEIGHTS[weights] : 0;
    const tone = { mode: 'luminance', weights };

    const layers = [];
    const probe = new Probe(analysis.probe);
    const { sets } = probe;
    // 1. Black point. Each channel's background is left a few sigmas of its noise above
    // black (more where the dark end reaches further), so that none of it is clipped. Where
    // the stretch is of luminance the channels are left the same distance above, which
    // makes the background neutral; where each channel has a stretch of its own, that will.
    const each = Array.from({ length: channels }, (_, c) => c);
    const pedestals = each.map((c) => clamp(analysis.background[c] - analysis.floor[c],
      Math.max(MIN_PEDESTAL, PEDESTAL_SIGMAS[strength] * analysis.noise[c]),
      analysis.skyless ? 1 : Math.max(MIN_PEDESTAL, PEDESTAL_LIMIT * analysis.noise[c])));
    const shared = Math.max(...pedestals);
    const blacks = each.map((c) => analysis.background[c] - (narrow ? pedestals[c] : shared));
    // A core to keep: one whose peak is far above the top of the body of the object (the
    // brightest of it short of the core), both taken from black.
    const black = blacks.reduce((sum, v) => sum + v, 0) / channels;
    const bodyTop = probe.median(sets.all.topStars, 'value') - black;
    const corePeak = recipe.core && sets.core ? probe.median(sets.core, 'value') - black : 0;
    const keep = corePeak >= CORE_LEAST * bodyTop && bodyTop > 0 ? recipe.core : null;
    const soft = keep ? { clip: 'soft' } : {};
    // The bright end of the object and the very top of it. Stars, and a core, are brighter
    // than either, so with those the two are looked for lower down.
    const brightOf = (group) => (stars || keep ? group.brightStars : group.bright);
    const topOf = (group) => (stars || keep ? group.topStars : group.top);
    const add = (...group) => {
      layers.push(...group);
      probe.run(group, channels);
    };
    let masked = false;
    const mask = (params) => {
      masked = true;
      return layer('mask', { ...layerTypes.mask.defaults(), ...params }, { weights });
    };

    if (keep) {
      // The white point goes at the top of the body, or as far above it as keeps the peak
      // within what a softly clipped layer hands on. All the channels are scaled alike.
      const span = Math.max(bodyTop, corePeak / CORE_HEADROOM);
      add(layer('levels', each.map((c) => (
        { black: significant(blacks[c], 6), mid: 0.5, white: significant(blacks[c] + span, 6) })), soft));
    } else {
      add(layer('levels', each.map((c) => {
        const pedestal = narrow ? pedestals[c] : shared;
        return { black: significant((analysis.background[c] - pedestal) / (1 - pedestal), 6), mid: 0.5, white: 1 };
      })));
    }

    // 2. The stretch. The background goes to a brightness above the one asked for, by
    // more the harder the stretch; the curve's shape is chosen for where that leaves the
    // bright end of the object: the brightness of a pixel's highest channel there. With a
    // core to keep, the very top is not held under white: it is brought back afterwards.
    const raised = Math.min(BRIGHTEST_BACKGROUND, wanted + OVERSHOOT[strength]);
    const aimed = Math.max(raised + 0.1, ceiling - aim);
    const aimedTop = Math.max(raised + 0.2, TOP - aim);
    const ground = each.map((c) => Math.max(probe.median(sets.background, c), 1e-9));
    let flattest; // the curve is as flat at the top as it can be made: aiming lower changes nothing
    const limits = (bright, top) => (keep ? [[bright, aimed]] : [[bright, aimed], [top, aimedTop]]);
    // Where the core's levels are before the stretch, to find the middle of them after it.
    const coreBefore = keep && each.map((c) => [
      Math.max(probe.median(topOf(sets.all), c), 1e-9), Math.max(probe.median(sets.core, c), 1e-9),
    ]);
    let stretches; // the stretch of each channel
    if (!narrow) {
      // One curve for every channel: their backgrounds are at the same level.
      const fitted = fitGhs(ground.reduce((sum, v) => sum + v, 0) / channels, raised,
        limits(probe.median(brightOf(sets.all), 'value'), probe.median(topOf(sets.all), 'value')));
      flattest = fitted.intensity >= INTENSITY[1];
      stretches = each.map(() => fitted);
      add(layer('ghs', fitted, soft));
    } else {
      // Each line has a stretch of its own. The strongest (the one that reaches furthest
      // above its background) is fitted as above. The same shape of curve would leave the
      // others as much fainter as they were shot; the colour boost says how far towards the
      // same brightness as the strongest they are brought instead.
      const high = each.map((c) => probe.median(brightOf(sets.channel[c]), c));
      const highest = each.map((c) => probe.median(topOf(sets.channel[c]), c));
      const strongest = each.reduce((best, c) => (high[c] / ground[c] > high[best] / ground[best] ? c : best), 0);
      const first = fitGhs(ground[strongest], raised, limits(high[strongest], highest[strongest]));
      flattest = first.intensity >= INTENSITY[1];
      stretches = each.map((c) => {
        if (c === strongest) return first;
        const asShot = ghsThrough(first.intensity, ground[c], raised).fn(high[c]);
        return fitGhs(ground[c], raised,
          [[high[c], asShot + boost * (aimed - asShot)], ...limits(high[c], highest[c]).slice(1)]);
      });
      add(layer('ghs', stretches, soft));
    }

    // 3. Contrast, one curve for every channel. The background comes down to the
    // brightness asked for: below it the curve is flatter than above, which is the toe
    // that keeps the dark half of the noise quiet. The middle of the object is moved
    // towards where the target wants it, as far as the steepening allowed will take it.
    //
    // With a core to keep, the curve goes on past white, where the stretch has left the
    // core and the stars. The top of the body and the peak of the core are put where the
    // target wants them and the level midway between the two (in the ratio of their
    // brightness, as the eye takes it) midway between those, so that every part of the
    // core has its share of what is left below white. Above the peak the curve climbs on
    // as it was climbing, and what it takes to white is white.
    {
      const from = each.reduce((sum, c) => sum + probe.median(sets.background, c), 0) / channels;
      const body = probe.median(sets.all.body, 'value');
      const bright = probe.median(brightOf(sets.all), 'value');
      const top = keep ? probe.median(topOf(sets.all), 'value') : 1;
      const topTo = keep ? keep.from[strength] - aim : 1;
      const points = [[0, 0], [from, Math.min(from, wanted)]];
      if (body - from >= GAP / 2) {
        const moved = Math.min(topTo - GAP, clamp(recipe.body[strength],
          wanted + 0.8 * (body - from), wanted + recipe.slope[strength] * (body - from)));
        points.push([body, moved]);
        if (bright - body >= GAP && top - bright >= GAP) {
          // The bright end follows half as far, keeps at least half its lead, and goes no
          // higher than the target wants it.
          points.push([bright, Math.min(topTo - GAP / 2,
            clamp(bright + 0.5 * (moved - body), moved + 0.5 * (bright - body), Math.max(bright, ceiling)))]);
        }
      }
      if (keep) {
        const fns = stretches.map((params) => ghs.compile(params));
        const peak = probe.median(sets.core, 'value');
        const peakTo = keep.peak[strength] - aim;
        const middle = clamp(Math.max(...each.map((c) => fns[c](Math.sqrt(coreBefore[c][0] * coreBefore[c][1])))), top, peak);
        const shoulder = spaced([...points, [top, topTo], [middle, (topTo + peakTo) / 2], [peak, peakTo]]);
        const [[x0, y0], [x1, y1]] = shoulder.slice(-2);
        // (No further than a softly clipped layer hands anything on.)
        const climb = Math.max((y1 - y0) / (x1 - x0), (1 - y1) / Math.max(GAP, LIMIT - x1));
        add(layer('curves', { points: [...shoulder, [fixed(Math.max(x1 + GAP / 2, x1 + (1 - y1) / climb), 4), 1]] }));
      } else {
        points.push([1, 1]);
        const curve = curvePoints(points);
        if (curve.some(([x, y]) => Math.abs(x - y) >= 0.005)) add(layer('curves', { points: curve }));
      }
    }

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
        layer('levels', { black: 0, mid, white: 1 }),
        layer('levels', { black: 0, mid: 1 - mid, white: 1 }, tone),
      ];
      if (stars) {
        const [from, to] = highlights(levelsNow().bright);
        add(mask({ range: [0, 0, fixed(from, 4), fixed(to, 4)] }), ...pair);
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
        add(mask({ range, hueOn: true, hue: 180, hueWidth: 80, hueSoft: 40, saturation: 0.15 }),
          layer('curves', { points: curvePoints([[0, 0], [0.3, 0.3 * (1 + gain)], [1, 1]]) }, tone));
      } else {
        // Hα, in green, is the strongest line by far: where it is all there is the picture
        // is green, and taking green down there lets the other two lines show.
        const down = fixed(1 - (0.15 + 0.25 * boost), 4);
        const straight = { points: [[0, 0], [1, 1]] };
        add(mask({ range, hueOn: true, hue: 120, hueWidth: 70, hueSoft: 35, saturation: 0.1 }),
          layer('curves', [straight, { points: [[0, 0], [1, down]] }, straight]));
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
        const group = [mask({ range: [pivot, full, upTo, gone].map((v) => fixed(v, 4)), blur: analysis.blur })];
        if (stars) {
          const [from, to] = highlights(bright);
          group.push(mask({
            range: [fixed(from, 4), fixed(to, 4), 1, 1], blur: Math.min(BLUR_MAX, 3 * analysis.blur), combine: 'subtract',
          }));
        }
        group.push(layer('curves', {
          points: curvePoints([[0, 0], [full, full + lift * (upTo - full)], [gone, gone], [1, 1]]),
        }, tone));
        add(...group);
      }
    }

    // Whatever is added below the stack afterwards acts on the whole picture.
    if (masked) add(layer('unmask', {}));
    const over = [
      probe.median(brightOf(sets.all), 'value') - ceiling - CEILING_SLACK,
      probe.median(topOf(sets.all), 'value') - TOP,
    ];
    if (keep) over.push(probe.median(sets.core, 'value') - keep.peak[strength] - CEILING_SLACK);
    // With a core, aiming lower brings the top of the curve down whatever the stretch does.
    return { layers, over: Math.max(...over), stuck: flattest && !keep };
  }
}
