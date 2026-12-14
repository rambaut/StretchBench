// Main-thread entry point for loading an image file.

let active = null;

/**
 * Decode a FITS or XISF file (a File or Blob) in a worker.
 *
 * Resolves with { format, sampleFormat, width, height, channels, data, keywords, notes, stats,
 * histograms }, where `data` is planar Float32 in [0, 1] with rows top-down and `histograms`
 * are the per-channel base histograms of stretch/domain.js. Starting a new load cancels the
 * one in progress, which rejects with an AbortError.
 */
export function loadImage(file, onProgress = () => {}) {
  active?.cancel();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./loader.worker.js', import.meta.url), { type: 'module' });
    const finish = () => {
      worker.terminate();
      if (active === handle) active = null;
    };
    const handle = {
      cancel() {
        finish();
        reject(new DOMException('Load cancelled', 'AbortError'));
      },
    };
    active = handle;
    worker.onmessage = ({ data: message }) => {
      if (message.type === 'progress') {
        onProgress(message.message);
      } else if (message.type === 'done') {
        finish();
        resolve(message.image);
      } else {
        finish();
        reject(new Error(message.message));
      }
    };
    worker.onerror = (event) => {
      finish();
      reject(new Error(event.message || 'Image loader failed'));
    };
    worker.postMessage({ file });
  });
}
