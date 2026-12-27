// Measurements of a linear image, for the stack generator (generate.js) to fit layers to.
//
// What a stretch has to know about a picture is where its background sits and how noisy
// that is, and how far above it the object reaches. All of it is found from a sample of
// the image's pixels, scattered evenly over the frame:
//
//   noise       per channel, how far single pixels scatter: the spread of the difference
//               between a pixel and the mean of its surroundings, over the darker half of
//               the frame. Nothing as broad as nebulosity comes into that.
//   background  per channel, the level of the sky: the first peak of the histogram coming
//               up from the dark side. That is the median in a picture that is mostly sky,
//               but not in one that a nebula half fills, where the median is nebula. If
//               that peak is far wider than the noise could make it, it is not sky at all
//               (the object fills the frame, or the sky has a gradient), and the darkest
//               few percent of the picture are taken for the background instead.
//   floor       per channel, the level that one pixel in a thousand is below: how far the
//               dark end reaches, where it reaches further than the noise would take it.
//   sets        groups of the sampled pixels that the generator follows through the stack
//               it is building: the background, and the object's dim, middling, bright
//               and brightest parts, for the pixel as a whole and for each channel by itself. They are
//               chosen by each pixel's surroundings (the mean of a small box about it), in
//               which faint nebulosity stands clear of the noise as it does to the eye,
//               and hold the pixels' own values.
//   stars       whether the picture has stars in it: small, sharp peaks are counted in
//               tiles spread over the frame.
//   core        the brightest part of the picture that is wider than a star, such as the
//               middle of a galaxy or of a bright nebula: where it is and how bright. Its
//               pixels are a set to follow too.
//   top         per channel, the brightest that the data gets: 1 where anything is burnt
//               out, which stars often are.
//
// Nothing here touches the page: it is given an image as loaded (see io/load.js) and
// returns numbers.

import { ONE, ZERO, computeHistograms, nodeValue } from '../stretch/domain.js';

const SAMPLE_COUNT = 1 << 17;
const BOX = 3; // the surroundings of a sample are the (2 × BOX + 1)² pixels about it
const SET_SIZE = 2048; // pixels kept of each part of the object
const BACKGROUND_SIZE = 4096; // and of the background
const MIN_BAND = 24; // a part of the object is never fewer of the sampled pixels than this
const MIN_NOISE = 1e-6;

/**
 * What counts as the object: a sample whose surroundings stand above the background by
 * this many sigmas of their own noise, and by OBJECT_NOISE of a single pixel's, which is
 * about what shows in a picture.
 */
const OBJECT_SIGMAS = 4;
const OBJECT_NOISE = 1;
/** Sigmas within which every channel must be for a sample to be background. */
const BACKGROUND_SIGMAS = 2;
/** The share of the picture taken for background where there is no sky to find. */
const DARKEST = 0.02;
/** With too little object to measure, the brightest of the frame stands in for it. */
const MIN_OBJECT = 0.001; // of the frame
const STAND_IN = 0.01; // of the frame

/**
 * The parts of the object, as ranges of its pixels ranked by brightness: `bright` is its
 * bright end, which a stretch places, and `top` the very brightest of it, which a stretch
 * must not burn out. Where there are stars they are the brightest of all, so both are
 * looked for lower down.
 */
const PARTS = {
  dim: [0.15, 0.35],
  body: [0.4, 0.6],
  bright: [0.96, 0.995],
  brightStars: [0.86, 0.95],
  top: [0.997, 0.9995],
  topStars: [0.97, 0.99],
};

const STAR_GRID = 8; // tiles each way
const STAR_TILE = 128; // pixels each way, at most
const STAR_EDGE = 7; // pixels of a tile's edge in which no star is looked for
const STAR_SIGMAS = 8;
const STAR_RING = 6; // pixels from a star's peak at which it has faded: its surroundings
const STAR_INNER = 3; // and at which it must be well on the way
/** Stars to the megapixel from which a picture is taken to have stars. */
const STARS_PRESENT = 40;

