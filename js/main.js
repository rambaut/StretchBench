import { Viewer, ZOOM_KEY } from './viewer.js';
import { loadImage } from './io/load.js';
import { chooseSaveTarget } from './io/save.js';
import { Stack } from './stretch/stack.js';
import { Pipeline } from './stretch/pipeline.js';
import { History } from './stretch/history.js';
import { measureLayer } from './stretch/measure.js';
import { parseStack, serialiseStack } from './stretch/serialise.js';
import { levels } from './stretch/types/levels.js';
import { EXPORT_FORMATS, exportImage } from './export/export.js';
import { LayerPanel } from './ui/layer-panel.js';
import { GenerateDialog } from './ui/generate-dialog.js';
import { SampleOverlay } from './ui/sample-overlay.js';
import { openMenu } from './ui/menu.js';
import { formatSample, formatZoom } from './format.js';

const $ = (id) => document.getElementById(id);

const els = {
  viewport: $('viewport'),
  canvas: $('canvas'),
  panel: document.querySelector('.panel'),
  openButton: $('open-button'),
  fileInput: $('file-input'),
  stackInput: $('stack-input'),
  exportButton: $('export-button'),
  fileName: $('file-name'),
  emptyState: $('empty-state'),
  loading: $('loading'),
  loadingMessage: $('loading-message'),
  error: $('error'),
  zoomLevel: $('zoom-level'),
  cursorReadout: $('cursor-readout'),
  maskBadge: $('mask-badge'),
  imageSummary: $('image-summary'),
  imageInfo: $('image-info'),
  statsTable: $('stats-table'),
};

const state = { image: null, name: '' };
const query = new URLSearchParams(location.search);

let viewer = null;
let overlay = null; // the samples of a sample-stretch layer, drawn over the image
try {
  viewer = new Viewer(els.canvas, {
    onViewChange: (scale) => {
      showZoom(scale);
      overlay?.position();
    },
    onHover: showPixel,
    onClick: (point) => overlay?.click(point) ?? false,
    onRestore: () => {
      // Every mask has to be built again, which evaluating the stack from the top does.
      pending.from = 0;
      sync();
    },
  });
  overlay = new SampleOverlay(els.viewport, viewer);
  if (query.get('dither') === '0') viewer.setDither(false);
} catch (error) {
  showError(error.message);
}

// --- Stretch ----------------------------------------------------------------

// The stack is the list of layers; the pipeline turns it into transfer tables for the
// viewer and histograms for the panel. Changes are gathered up and applied once a frame.
const stack = new Stack();
const pipeline = new Pipeline();
if (viewer) {
  pipeline.maxStages = viewer.maxStages;
  // Blurred masks are built by the viewer, on the GPU.
  pipeline.masks = { build: (request) => viewer.buildMask(request) };
}
const history = new History(stack, () => panel.updateHistory());
const panel = new LayerPanel($('layers-section'), {
  stack,
  pipeline,
  history,
  overlay,
  sync,
  showMask,
  actions: { saveStack, loadStack: () => els.stackInput.click(), generateStack: () => generator.open() },
  tools: $('stack-tools'),
  results: $('results-section'),
});

// The dialog that makes a stack for the image. While it is open the stack is its own: the
// panel is out of reach, and so is anything that would take the image away from under it.
const generator = new GenerateDialog($('generate-dialog'), {
  stack,
  history,
  image: () => state.image,
  onOpen: () => {
    panel.showMask(null);
    overlay?.stopPlacing();
    setBusy(true);
  },
  onClose: () => setBusy(false),
});

function setBusy(busy) {
  els.panel.inert = busy;
  els.openButton.disabled = busy;
  els.exportButton.disabled = busy || !state.image || exporting;
}

/** Show the mask of a mask layer in place of the picture, or (null) the picture again. */
function showMask(layer) {
  viewer?.setShownMask(layer ? layer.id : null);
  els.maskBadge.hidden = !layer;
}
els.maskBadge.addEventListener('click', () => panel.showMask(null));

// A gesture, however many changes it makes, is one step to undo. Pointer-up is heard after
// the control under the pointer has dealt with it.
window.addEventListener('pointerdown', () => history.hold(true), true);
window.addEventListener('pointerup', () => history.hold(false));
window.addEventListener('pointercancel', () => history.hold(false));

