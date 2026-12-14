// Decodes an image file off the main thread and transfers the samples back.

import { readFits } from './fits.js';
import { readXisf } from './xisf.js';
import { computeStats } from './stats.js';
import { computeHistograms } from '../stretch/domain.js';

self.onmessage = async ({ data: { file } }) => {
  const progress = (message) => self.postMessage({ type: 'progress', message });
  try {
    progress('Reading file…');
    const magic = new TextDecoder('latin1').decode(await file.slice(0, 8).arrayBuffer());
    let image;
    if (magic === 'XISF0100') image = await readXisf(file, progress);
    else if (magic.startsWith('SIMPLE')) image = await readFits(file, progress);
    else throw new Error('Not a FITS or XISF file');

    progress('Computing statistics…');
    const pixels = image.width * image.height;
    image.stats = computeStats(image.data, pixels, image.channels);
    image.histograms = computeHistograms(image.data, pixels, image.channels);
    self.postMessage(
      { type: 'done', image },
      [image.data.buffer, ...image.histograms.map((histogram) => histogram.buffer)]);
  } catch (error) {
    self.postMessage({ type: 'error', message: error?.message ?? String(error) });
  }
};