const CORE_BLOCK = 32; // pixels each way: wider than a star that is not burnt out
const CORE_FINER = 8; // the blocks by which the brightest part of that block is closed in on
const CORE_TRIES = 8; // the brightest places to try
/** From here up a block is burnt out: a star, or a core with nothing left in it to keep. */
const CORE_BURNT = 0.95;
/** Sigmas of noise above the background that a core must reach. */
const CORE_SIGMAS = 20;
/**
 * What tells a core from a star and the glow about it. A core is wide if the blocks around
 * its brightest hold up this share of how far that one stands above the background
 * (CORE_WIDE). A star whose glow fills a block is burnt out, and its glow is gone a block
 * away: so something that is not wide, with a pixel burnt out in it, is a star. And a wide
 * core may have stars in front of it: within it a peak is taken for one unless the smaller
 * blocks around it hold up this share of how far it stands above the block it is in
 * (CORE_HELD).
 */
const CORE_WIDE = 0.22;
const CORE_HELD = 0.07;
/**
 * A core that has a peak (the nucleus of a galaxy) is taken by its peak: the brightest
 * few pixels (CORE_PEAK) of the brightest block of CORE_PEAK_BLOCK pixels about it, of
 * which the middle one is taken, so that one bad pixel is not the peak. But not a peak
 * that is more than CORE_PEAKED times as bright as what it stands in: that is a star.
 */
const CORE_PEAK_BLOCK = 4;
const CORE_PEAK = 4;
const CORE_PEAKED = 2.5;

/** The pixels that must reach a level for it to be the top of the data: fewer are flaws. */
const TOP_PIXELS = 3;

const cache = new WeakMap();

/** The measurements of an image (see above), worked out once. */
export function analyseImage(image) {
  let found = cache.get(image);
  if (!found) cache.set(image, found = analyse(image));
  return found;
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

/** How many of the sorted values are below `value`. */
function countBelow(sorted, value) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Sampled pixels: one from each of SAMPLE_COUNT equal runs of the image, at a scrambled
 * place within its run. A pixel that is 0 in every channel is no part of the picture (the
 * border left by stacking) and is passed over. Returns the number kept, their own values
 * per channel (`raw`), and the mean of each one's surroundings (`smooth`).
 */
function takeSample(image) {
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const count = Math.min(SAMPLE_COUNT, pixels);
  const raw = Array.from({ length: channels }, () => new Float64Array(count));
  const smooth = Array.from({ length: channels }, () => new Float64Array(count));
  let n = 0;
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * pixels) / count);
    const length = Math.max(1, Math.floor(((i + 1) * pixels) / count) - start);
    const index = start + ((Math.imul(i, 0x9e3779b1) >>> 0) % length);
    let lit = false;
    for (let c = 0; c < channels; c++) {
      const v = data[c * pixels + index];
      raw[c][n] = v > 0 ? (v < 1 ? v : 1) : 0;
      if (v > 0) lit = true;
    }
    if (!lit) continue;
    const x = index % width;
    const y = (index - x) / width;
    const x0 = Math.max(0, x - BOX);
    const x1 = Math.min(width - 1, x + BOX);
    const y0 = Math.max(0, y - BOX);
    const y1 = Math.min(height - 1, y + BOX);
    for (let c = 0; c < channels; c++) {
      let sum = 0;
      let used = 0;
      for (let row = y0; row <= y1; row++) {
        const base = c * pixels + row * width;
        for (let column = x0; column <= x1; column++) {
          const v = data[base + column];
          if (v > 0) {
            sum += v < 1 ? v : 1;
            used++;
          }
        }
      }
      smooth[c][n] = used ? sum / used : raw[c][n];
    }
    n++;
  }
  return { n, raw: raw.map((plane) => plane.subarray(0, n)), smooth: smooth.map((plane) => plane.subarray(0, n)) };
}