const pending = { from: Infinity, structural: false, frame: 0 };

stack.subscribe(({ from, structural }) => {
  pending.from = Math.min(pending.from, from);
  pending.structural ||= structural;
  if (!pending.frame) pending.frame = requestAnimationFrame(sync);
});

/** Apply any pending stack changes now. */
function sync() {
  cancelAnimationFrame(pending.frame);
  pending.frame = 0;
  if (pending.from === Infinity || !state.image) return;
  const { from, structural } = pending;
  pending.from = Infinity;
  pending.structural = false;
  // A layer that takes measurements from the picture needs them before it can be
  // evaluated, and can take them once the layers above it have been.
  const { layers } = stack;
  const readMask = (id, indices) => viewer.readMask(id, indices);
  pipeline.update(layers, from, (k) => measureLayer(layers, k, state.image, readMask));
  const program = pipeline.program();
  viewer.setTransfer(program);
  panel.update(from, structural, { truncated: !!program?.truncated, unblurred: program?.unblurred || false });
}

/** Start a new image off with one Levels layer fitted to it, so that it is visible. */
function resetStretch(image) {
  pipeline.setImage(image);
  stack.reset(image.channels);
  panel.setReady(true);
  const channels = Array.from({ length: image.channels }, (_, c) => c);
  stack.add('levels', levels.auto(panel.summaryAt(0, channels)));
  sync();
  history.clear();
}

// --- Stack files ------------------------------------------------------------

const baseName = () => state.name.replace(/\.[^.]+$/, '') || 'image';

async function saveStack() {
  try {
    const target = await chooseSaveTarget(`${baseName()}.stretch.json`, {
      description: 'StretchBench stack', mime: 'application/json', extension: 'json',
    });
    if (!target) return;
    const text = JSON.stringify(serialiseStack(stack, state.name), null, 2);
    await target.write(new Blob([text], { type: 'application/json' }));
  } catch (error) {
    showError(`Could not save the stack. ${error.message}.`);
  }
}

/** Replace the stack with one read from a file. This can be undone. */
async function loadStackFile(file) {
  if (!state.image) {
    showError('Open an image before loading a stack.');
    return;
  }
  hideError();
  try {
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      throw new Error('It is not a StretchBench stack file');
    }
    const layers = parseStack(data, state.image.channels);
    generator.cancel(); // the file's stack takes the place of one being generated
    history.commit();
    stack.load(layers);
    history.commit();
  } catch (error) {
    showError(`Could not load ${file.name}. ${error.message}.`);
  }
}

// --- Export -----------------------------------------------------------------

let exporting = false;

/** Save the stretched image in one of EXPORT_FORMATS. */
async function exportAs(format) {
  if (!state.image || exporting || generator.isOpen) return;
  hideError();
  const { image } = state;
  sync();
  const layers = stack.resolved();
  exporting = true;
  els.exportButton.disabled = true;
  try {
    // The save dialog has to open while the click is still fresh, so it comes first.
    const target = await chooseSaveTarget(`${baseName()}_stretched.${format.extension}`, format);
    if (!target) return;
    showLoading('Exporting…');
    const blob = await exportImage(image, layers, format,
      (fraction) => showLoading(`Exporting… ${Math.round(fraction * 100)}%`));
    showLoading(`Saving ${target.name}…`);
    await target.write(blob);
  } catch (error) {
    showError(`Could not export the image. ${error.message}.`);
  } finally {
    exporting = false;
    els.exportButton.disabled = !state.image || generator.isOpen;
    hideLoading();
  }
}

// --- Loading ----------------------------------------------------------------

let loadId = 0;

/** Open an image; `source` supplies its File or Blob. */
async function open(name, source) {
  if (!viewer) return;
  generator.cancel(); // a stack being generated is for the image that is on its way out
  const id = ++loadId;
  const current = () => id === loadId;
  hideError();
  showLoading(`Opening ${name}…`);
  try {
    const blob = await source();
    if (!current()) return;
    const image = await loadImage(blob, (message) => current() && showLoading(message));
    showLoading('Preparing display…');
    await nextPaint();
    if (!current()) return;
    viewer.setImage(image);
    state.image = image;
    state.name = name;
    resetStretch(image);
    renderImage();
  } catch (error) {
    if (!current() || error.name === 'AbortError') return;
    showError(`Could not open ${name}. ${error.message}.`);
  } finally {
    if (current()) hideLoading();
  }
}

