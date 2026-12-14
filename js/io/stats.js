// Per-channel image statistics. Linear astro data is concentrated in a very
// narrow range (a MAD of ~1e-5 is normal), so the median and MAD are found by
// refining a histogram around the target rank rather than by fixed-width bins.

const BINS = 1 << 16;
const LEVELS = 2; // bracket width after refinement: range / 2^32
const hist = new Uint32Array(BINS);

/** Replace non-finite samples with 0 and return the overall range. */
export function sanitise(data) {
  let min = Infinity;
  let max = -Infinity;
  let replaced = 0;
  for (let i = 0; i < data.length; i++) {
    let v = data[i];
    if (v - v !== 0) {
      v = data[i] = 0;
      replaced++;
    }
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max, replaced };
}

/** k-th smallest (0-based) of the samples, or of |sample - center| when `deviations` is set. */
function kthValue(data, start, end, k, lo, hi, center, deviations) {
  for (let level = 0; level < LEVELS && hi > lo; level++) {
    const scale = BINS / (hi - lo);
    hist.fill(0);
    let below = 0;
    if (deviations) {
      for (let i = start; i < end; i++) {
        const t = (Math.abs(data[i] - center) - lo) * scale;
        if (t < 0) below++;
        else if (t < BINS) hist[t | 0]++;
      }
    } else {
      for (let i = start; i < end; i++) {
        const t = (data[i] - lo) * scale;
        if (t < 0) below++;
        else if (t < BINS) hist[t | 0]++;
      }
    }
    if (k < below) return lo;
    let cumulative = below;
    let bin = 0;
    while (bin < BINS && cumulative + hist[bin] <= k) cumulative += hist[bin++];
    if (bin === BINS) return hi;
    const base = lo;
    lo = base + bin / scale;
    hi = base + (bin + 1) / scale;
  }
  return (lo + hi) / 2;
}

function channelStats(data, start, end) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let zeros = 0; // samples at or below 0, and at or above 1: already clipped
  let ones = 0;
  for (let i = start; i < end; i++) {
    const v = data[i];
    if (v < min) min = v;
    if (v > max) max = v;
    if (v <= 0) zeros++;
    else if (v >= 1) ones++;
    sum += v;
  }
  const count = end - start;
  const k = count >> 1;
  const median = kthValue(data, start, end, k, min, max, 0, false);
  const spread = Math.max(median - min, max - median);
  const mad = kthValue(data, start, end, k, 0, spread, median, true);
  return { min, max, mean: sum / count, median, mad, zeros, ones };
}

/** Statistics for each channel of planar data: [{ min, max, mean, median, mad, zeros, ones }]. */
export function computeStats(data, pixelCount, channels) {
  const stats = [];
  for (let c = 0; c < channels; c++) {
    stats.push(channelStats(data, c * pixelCount, (c + 1) * pixelCount));
  }
  return stats;
}