/**
 * The level of the first peak of the values' histogram, coming up from the dark side, that
 * is a fair share as high as the highest: the sky, where there is any.
 */
function firstPeak(sorted) {
  const lo = quantile(sorted, 0.001);
  const hi = quantile(sorted, 0.9);
  // A first idea of the sky's spread, from how the darkest tenth is spaced.
  const scale = (quantile(sorted, 0.1) - quantile(sorted, 0.025)) / 0.678;
  if (!(hi > lo) || !(scale > 0)) return quantile(sorted, 0.5);
  const width = Math.max(scale / 3, (hi - lo) / 4096);
  const bins = Math.ceil((hi - lo) / width) + 1;
  let counts = new Float64Array(bins);
  for (let i = countBelow(sorted, lo); i < sorted.length && sorted[i] <= hi; i++) {
    counts[Math.floor((sorted[i] - lo) / width)]++;
  }
  const raw = counts;
  // Three passes of a five-bin mean come close to a Gaussian about one `scale` wide.
  for (let pass = 0; pass < 3; pass++) {
    const out = new Float64Array(bins);
    for (let i = 0; i < bins; i++) {
      let sum = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(bins - 1, i + 2); j++) sum += counts[j];
      out[i] = sum / 5;
    }
    counts = out;
  }
  let top = 0;
  for (let i = 0; i < bins; i++) top = Math.max(top, counts[i]);
  const reach = 6; // bins either side within which a peak must be the highest
  let peak = -1;
  for (let i = 0; i < bins && peak < 0; i++) {
    if (counts[i] < 0.4 * top) continue;
    let highest = true;
    for (let j = Math.max(0, i - reach); j <= Math.min(bins - 1, i + reach) && highest; j++) {
      if (counts[j] > counts[i]) highest = false;
    }
    if (highest) peak = i;
  }
  if (peak < 0) return quantile(sorted, 0.5);
  // The middle of what lies within a `scale` of the peak, to better than a bin.
  let sum = 0;
  let weight = 0;
  for (let j = Math.max(0, peak - 3); j <= Math.min(bins - 1, peak + 3); j++) {
    sum += raw[j] * (lo + (j + 0.5) * width);
    weight += raw[j];
  }
  return weight > 0 ? sum / weight : lo + (peak + 0.5) * width;
}

/** The spread (sigma) of the sorted values about `centre`, from those below it. */
function spreadBelow(sorted, centre) {
  const below = countBelow(sorted, centre);
  if (below < 16) return MIN_NOISE;
  return Math.max(MIN_NOISE, 1.4826 * (centre - sorted[below >> 1]));
}

/**
 * How far single pixels scatter (sigma): from the difference between each sampled pixel
 * and the mean of the `box` pixels about it, itself among them, over the samples whose
 * surroundings are no brighter than `upTo`.
 */
function pixelNoise(raw, smooth, upTo, box) {
  const apart = [];
  for (let i = 0; i < raw.length; i++) if (smooth[i] <= upTo) apart.push(Math.abs(raw[i] - smooth[i]));
  if (apart.length < 16) return MIN_NOISE;
  const sorted = Float64Array.from(apart).sort();
  return Math.max(MIN_NOISE, 1.4826 * sorted[sorted.length >> 1] * Math.sqrt(box / (box - 1)));
}

/** The `key` of each of the `members` (indices of sampled pixels), in order: for `band`. */
function ranked(members, key) {
  const sorted = new Float64Array(members.length);
  for (let i = 0; i < members.length; i++) sorted[i] = key[members[i]];
  return sorted.sort();
}

/**
 * Up to `limit` of the `members` whose `key` is within the range [lo, hi] of ranks among
 * them, spread evenly through those. `sorted` is ranked(members, key).
 */