const openFile = (file) => open(file.name, () => file);

function openUrl(url) {
  const name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop());
  return open(name, async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`The server responded with ${response.status}`);
    return response.blob();
  });
}

function nextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
    setTimeout(resolve, 200); // rAF does not fire in background tabs
  });
}

// --- Display ----------------------------------------------------------------

function keyword(image, name) {
  const value = image.keywords.find((k) => k.name === name && k.value !== null)?.value;
  return value === undefined || value === '' ? null : value;
}

function showZoom(scale) {
  els.zoomLevel.textContent = formatZoom(scale);
}

function showPixel(pixel) {
  const { image } = state;
  if (!pixel || !image) {
    els.cursorReadout.textContent = '';
    return;
  }
  const index = pixel.y * image.width + pixel.x;
  const plane = image.width * image.height;
  const labels = image.channels === 3 ? ['R', 'G', 'B'] : ['K'];
  const values = labels.map((label, c) => `${label} ${formatSample(image.data[c * plane + index])}`);
  els.cursorReadout.textContent = `x ${pixel.x}  y ${pixel.y}    ${values.join('  ')}`;
}

function showLoading(message) {
  els.loadingMessage.textContent = message;
  els.loading.hidden = false;
}

function hideLoading() {
  els.loading.hidden = true;
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
}

function hideError() {
  els.error.hidden = true;
}

// --- Panel ------------------------------------------------------------------

function renderImage() {
  const { image, name } = state;
  const colour = image.channels === 3 ? 'RGB' : 'Mono';
  document.title = `${name} — StretchBench`;
  document.body.classList.add('has-image');
  els.emptyState.hidden = true;
  els.fileName.textContent = name;
  els.imageSummary.textContent =
    `${image.width} × ${image.height} · ${colour} · ${image.sampleFormat}`;
  for (const zoomButton of document.querySelectorAll('.zoom-group button')) zoomButton.disabled = false;
  els.exportButton.disabled = exporting;

  const megapixels = (image.width * image.height) / 1e6;
  const exposure = keyword(image, 'EXPTIME');
  const rows = [
    ['File', name],
    ['Size', `${image.width} × ${image.height} px (${megapixels.toFixed(1)} MP)`],
    ['Colour', colour],
    ['Format', `${image.format}, ${image.sampleFormat}`],
    ['Object', keyword(image, 'OBJECT')],
    ['Camera', keyword(image, 'INSTRUME')],
    ['Filter', keyword(image, 'FILTER')],
    ['Exposure', typeof exposure === 'number' ? `${exposure} s` : exposure],
  ];
  const items = [];
  for (const [label, value] of rows) {
    if (value === null) continue;
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.textContent = String(value);
    detail.title = String(value);
    items.push(term, detail);
  }
  for (const note of image.notes) {
    const detail = document.createElement('dd');
    detail.className = 'note';
    detail.textContent = note;
    items.push(detail);
  }
  els.imageInfo.replaceChildren(...items);

  renderStats(image);
}

function renderStats(image) {
  const channels = image.channels === 3
    ? [['R', 'red'], ['G', 'green'], ['B', 'blue']]
    : [['K', 'grey']];
  const measures = [
    ['Median', 'median'],
    ['MAD', 'mad'],
    ['Mean', 'mean'],
    ['Min', 'min'],
    ['Max', 'max'],
  ];

  const head = document.createElement('tr');
  head.append(document.createElement('th'));
  for (const [label, colour] of channels) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    cell.className = `channel-${colour}`;
    head.append(cell);
  }
  const rows = measures.map(([label, key]) => {
    const row = document.createElement('tr');
    const heading = document.createElement('th');
    heading.scope = 'row';
    heading.textContent = label;
    row.append(heading);
    for (const stats of image.stats) {
      const cell = document.createElement('td');
      cell.textContent = formatSample(stats[key]);
      row.append(cell);
    }
    return row;
  });
  els.statsTable.replaceChildren(head, ...rows);
  $('stats-section').hidden = false;
}

// --- Events -----------------------------------------------------------------

els.openButton.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  const [file] = els.fileInput.files;
  els.fileInput.value = ''; // allow re-opening the same file
  if (file) openFile(file);
});

