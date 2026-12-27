// Controls for a Mask layer: the range of levels it selects, drawn over the histogram of
// those levels and dragged by its four corners; an optional range of hues; a blur; and a
// button that puts the mask itself on the screen. What the mask does with the mask above
// is chosen in the card's title line, where it shows while the card is closed.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField, sliderField } from './fields.js';
import { BLUR_MAX, HUE_BINS } from '../stretch/mask.js';
import { HUE_SOFT_RANGE, HUE_WIDTH_RANGE, mask } from '../stretch/types/mask.js';
import { formatPercent } from '../format.js';

const HIT_RADIUS = 9; // CSS pixels
const HUE_PLOT_HEIGHT = 56; // CSS pixels
// The four levels of the range. The selection is nothing at the outer two, whose handles
// sit at the foot of the plot, and complete between the inner two, whose handles sit at its top.
const EDGES = [
  { label: 'Starts at', title: 'Level at which the selection begins. Pixels darker than this are left out.', full: false },
  { label: 'Full from', title: 'Level from which pixels are selected in full', full: true },
  { label: 'Full to', title: 'Level up to which pixels are selected in full', full: true },
  { label: 'Ends at', title: 'Level at which the selection ends. Pixels brighter than this are left out.', full: false },
];

// What the mask may do with the mask above it (see ../stretch/mask.js): value, label, hint.
const COMBINE = [
  ['new', 'New', 'Start a new mask. The mask above, if there is one, ends here.'],
  ['add', 'Add', 'Add to the mask above: the layers below act where either mask selects'],
  ['subtract', 'Subtract', 'Take this selection out of the mask above: the layers below act where '
    + 'that mask selects and this one does not'],
  ['intersect', 'Intersect', 'Intersect with the mask above: the layers below act only where both masks select'],
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * What the mask in force after the layer covers, in words: `how` is the layer's way of
 * combining, `above` whether there is a mask above for it to be combined with.
 */
function coverageNote(how, above, coverage) {
  const share = `${formatPercent(coverage)} of the picture`;
  if (how === 'subtract') {
    return above
      ? `The mask above, with this selection taken out of it, covers ${share}.`
      : `There is no mask above to take this selection out of, so everything else is selected: ${share}.`;
  }
  if (how === 'add' && above) return `Added to the mask above, the mask covers ${share}.`;
  if (how === 'intersect' && above) return `What this mask and the mask above both select covers ${share}.`;
  const alone = how === 'add' ? ' There is no mask above to add to, so it stands alone.'
    : how === 'intersect' ? ' There is no mask above to intersect with, so it stands alone.' : '';
  return `The mask covers ${share}.${alone}`;
}

/**
 * `ctx` (see layer-panel.js) gives access to the layer: `layer`, params(), setParams(patch),
 * channels(), index(), the `pipeline`, the histogram `source`, isMasked(), layersBelow(),
 * showMask(on) and maskShown().
 *
 * As well as its `element` and refresh(), the editor has a `header` for the card's title
 * line and refreshHeader() to bring that up to date, which is wanted even while the card
 * is closed.
 */
export function maskEditor(ctx) {
  const params = () => ctx.params();
  const update = (patch) => ctx.setParams(patch);
  const combine = () => params().combine ?? 'new';

  // --- What it does with the mask above -------------------------------------

  const combineButtons = COMBINE.map(([value, label, title]) => {
    const option = el('button', {
      type: 'button',
      textContent: label,
      title,
      onclick: () => {
        if (combine() !== value) update({ combine: value });
      },
    });
    option.value = value;
    return option;
  });
  const header = el('div', {
    class: 'channel-select', role: 'group', 'aria-label': 'What the mask does with the mask above',
  }, ...combineButtons);

  // --- Levels ---------------------------------------------------------------

  /** Move one of the range's four levels, taking along any that would be left on the wrong side. */
  const setEdge = (index, value) => {
    const range = [...params().range];
    range[index] = clamp(value, 0, 1);
    for (let i = index + 1; i < 4; i++) range[i] = Math.max(range[i], range[i - 1]);
    for (let i = index - 1; i >= 0; i--) range[i] = Math.min(range[i], range[i + 1]);
    update({ range });
  };
  /** How much of a pixel at level x the range selects (and, inverted, leaves). */
  const levelCurve = () => {
    const { range: [a, b, c, d], invert } = params();
    return (x) => {
      let m = x >= b ? 1 : x <= a ? 0 : (x - a) / (b - a);
      if (x > c) m *= x >= d ? 0 : (d - x) / (d - c);
      return invert ? 1 - m : m;
    };
  };

  // The inset keeps the handles at the top and foot of the plot whole.
  const view = new HistogramView({ height: 110, inset: 6 });
  view.source = ctx.source;
  view.canvas.setAttribute('aria-label', 'Range of levels selected');
  /** Where a handle is drawn: on the curve, or at the nearer side of the plot if it is out of view. */
  const handle = (index) => {
    const { range, invert } = params();
    return {
      x: view.xOf(clamp(range[index], view.range[0], view.range[1])),
      y: view.yOf(EDGES[index].full !== invert ? 1 : 0),
    };
  };
  const hit = ({ x, y }) => {
    let best = -1;
    let bestDistance = HIT_RADIUS;
    for (let index = 0; index < 4; index++) {
      const at = handle(index);
      const distance = Math.hypot(at.x - x, at.y - y);
      // Of two handles in one place, the pointer takes the one on its own side.
      if (distance < bestDistance || (distance === bestDistance && x > at.x)) {
        best = index;
        bestDistance = distance;
      }
    }
    return best;
  };
  let dragging = -1;
  view.overlay = (g) => {
    for (let index = 0; index < 4; index++) {
      const { x, y } = handle(index);
      const value = params().range[index];
      g.globalAlpha = value < view.range[0] || value > view.range[1] ? 0.5 : 1;
      g.beginPath();
      g.arc(x, y, 4, 0, 2 * Math.PI);
      g.fillStyle = index === dragging ? '#f4f4f4' : '#1c1c1c';
      g.fill();
      g.lineWidth = 1.5;
      g.strokeStyle = '#f4f4f4';
      g.stroke();
    }
    g.globalAlpha = 1;
  };
  view.onPointerDown = (event, point) => {
    dragging = hit(point);
    if (dragging < 0) return false; // the plot pans instead
    view.draw();
    return true;
  };
  view.onPointerMove = (event, point) => {
    if (dragging >= 0) setEdge(dragging, point.value);
  };
  view.onPointerUp = () => {
    dragging = -1;
    view.draw();
  };
  const edges = EDGES.map(({ label, title }, index) => numberField({
    label, title, onChange: (value) => setEdge(index, value),
  }));

  // --- Hues -----------------------------------------------------------------

  const hueOn = el('input', { type: 'checkbox', onchange: () => update({ hueOn: hueOn.checked }) });
  const hueField = el('label', {
    class: 'check-field',
    title: 'Select only pixels whose colour lies in a range of hues. Grey pixels have no hue and are left out.',
  }, hueOn, el('span', { textContent: 'Only a range of hues' }));

  const huePlot = el('canvas', {
    class: 'hue-plot',
    title: 'The hues in the picture and the range selected. Click or drag to choose the hue.',
  });
  huePlot.style.height = `${HUE_PLOT_HEIGHT}px`;
  huePlot.setAttribute('aria-label', 'Hues in the picture and the range selected');
  /** How much of a colour of hue h the range of hues selects, saturation aside. */
  const hueWeight = (h) => {
    const { hue, hueWidth, hueSoft } = params();
    const away = Math.abs(((h - hue + 540) % 360) - 180);
    const half = hueWidth / 2;
    return away <= half ? 1 : away >= half + hueSoft ? 0 : 1 - (away - half) / hueSoft;
  };
  const drawHues = () => {
    const width = huePlot.clientWidth;
    if (!width) return;
    const dpr = devicePixelRatio || 1;
    if (huePlot.width !== Math.round(width * dpr)) {
      huePlot.width = Math.round(width * dpr);
      huePlot.height = Math.round(HUE_PLOT_HEIGHT * dpr);
    }
    const g = huePlot.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, HUE_PLOT_HEIGHT);
    g.fillStyle = '#141414';
    g.fillRect(0, 0, width, HUE_PLOT_HEIGHT);
    const strip = 4; // a band of the hues themselves along the foot
    const top = 4;
    const base = HUE_PLOT_HEIGHT - strip - 1;
    const counts = ctx.pipeline.maskInfo(ctx.index())?.hues;
    const peak = counts ? Math.max(...counts) : 0;
    const step = width / HUE_BINS;
    for (let bin = 0; bin < HUE_BINS; bin++) {
      const hue = ((bin + 0.5) * 360) / HUE_BINS;
      g.fillStyle = `hsl(${hue} 85% 50%)`;
      g.fillRect(bin * step, HUE_PLOT_HEIGHT - strip, step + 0.5, strip);
      if (!peak) continue;
      const rise = (counts[bin] / peak) * (base - top);
      g.fillStyle = `hsl(${hue} 70% 42%)`;
      g.fillRect(bin * step, base - rise, step + 0.5, rise);
    }
    // The range selected, as a line from "left out" at the foot to "in full" at the top.
    g.beginPath();
    for (let x = 0; x <= width; x += 0.5) {
      const y = base - hueWeight((x / width) * 360) * (base - top);
      if (x === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(0, 0, 0, 0.55)';
    g.lineWidth = 3.5;
    g.stroke();
    g.strokeStyle = '#ececec';
    g.lineWidth = 1.5;
    g.stroke();
  };
  new ResizeObserver(drawHues).observe(huePlot);
  const pickHue = (event) => {
    const rect = huePlot.getBoundingClientRect();
    update({ hue: Math.round(clamp((event.clientX - rect.left) / rect.width, 0, 1) * 359) });
  };
  huePlot.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    huePlot.setPointerCapture(event.pointerId);
    pickHue(event);
  });
  huePlot.addEventListener('pointermove', (event) => {
    if (huePlot.hasPointerCapture(event.pointerId)) pickHue(event);
  });

  const hue = sliderField({
    label: 'Hue',
    title: 'The hue at the middle of the range, in degrees (0 red, 120 green, 240 blue)',
    min: 0,
    max: 359,
    step: 1,
    digits: 3,
    rangeClass: 'hue-range',
    onChange: (value) => update({ hue: Math.round(value) }),
  });
  const hueWidth = sliderField({
    label: 'Width',
    title: 'How many degrees of hue are selected in full',
    min: HUE_WIDTH_RANGE[0],
    max: HUE_WIDTH_RANGE[1],
    step: 1,
    digits: 3,
    onChange: (value) => update({ hueWidth: value }),
  });
  const hueSoft = sliderField({
    label: 'Soft edge',
    title: 'Degrees over which the selection fades out, either side of the range',
    min: HUE_SOFT_RANGE[0],
    max: HUE_SOFT_RANGE[1],
    step: 1,
    digits: 3,
    onChange: (value) => update({ hueSoft: value }),
  });
  const saturation = sliderField({
    label: 'Saturation',
    title: 'Colours at least this saturated count in full; weaker colours count for proportionately less',
    min: 0,
    max: 1,
    step: 0.01,
    digits: 3,
    onChange: (value) => update({ saturation: value }),
  });
  const hueControls = el('div', { class: 'editor' },
    huePlot, hue.element, hueWidth.element, hueSoft.element, saturation.element);
  const hueSection = el('div', { class: 'editor' }, hueField, hueControls);

  // --- The rest -------------------------------------------------------------

  const blur = sliderField({
    label: 'Blur (px)',
    title: 'Soften the mask with a Gaussian blur of this many image pixels (its sigma)',
    min: 0,
    max: BLUR_MAX,
    step: 1,
    digits: 3,
    curve: 3,
    onChange: (value) => update({ blur: value }),
  });
  const invert = el('input', { type: 'checkbox', onchange: () => update({ invert: invert.checked }) });
  const invertField = el('label', {
    class: 'check-field', title: 'Select what the settings above leave out, and leave out what they select',
  }, invert, el('span', { textContent: 'Invert' }));
  const show = button('Show mask', () => ctx.showMask(!ctx.maskShown()), {
    title: 'Show the mask in place of the picture: white is where the layers below act, which takes in '
      + 'the mask above if this one is combined with it. Escape goes back.',
  });
  const note = el('p', { class: 'editor-note' });

  const element = el('div', { class: 'editor mask-editor' },
    note,
    view.element,
    el('div', { class: 'field-row' }, ...edges.map((edge) => edge.element)),
    hueSection,
    blur.element,
    invertField,
    el('div', { class: 'button-row' },
      show,
      // What the mask does with the mask above is not part of the selection: it stays.
      button('Reset', () => update({ ...mask.defaults(), combine: combine() }), { title: 'Select everything again' })));

  return {
    element,
    header,
    refreshHeader() {
      for (const option of combineButtons) option.setAttribute('aria-pressed', option.value === combine());
    },
    refresh() {
      const p = params();
      const colour = ctx.channels() === 3;
      view.curve = levelCurve();
      edges.forEach((edge, index) => edge.set(p.range[index]));
      view.draw();

      hueSection.hidden = !colour;
      hueOn.checked = p.hueOn;
      hueControls.hidden = !p.hueOn;
      hue.set(p.hue);
      hueWidth.set(p.hueWidth);
      hueSoft.set(p.hueSoft);
      saturation.set(p.saturation);
      if (colour && p.hueOn) drawHues();

      blur.set(p.blur);
      invert.checked = p.invert;
      show.setAttribute('aria-pressed', ctx.maskShown());

      // What the mask comes to, and what to do with it.
      const info = ctx.pipeline.maskInfo(ctx.index());
      const how = combine();
      const above = ctx.isMasked();
      const notes = [];
      if (info?.op.all && above && how !== 'new') {
        // Everything, combined with the mask above.
        notes.push(how === 'add'
          ? 'Everything is selected, so adding it to the mask above selects everything: the layers below act '
            + 'on the whole picture.'
          : how === 'intersect'
            ? 'Everything is selected, so the mask above stands as it is. Drag the corners of the line below, '
              + 'or choose a range of hues, to keep only a part of it.'
            : 'Everything is selected and taken out of the mask above, so the layers below do nothing. Drag the '
              + 'corners of the line below, or choose a range of hues, to take out only a part of it.');
      } else if (info?.op.all && how !== 'subtract') {
        notes.push(above
          ? 'Everything is selected, so the mask above ends here: the layers below act on the whole picture.'
          : 'Everything is selected. Drag the corners of the line below, or choose a range of hues, to '
            + 'pick out the part of the picture that the layers below should act on.');
      } else if (info) {
        notes.push(info.coverage > 0
          ? `${coverageNote(how, above, info.coverage)} The layers below act only there, until the next `
            + 'Mask or Unmask layer.'
          : 'Nothing is selected, so the layers below do nothing.');
        if (info.built === false) {
          notes.push(info.crowded
            ? 'There are too many blurred masks above this one for its blur to be shown; exported images have it.'
            : 'This graphics card cannot show the blur; exported images have it.');
        }
        if (ctx.layersBelow() === 0) notes.push('Add layers below this one to work on the selection.');
      }
      note.textContent = notes.join(' ');
      note.hidden = notes.length === 0;
    },
  };
}