function band(members, key, sorted, [lo, hi], limit) {
  const m = members.length;
  if (m === 0) return new Uint32Array(0);
  let first = Math.floor(lo * (m - 1));
  let last = Math.ceil(hi * (m - 1));
  const short = Math.min(MIN_BAND, m) - (last - first + 1);
  if (short > 0) {
    first = Math.max(0, Math.min(first - Math.ceil(short / 2), m - Math.min(MIN_BAND, m)));
    last = Math.min(m - 1, first + Math.min(MIN_BAND, m) - 1);
  }
  const from = sorted[first];
  const to = sorted[last];
  const chosen = [];
  for (let i = 0; i < m; i++) {
    const value = key[members[i]];
    if (value >= from && value <= to) chosen.push(members[i]);
  }
  if (chosen.length <= limit) return Uint32Array.from(chosen);
  const out = new Uint32Array(limit);
  for (let i = 0; i < limit; i++) out[i] = chosen[Math.floor((i * chosen.length) / limit)];
  return out;
}

/** The sampled pixels whose `key` is among the highest `share` of all. */
function brightest(key, n, share) {
  const sorted = Float64Array.from(key.subarray(0, n)).sort();
  const from = quantile(sorted, 1 - share);
  const out = [];
  for (let i = 0; i < n; i++) if (key[i] >= from) out.push(i);
  return Uint32Array.from(out);
}

/**
 * Count the stars in tiles spread over the image: pixels that are the highest for two
 * pixels around, well above their surroundings (the ring STAR_RING pixels out), not alone
 * in that (a hot pixel is), and well on the way down by STAR_INNER pixels out, as a knot of
 * nebulosity is not. Returns { count, area (pixels searched), density (stars to the
 * megapixel), present }.
 */
function findStars(image) {
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const size = Math.min(STAR_TILE, Math.floor(width / STAR_GRID), Math.floor(height / STAR_GRID));
  const none = { count: 0, area: 0, density: 0, present: false };
  if (size < 4 * STAR_EDGE) return none;
  const tile = new Float32Array(size * size);
  const steps = new Float32Array(size * (size - 1));
  const ringAt = (radius) => Array.from({ length: 12 }, (_, k) => {
    const angle = (k * Math.PI) / 6;
    return Math.round(radius * Math.sin(angle)) * size + Math.round(radius * Math.cos(angle));
  });
  const outer = ringAt(STAR_RING);
  const inner = ringAt(STAR_INNER);
  let count = 0;
  let area = 0;
  for (let ty = 0; ty < STAR_GRID; ty++) {
    for (let tx = 0; tx < STAR_GRID; tx++) {
      const x0 = Math.floor(((tx + 0.5) * width) / STAR_GRID - size / 2);
      const y0 = Math.floor(((ty + 0.5) * height) / STAR_GRID - size / 2);
      for (let y = 0; y < size; y++) {
        const at = (y0 + y) * width + x0;
        for (let x = 0; x < size; x++) {
          let sum = 0;
          for (let c = 0; c < channels; c++) sum += data[c * pixels + at + x];
          tile[y * size + x] = sum / channels;
        }
      }
      // The tile's noise, from the steps between neighbours: what is smooth cancels. A
      // tile that is partly off the picture (pixels at 0, the border left by stacking) is
      // passed over.
      let k = 0;
      let blank = 0;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size - 1; x++) {
          const here = tile[y * size + x];
          if (!(here > 0)) blank++;
          steps[k++] = Math.abs(tile[y * size + x + 1] - here);
        }
      }
      if (blank > 0.01 * k) continue;
      steps.sort();
      const sigma = (1.4826 * steps[steps.length >> 1]) / Math.SQRT2;
      if (!(sigma > 0)) continue;
      area += (size - 2 * STAR_EDGE) ** 2;
      const least = STAR_SIGMAS * sigma;
      for (let y = STAR_EDGE; y < size - STAR_EDGE; y++) {
        for (let x = STAR_EDGE; x < size - STAR_EDGE; x++) {
          const here = y * size + x;
          const v = tile[here];
          // Cheap first: most pixels are nowhere near as far above their neighbours.
          if (v - tile[here - STAR_RING] < least) continue;
          let highest = true;
          for (let dy = -2; dy <= 2 && highest; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const other = here + dy * size + dx;
              // Of a flat top (a star burnt out), the first pixel met stands for it.
              if (other !== here && (other < here ? tile[other] >= v : tile[other] > v)) {
                highest = false;
                break;
              }
            }
          }
          if (!highest) continue;
          let around = 0;
          for (const offset of outer) around += tile[here + offset];
          around /= outer.length;
          const rise = v - around;
          if (rise < least) continue;
          const beside = (tile[here - 1] + tile[here + 1] + tile[here - size] + tile[here + size]) / 4 - around;
          if (beside < 0.3 * rise) continue;
          let near = 0;
          for (const offset of inner) near += tile[here + offset];
          if (near / inner.length - around > 0.75 * rise) continue;
          count++;
        }
      }
    }
  }
  if (area === 0) return none;
  const density = count / (area / 1e6);
  return { count, area, density, present: density >= STARS_PRESENT };
}