els.exportButton.addEventListener('click', () => openMenu(els.exportButton,
  EXPORT_FORMATS.map((format) => ({ label: format.label, action: () => exportAs(format) })),
  { align: 'left' }));
els.stackInput.addEventListener('change', () => {
  const [file] = els.stackInput.files;
  els.stackInput.value = '';
  if (file) loadStackFile(file);
});

// Zooming has keys, with the command key or without (see the key handler below), and a
// drag of the viewer's own.
$('zoom-in').title = `Zoom in (${ZOOM_KEY.label}= or +)`;
$('zoom-out').title = `Zoom out (${ZOOM_KEY.label}− or −)`;
$('zoom-fit').title = `Fit to window (${ZOOM_KEY.label}0 or 0)`;
$('zoom-actual').title = `One image pixel per screen pixel (${ZOOM_KEY.label}1 or 1)`;
$('zoom-level').title = `Hold ${ZOOM_KEY.label.replace('+', '')} and drag a rectangle on the image to zoom into it`;
$('zoom-in').addEventListener('click', () => viewer.zoomIn());
$('zoom-out').addEventListener('click', () => viewer.zoomOut());
$('zoom-fit').addEventListener('click', () => viewer.fit());
$('zoom-actual').addEventListener('click', () => viewer.actualSize());

els.error.addEventListener('click', hideError);

// Drag and drop anywhere in the window.
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
let dragDepth = 0;
const endDrag = () => {
  dragDepth = 0;
  els.viewport.classList.remove('dragging');
};
window.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  els.viewport.classList.add('dragging');
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) endDrag();
});
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  endDrag();
  const [file] = event.dataTransfer.files;
  if (!file) return;
  if (/\.json$/i.test(file.name)) loadStackFile(file);
  else openFile(file);
});

/** Zoom as a key asks: in, out, to fit, or to actual size. Returns whether the key asks for any of them. */
function zoomByKey(key) {
  switch (key) {
    case '+': case '=': viewer.zoomIn(); return true;
    case '-': case '_': viewer.zoomOut(); return true;
    case '0': viewer.fit(); return true;
    case '1': viewer.actualSize(); return true;
    default: return false;
  }
}

// While the key that makes a drag a rectangle to zoom into is held, the pointer says so.
const zoomReady = (ready) => els.viewport.classList.toggle('zoom-ready', ready);
window.addEventListener('keyup', (event) => {
  if (event.key === ZOOM_KEY.key) zoomReady(false);
});
window.addEventListener('blur', () => zoomReady(false));

window.addEventListener('keydown', (event) => {
  if (event.key === ZOOM_KEY.key) zoomReady(true);
  // Escape puts an end to dragging out a rectangle to zoom into, to generating a stack, to
  // placing samples, or to looking at a mask, wherever the focus is.
  if (event.key === 'Escape'
    && (viewer?.cancelZoomBox() || generator.escape(event) || overlay?.stopPlacing() || panel.showMask(null))) return;
  const key = event.key.toLowerCase();
  const command = (event.metaKey || event.ctrlKey) && !event.altKey;
  // Zooming with the command key is not typing, so it works from a text field too, and it
  // is the picture that zooms, not the page.
  if (command && viewer && zoomByKey(event.key)) {
    event.preventDefault();
    return;
  }
  // In a text field keys belong to the text, except that undo and redo act on the stack
  // unless something has been typed there and not yet entered.
  const field = event.target.closest?.('input[type="text"], input[type="number"], textarea, select');
  if (field && !(command && (key === 'z' || key === 'y') && field.editing?.() === false)) return;
  if (command) {
    if (key === 'o') els.fileInput.click();
    else if (key === 'z' && event.shiftKey) history.redo();
    else if (key === 'z') history.undo();
    else if (key === 'y') history.redo();
    else return;
    event.preventDefault();
    return;
  }
  if (!viewer || event.metaKey || event.ctrlKey || event.altKey) return;
  // The same keys by themselves, and F to fit.
  if (key === 'f') viewer.fit();
  else if (!zoomByKey(event.key)) return;
  event.preventDefault();
});

// For the browser console, and for automated checks.
window.stretchbench = { viewer, stack, pipeline, history, state, sync, generator };

// `?file=<url>` opens an image served alongside the app, which is handy during development.
const requested = query.get('file');
if (requested) openUrl(requested);
