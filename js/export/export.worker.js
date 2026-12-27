// Renders part of an exported image: applies the stack to a run of pixels exactly, in
// 64-bit float (see stretch/apply.js), and encodes the result for the file.
//
// The page asks for one of three things:
//   render  the stack applied to a run of pixels and encoded. `blurred` holds the weights
//           that each blurred mask of the stack gives those pixels;
//   select  the selection of the mask at `position` in the stack's operations for a run of
//           pixels, as the picture stands when it reaches that mask;
//   blur    a whole selection blurred into a mask (see stretch/mask.js).

import { applyOps, clipPlanes, compileStack } from '../stretch/apply.js';
import { blurMask, selectInto } from '../stretch/mask.js';

let planes = []; // Float64 working copies, reused between chunks

/** Reverse the byte order of 32-bit values in place. */
function swap32(buffer) {
  const words = new Uint32Array(buffer);
  for (let i = 0; i < words.length; i++) {
    const v = words[i];
    words[i] = (v >>> 24) | ((v >>> 8) & 0xff00) | ((v << 8) & 0xff0000) | (v << 24);
  }
}

const ENCODERS = {
  /** One block of 32-bit floats per channel. */
  float32(planes, count, littleEndian) {
    return planes.map((plane) => {
      const out = new Float32Array(count);
      out.set(plane.subarray(0, count));
      if (!littleEndian) swap32(out.buffer);
      return out.buffer;
    });
  },

  /** Interleaved unsigned 16-bit integers. */
  uint16(planes, count) {
    const channels = planes.length;
    const out = new Uint16Array(count * channels);
    for (let c = 0; c < channels; c++) {
      const plane = planes[c];
      for (let i = 0, o = c; i < count; i++, o += channels) out[o] = Math.round(plane[i] * 65535);
    }
    return [out.buffer];
  },

  /** 8-bit RGBA for a canvas. */
  rgba8(planes, count) {
    const out = new Uint8ClampedArray(count * 4);
    const [r, g = r, b = r] = planes;
    for (let i = 0, o = 0; i < count; i++, o += 4) {
      out[o] = Math.round(r[i] * 255);
      out[o + 1] = Math.round(g[i] * 255);
      out[o + 2] = Math.round(b[i] * 255);
      out[o + 3] = 255;
    }
    return [out.buffer];
  },
};

self.onmessage = ({ data: message }) => {
  const { id, task } = message;
  try {
    if (task === 'blur') {
      const mask = blurMask(message.selected, message.width, message.height, message.sigma);
      self.postMessage({ mask }, [mask.data.buffer]);
      return;
    }
    const { layers, samples, count, blurred } = message;
    if (planes.length !== samples.length || planes[0].length < count) {
      planes = samples.map(() => new Float64Array(count));
    }
    samples.forEach((source, c) => planes[c].set(source));
    const active = planes.map((plane) => plane.subarray(0, count));
    const ops = compileStack(layers, samples.length);
    if (task === 'select') {
      applyOps(ops.slice(0, message.position), active, count, blurred);
      const selected = selectInto(ops[message.position], active, count, new Float32Array(count));
      self.postMessage({ id, selected: selected.buffer }, [selected.buffer]);
      return;
    }
    applyOps(ops, active, count, blurred);
    // Whatever a softly clipped layer left outside [0, 1] goes no further than this.
    clipPlanes(active, count);
    const parts = ENCODERS[message.encoding](active, count, message.littleEndian);
    self.postMessage({ id, parts }, parts);
  } catch (error) {
    self.postMessage({ id, error: error?.message ?? String(error) });
  }
};