/**
 * The brightest that the data of each channel gets: the level that TOP_PIXELS pixels reach
 * (the upper end of the histogram's cell).
 */
function dataTop(image) {
  const { width, height, channels, data } = image;
  const histograms = image.histograms ?? computeHistograms(data, width * height, channels);
  return histograms.map((histogram) => {
    let count = 0;
    for (let cell = ONE - 1; cell >= ZERO; cell--) {
      count += histogram[cell];
      if (count >= TOP_PIXELS) return nodeValue(cell + 1);
    }
    return 0;
  });
}

/**
 * The brightest part of the image that is wider than a star: the middle of a galaxy, or of
 * a bright nebula. The image is taken in blocks of CORE_BLOCK pixels, each by the median
 * of its pixels, which a star does not move unless it is bright enough to be burnt out.
 * The brightest block that stands above its neighbours, and is not the glow of a star
 * that is burnt out (see CORE_WIDE), is the core. It is closed in on by smaller blocks: the
 * brightest within or beside it that is not a star either, which is one that is the
 * brightest of its own neighbours (the glow of a star is brighter still towards the
 * star), is not burnt out, and whose neighbours hold up. The level of the core is that of
 * its peak there (see CORE_PEAKED), or else of that smaller block, or if there is none
 * (stars are all that stands out of it) of the block itself. `sky` and `sigma` are the
 * level and the noise of the background. A pixel counts by its highest channel, which is
 * the one that reaches white first.
 *
 * Returns { x, y (the middle of it), level, around (the level of the block it is in),
 * pixels (those that the level is the median of, as indices into a channel) }, or null if
 * there is none.
 */
function findCore(image, sky, sigma) {
  const { width, height, channels, data } = image;
  const pixels = width * height;
  const across = Math.floor(width / CORE_BLOCK);
  const down = Math.floor(height / CORE_BLOCK);
  if (across < 3 || down < 3) return null;
  const scratch = new Float32Array(64);
  const valueAt = (at) => {
    let v = data[at];
    for (let c = 1; c < channels; c++) {
      const other = data[c * pixels + at];
      if (other > v) v = other;
    }
    return v > 0 ? v : 0; // also maps NaN to 0
  };
  /** The pixels of a block that it is judged by: a grid of them. */
  const gridOf = (x0, y0, size) => {
    const step = Math.max(1, Math.round(size / 6));
    const out = [];
    for (let y = y0; y < y0 + size; y += step) {
      for (let x = x0; x < x0 + size; x += step) out.push(y * width + x);
    }
    return out;
  };
  /** The median of a block, from a grid of its pixels. */
  const median = (x0, y0, size) => {
    const step = Math.max(1, Math.round(size / 6));
    let k = 0;
    for (let y = y0; y < y0 + size; y += step) {
      for (let x = x0; x < x0 + size; x += step) scratch[k++] = valueAt(y * width + x);
    }
    return scratch.subarray(0, k).sort()[k >> 1];
  };
  /**
   * The middle of the eight values around place (i, j) of a map `side` wide, or -1 if one
   * of them is higher than the place itself (or as high, and met before it).
   */
  const ring = new Float32Array(8);
  const around = (map, side, i, j) => {
    const here = j * side + i;
    const v = map[here];
    let k = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const other = here + dy * side + dx;
        if (other === here) continue;
        if (other < here ? map[other] >= v : map[other] > v) return -1;
        ring[k++] = map[other];
      }
    }
    ring.sort();
    return (ring[3] + ring[4]) / 2;
  };
  const blocks = new Float32Array(across * down);
  for (let by = 0; by < down; by++) {
    for (let bx = 0; bx < across; bx++) blocks[by * across + bx] = median(bx * CORE_BLOCK, by * CORE_BLOCK, CORE_BLOCK);
  }
  // The blocks that stand far enough above the background and are no lower than any
  // neighbour, with what is around each.
  const least = sky + CORE_SIGMAS * sigma;
  const peaks = [];
  for (let by = 1; by < down - 1; by++) {
    for (let bx = 1; bx < across - 1; bx++) {
      if (!(blocks[by * across + bx] > least)) continue;
      const held = around(blocks, across, bx, by);
      if (held >= 0) peaks.push({ bx, by, level: blocks[by * across + bx], held });
    }
  }
  peaks.sort((a, b) => b.level - a.level);
  const side = (3 * CORE_BLOCK) / CORE_FINER;
  const fine = new Float32Array(side * side);
  for (const { bx, by, level, held } of peaks.slice(0, CORE_TRIES)) {
    // Burnt out for the width of a block: nothing to keep.
    if (level >= CORE_BURNT) continue;
    const x0 = (bx - 1) * CORE_BLOCK;
    const y0 = (by - 1) * CORE_BLOCK;
    for (let j = 0; j < side; j++) {
      for (let i = 0; i < side; i++) fine[j * side + i] = median(x0 + i * CORE_FINER, y0 + j * CORE_FINER, CORE_FINER);
    }
    // The glow of a star: something here is burnt out, and it is not wide.
    const wide = held - sky >= CORE_WIDE * (level - sky);
    if (!wide) {
      let burnt = false;
      for (let y = y0; y < y0 + 3 * CORE_BLOCK && !burnt; y++) {
        for (let x = x0; x < x0 + 3 * CORE_BLOCK; x++) {
          if (valueAt(y * width + x) >= CORE_BURNT) {
            burnt = true;
            break;
          }
        }
      }
      if (burnt) continue;
    }
    let best = -1;
    for (let j = 1; j < side - 1; j++) {
      for (let i = 1; i < side - 1; i++) {
        const v = fine[j * side + i];
        if (v >= CORE_BURNT || v <= (best < 0 ? level : fine[best])) continue;
        const about = around(fine, side, i, j);
        // In a wide core a peak may be a star in front of it: the test is for that.
        if (about >= 0 && (!wide || about - level >= CORE_HELD * (v - level))) best = j * side + i;
      }
    }
    if (best < 0) {
      return {
        x: (bx + 0.5) * CORE_BLOCK, y: (by + 0.5) * CORE_BLOCK, level, around: level,
        pixels: gridOf(bx * CORE_BLOCK, by * CORE_BLOCK, CORE_BLOCK),
      };
    }
    const x = x0 + (best % side) * CORE_FINER;
    const y = y0 + Math.floor(best / side) * CORE_FINER;
    // The peak: the brightest pixels of the brightest small block in or beside that one.
    let px = x;
    let py = y;
    let highest = -1;
    for (let yy = y - CORE_FINER; yy <= y + 2 * CORE_FINER - CORE_PEAK_BLOCK; yy += CORE_PEAK_BLOCK) {
      for (let xx = x - CORE_FINER; xx <= x + 2 * CORE_FINER - CORE_PEAK_BLOCK; xx += CORE_PEAK_BLOCK) {
        const v = median(xx, yy, CORE_PEAK_BLOCK);
        if (v > highest) {
          highest = v;
          px = xx;
          py = yy;
        }
      }
    }
    const peak = gridOf(px, py, CORE_PEAK_BLOCK).sort((a, b) => valueAt(b) - valueAt(a)).slice(0, CORE_PEAK);
    const top = valueAt(peak[CORE_PEAK >> 1]);
    if (top < CORE_BURNT && top - sky <= CORE_PEAKED * (fine[best] - sky)) {
      return {
        x: px + CORE_PEAK_BLOCK / 2, y: py + CORE_PEAK_BLOCK / 2, level: top, around: level, pixels: peak,
      };
    }
    return {
      x: x + CORE_FINER / 2, y: y + CORE_FINER / 2, level: fine[best], around: level,
      pixels: gridOf(x, y, CORE_FINER),
    };
  }
  return null;
}

function analyse(image) {
  const { width, height, channels } = image;
  const { n, raw, smooth } = takeSample(image);
  const each = Array.from({ length: channels }, (_, c) => c);
  const blur = Math.min(60, Math.max(2, Math.round(0.002 * Math.hypot(width, height))));
  if (n < 64) {
    // Nothing to measure: a picture that is all black.
    return {
      width, height, channels, empty: true, blur,
      background: each.map(() => 0), noise: each.map(() => MIN_NOISE), floor: each.map(() => 0),
      peak: each.map(() => 0), top: each.map(() => 0), coverage: 0, skyless: false, faint: true,
      looksStretched: false, stars: { count: 0, area: 0, density: 0, present: false }, core: null, probe: null,
    };
  }

  const background = [];
  const noise = [];
  const floor = [];
  const peak = [];
  const smoothNoise = [];
  let skyless = false;
  const box = (2 * BOX + 1) ** 2;
  for (let c = 0; c < channels; c++) {
    const smoothSorted = Float64Array.from(smooth[c]).sort();
    const rawSorted = Float64Array.from(raw[c]).sort();
    noise.push(pixelNoise(raw[c], smooth[c], quantile(smoothSorted, 0.5), box));
    let level = firstPeak(smoothSorted);
    let spread = spreadBelow(smoothSorted, level);
    if (spread > noise[c]) {
      // Too wide to be sky: take the darkest of the picture instead.
      skyless = true;
      level = quantile(smoothSorted, DARKEST);
      spread = spreadBelow(smoothSorted, level);
    }
    background.push(level);
    // Surroundings are a mean of `box` pixels, and scatter less than one pixel by up to
    // the root of that: less than that where the noise of neighbours goes together, as it
    // does in a picture that has been resampled.
    smoothNoise.push(Math.min(noise[c] / 2, Math.max(noise[c] / Math.sqrt(box), spread)));
    floor.push(quantile(rawSorted, 0.001));
    peak.push(quantile(rawSorted, 0.9999));
  }

  // How far each sample's surroundings stand above the background: channel by channel in
  // sigmas, and for the pixel as a whole (the mean of its channels).
  const signal = new Float64Array(n);
  const least = each.map((c) => Math.max(OBJECT_SIGMAS * smoothNoise[c], OBJECT_NOISE * noise[c]));
  const leastWhole = Math.max((OBJECT_SIGMAS * Math.hypot(...smoothNoise)) / channels,
    (OBJECT_NOISE * noise.reduce((sum, v) => sum + v, 0)) / channels);
  const isBackground = [];
  const isObject = [];
  const inChannel = each.map(() => []);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let furthest = 0;
    let found = false;
    for (let c = 0; c < channels; c++) {
      const above = smooth[c][i] - background[c];
      sum += above;
      furthest = Math.max(furthest, Math.abs(above) / smoothNoise[c]);
      if (above > least[c]) {
        inChannel[c].push(i);
        // One line alone is as much the object as all three together.
        if (above > 1.5 * least[c]) found = true;
      }
    }
    signal[i] = sum / channels;
    if (furthest <= BACKGROUND_SIGMAS) isBackground.push(i);
    if (found || signal[i] > leastWhole) isObject.push(i);
  }
  const coverage = isObject.length / n;
  const faint = coverage < MIN_OBJECT;
  const object = faint ? brightest(signal, n, STAND_IN) : Uint32Array.from(isObject);
  const channelObject = each.map((c) => (inChannel[c].length < MIN_OBJECT * n
    ? brightest(smooth[c], n, STAND_IN)
    : Uint32Array.from(inChannel[c])));

  // The pixels to follow, gathered into one small set of planes: the background, then
  // each part of the object for the pixel as a whole, then for each channel.
  const groups = [];
  const all = Uint32Array.from({ length: n }, (_, i) => i);
  const sky = isBackground.length >= MIN_BAND ? Uint32Array.from(isBackground) : all;
  groups.push(band(sky, signal, ranked(sky, signal), [0, 1], BACKGROUND_SIZE));
  const parts = Object.keys(PARTS);
  const order = ranked(object, signal);
  for (const part of parts) groups.push(band(object, signal, order, PARTS[part], SET_SIZE));
  for (let c = 0; c < channels; c++) {
    const channelOrder = ranked(channelObject[c], smooth[c]);
    for (const part of parts) groups.push(band(channelObject[c], smooth[c], channelOrder, PARTS[part], SET_SIZE));
  }
  // The core's pixels come last. They are not of the sample: they are taken as they are.
  const core = findCore(image, Math.max(...background), Math.max(...noise));
  const sampled = groups.reduce((sum, group) => sum + group.length, 0);
  const total = sampled + (core ? core.pixels.length : 0);
  const planes = each.map(() => new Float64Array(total));
  const ranges = [];
  let at = 0;
  for (const group of groups) {
    for (let c = 0; c < channels; c++) {
      const plane = planes[c];
      const source = raw[c];
      for (let i = 0; i < group.length; i++) plane[at + i] = source[group[i]];
    }
    ranges.push([at, at + group.length]);
    at += group.length;
  }
  if (core) {
    const pixels = width * height;
    for (let c = 0; c < channels; c++) {
      // As a stack takes them: within 0 to 1.
      core.pixels.forEach((pixel, i) => {
        planes[c][sampled + i] = Math.min(1, Math.max(0, image.data[c * pixels + pixel] || 0));
      });
    }
  }
  const named = (first) => Object.fromEntries(parts.map((part, i) => [part, ranges[first + i]]));
  const sets = {
    background: ranges[0],
    all: named(1),
    channel: each.map((c) => named(1 + parts.length * (c + 1))),
    /** The core, if there is one: the pixels that its level is the median of. */
    core: core ? [sampled, total] : null,
  };

  return {
    width,
    height,
    channels,
    empty: false,
    background,
    noise,
    floor,
    peak,
    /** The brightest that the data of each channel gets. */
    top: dataTop(image),
    coverage,
    /** There is no sky to be found: the darkest of the picture stands for the background. */
    skyless,
    /** Too little stands out from the background to measure: the sets are a stand-in. */
    faint,
    /** The background is too bright for data that has not been stretched. */
    looksStretched: Math.max(...background) > 0.08,
    stars: findStars(image),
    /** The brightest part that is wider than a star, or null: { x, y, level, around }. */
    core: core && { x: core.x, y: core.y, level: core.level, around: core.around },
    /** A blur, in image pixels, that softens a mask without losing its shape. */
    blur,
    /** The pixels to follow: their values per channel, and where each set of them is. */
    probe: { n: total, planes, sets },
  };
}
