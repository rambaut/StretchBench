// Controls for a sample-stretch layer: buttons that arm the placing of samples on the
// image, a target for each zone, the chosen colours, and the fitted curve over a histogram
// of what it is applied to.

import { HistogramView } from './histogram-view.js';
import { button, el, numberField, numberInput } from './fields.js';
import {
  MAX_COLOURS, NEBULA_ZONES, SHADOWS_RANGE, SIZE_RANGE, ZONES, fit, pureColour,
} from '../stretch/types/samples.js';

const ZONE_NAMES = { background: 'Background', dim: 'Dim', mid: 'Mid', bright: 'Bright' };
const ZONE_TAGS = { background: 'Bg', dim: 'Dim', mid: 'Mid', bright: 'Bright' };
const ZONE_TINTS = { background: '#86b4e0', dim: '#a6a6a6', mid: '#d2d2d2', bright: '#ffffff' };
const ZONE_HINTS = {
  background: 'Then click patches of empty sky, where there is no nebulosity',
  dim: 'Then click patches of the faintest nebulosity you want to see',
  mid: 'Then click patches of nebulosity of middling strength',
  bright: 'Then click patches of the brightest nebulosity',
};
const CHANNEL_CURVES = ['#e08080', '#80d080', '#8098e8'];
const HUE_NAMES = [
  [15, 'red'], [45, 'orange'], [70, 'yellow'], [160, 'green'], [200, 'teal'], [260, 'blue'],
  [290, 'violet'], [345, 'magenta'], [360, 'red'],
];

// Sky noise beyond this much output brightness is worth a word in the card.
const GRAINY = 0.1;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const css = ([r, g, b]) => `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`;
const hueName = (hue) => HUE_NAMES.find(([limit]) => hue < limit)[1];
const list = (words) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** Targets in zone order with `zone` set to `value` and the others moved out of its way. */
function withTarget(targets, zones, zone, value) {
  const out = { ...targets, [zone]: clamp(value, 0, 1) };
  const at = zones.indexOf(zone);
  for (let i = at + 1; i < zones.length; i++) out[zones[i]] = Math.max(out[zones[i]], out[zones[i - 1]]);
  for (let i = at - 1; i >= 0; i--) out[zones[i]] = Math.min(out[zones[i]], out[zones[i + 1]]);
  return out;
}

/**
 * `ctx` (see layer-panel.js) gives access to the layer: `layer`, params(), setParams(patch),
 * channels(), index(), sync(), the `pipeline`, the usual histogram `source`,
 * fitRange(summary), activate() (show this layer's samples on the image),
 * layersAbove() and useOnOriginal().
 */
export function samplesEditor(ctx) {
  let placing = null; // { zone, colour }: what a click on the image places
  let selected = null; // id of the sample picked out on the image
  let shown = null; // id of the colour whose curve is on show, in colours mode
  let result = fit(ctx.layer, ctx.channels());
  let knots = []; // [{ x, y, tint }] drawn on the curve
  const params = () => ctx.params();
  const update = (patch) => ctx.setParams(patch);
  /** Redraw now, after something that is not a change to the layer. */
  const rerender = () => {
    ctx.sync();
    editor.refresh();
    ctx.activate();
  };

  // --- Samples --------------------------------------------------------------

  const tintOf = (sample) => {
    if (sample.colour === null) return ZONE_TINTS[sample.zone];
    const part = result.parts.find((p) => p.kind === 'colour' && p.id === sample.colour);
    return part?.hue === null || !part ? '#b0b0b0' : css(part.colour);
  };
  const overlayTarget = {
    samples: () => {
      const { samples, size, colours } = params();
      return samples.map((sample) => {
        const number = colours.findIndex((colour) => colour.id === sample.colour) + 1;
        return {
          id: sample.id,
          x: sample.x,
          y: sample.y,
          size,
          tag: number ? `${number} ${ZONE_TAGS[sample.zone]}` : ZONE_TAGS[sample.zone],
          name: `${ZONE_NAMES[sample.zone]} sample${number ? ` of colour ${number}` : ''}`,
          tint: tintOf(sample),
          selected: sample.id === selected,
        };
      });
    },
    placing: () => !!placing,
    place: (x, y) => {
      const { samples, nextId } = params();
      selected = nextId;
      update({ samples: [...samples, { id: nextId, x, y, zone: placing.zone, colour: placing.colour }], nextId: nextId + 1 });
    },
    move: (id, x, y) => update({
      samples: params().samples.map((sample) => (sample.id === id ? { ...sample, x, y } : sample)),
    }),
    select: (id) => {
      if (selected === id) return;
      selected = id;
      ctx.activate();
    },
    remove: (id) => {
      if (selected === id) selected = null;
      update({ samples: params().samples.filter((sample) => sample.id !== id) });
    },
    stopPlacing: () => {
      placing = null;
      rerender();
    },
  };
  const arm = (zone, colour = null) => {
    const same = placing && placing.zone === zone && placing.colour === colour;
    placing = same ? null : { zone, colour };
    if (colour !== null) shown = colour;
    rerender();
  };
  const armed = (zone, colour = null) => !!placing && placing.zone === zone && placing.colour === colour;
  const count = (zone, colour = null) => params().samples
    .filter((sample) => sample.zone === zone && sample.colour === colour).length;

  // --- Zones ------------------------------------------------------------------

  const setTarget = (zone, value) => {
    const { targets, colours } = params();
    const next = withTarget(targets, ZONES, zone, value);
    update({
      targets: next,
      // No colour's zone may be asked to be darker than the background.
      colours: colours.map((colour) => ({
        ...colour,
        targets: Object.fromEntries(NEBULA_ZONES.map((z) => [z, Math.max(colour.targets[z], next.background)])),
      })),
    });
  };
  const placeButton = (zone, colour, compact) => {
    const number = el('span', { class: 'zone-count' });
    const element = el('button', {
      type: 'button',
      class: compact ? 'zone-button compact' : 'zone-button',
      title: `${ZONE_HINTS[zone]}. Press again, or Escape, to stop.`,
      onclick: () => arm(zone, colour),
    },
    compact ? null : el('span', { class: 'zone-dot', style: `background: ${ZONE_TINTS[zone]}` }),
    el('span', { textContent: ZONE_NAMES[zone] }), number);
    return {
      element,
      refresh() {
        const n = count(zone, colour);
        number.textContent = n || '';
        element.setAttribute('aria-pressed', armed(zone, colour));
        element.setAttribute('aria-label',
          `Place ${ZONE_NAMES[zone]} samples${colour === null ? '' : ' of this colour'} (${n} placed)`);
      },
    };
  };
  const zoneRows = ZONES.map((zone) => {
    const place = placeButton(zone, null, false);
    const range = el('input', {
      type: 'range', min: 0, max: 1, step: 0.005, 'aria-label': `${ZONE_NAMES[zone]} target`,
      title: 'How bright this zone should come out',
    });
    range.addEventListener('input', () => setTarget(zone, Number(range.value)));
    const number = numberInput({ min: 0, max: 1, digits: 3, step: 0.01, onChange: (value) => setTarget(zone, value) });
    number.input.setAttribute('aria-label', `${ZONE_NAMES[zone]} target`);
    return {
      element: el('div', { class: 'zone-row' }, place.element, range, number.input),
      refresh() {
        place.refresh();
        const value = params().targets[zone];
        range.value = value;
        number.set(value);
      },
    };
  });

  // --- Colours ------------------------------------------------------------------

  const setColour = (id, change) => update({
    colours: params().colours.map((colour) => (colour.id === id ? change(colour) : colour)),
  });
  const addColour = () => {
    const { colours, nextId, targets } = params();
    if (colours.length >= MAX_COLOURS) return;
    const { dim, mid, bright } = targets;
    shown = nextId;
    update({ colours: [...colours, { id: nextId, hue: null, targets: { dim, mid, bright } }], nextId: nextId + 1 });
  };
  const removeColour = (id) => {
    if (shown === id) shown = null;
    if (placing?.colour === id) placing = null;
    const { colours, samples } = params();
    update({
      colours: colours.filter((colour) => colour.id !== id),
      samples: samples.filter((sample) => sample.colour !== id),
    });
  };
  const colourRows = new Map(); // colour id → row
  const colourList = el('div', { class: 'colour-list' });
  const createColourRow = (id) => {
    const swatch = el('span', { class: 'colour-swatch' });
    const name = el('span');
    const title = el('button', {
      type: 'button', class: 'colour-title', title: 'Show this colour’s histogram and curve',
      onclick: () => {
        shown = id;
        rerender();
      },
    }, swatch, name);
    const places = NEBULA_ZONES.map((zone) => placeButton(zone, id, true));
    const remove = el('button', {
      type: 'button', class: 'icon-button', textContent: '×', title: 'Remove this colour and its samples',
      'aria-label': 'Remove this colour', onclick: () => removeColour(id),
    });
    const targets = NEBULA_ZONES.map((zone) => numberField({
      label: `${ZONE_NAMES[zone]} target`,
      min: 0,
      max: 1,
      digits: 3,
      step: 0.01,
      onChange: (value) => setColour(id, (colour) => {
        const floor = Math.max(value, params().targets.background);
        return { ...colour, targets: withTarget(colour.targets, NEBULA_ZONES, zone, floor) };
      }),
    }));
    const setHue = (hue) => setColour(id, (colour) => ({ ...colour, hue }));
    const hueRange = el('input', { type: 'range', class: 'hue-range', min: 0, max: 359, step: 1, 'aria-label': 'Hue' });
    hueRange.addEventListener('input', () => setHue(Number(hueRange.value)));
    const hueNumber = numberInput({ min: 0, max: 359, digits: 3, step: 1, onChange: (value) => setHue(Math.round(value)) });
    hueNumber.input.setAttribute('aria-label', 'Hue in degrees');
    const measured = el('button', {
      type: 'button', class: 'tool-button', textContent: 'Measured',
      title: 'Use the colour measured from this colour’s samples', onclick: () => setHue(null),
    });
    const note = el('p', { class: 'editor-note' });
    const element = el('div', { class: 'colour-row' },
      el('div', { class: 'colour-head' }, title, remove),
      el('div', { class: 'colour-places' }, ...places.map((place) => place.element)),
      el('div', { class: 'field-row' }, ...targets.map((target) => target.element)),
      el('div', { class: 'hue-row' }, el('span', { textContent: 'Hue' }), hueRange, hueNumber.input, measured),
      note);
    return {
      element,
      refresh(colour, number, part) {
        // Before there is a fit to ask, a hue given by hand still shows.
        const hue = part?.hue ?? colour.hue;
        swatch.style.background = hue === null ? 'none' : css(part?.colour ?? pureColour(hue));
        name.textContent = hue === null ? `Colour ${number}` : `Colour ${number} · ${hueName(hue)} ${Math.round(hue)}°`;
        title.setAttribute('aria-pressed', shown === id);
        for (const place of places) place.refresh();
        NEBULA_ZONES.forEach((zone, i) => targets[i].set(colour.targets[zone]));
        hueRange.value = hue ?? 0;
        hueNumber.set(hue === null ? NaN : Math.round(hue));
        measured.setAttribute('aria-pressed', colour.hue === null);
        measured.disabled = colour.hue === null;
        const notes = [];
        if (part?.dropped) notes.push('Too close to another colour to tell them apart, so it is left out.');
        else if (hue === null) notes.push('Press Dim, Mid or Bright here, then click nebulosity of this colour.');
        else if (part?.ignored.length) notes.push(ignoredNote(part.ignored));
        note.textContent = notes.join(' ');
        note.hidden = notes.length === 0;
      },
    };
  };
  const addButton = button('Add colour', addColour, {
    title: `Give a colour of nebulosity its own samples and stretch (up to ${MAX_COLOURS})`,
  });
  const coloursSection = el('div', { class: 'colours' },
    el('h3', { textContent: 'Colours with a stretch of their own' }), colourList,
    el('div', { class: 'button-row' }, addButton));

  // --- Settings ---------------------------------------------------------------

  const size = numberField({
    label: 'Sample size (px)',
    title: 'Side of each sample square, in image pixels',
    min: SIZE_RANGE[0],
    max: SIZE_RANGE[1],
    digits: 3,
    step: 2,
    onChange: (value) => {
      const whole = Math.round(value);
      update({ size: clamp(whole % 2 ? whole : whole + 1, ...SIZE_RANGE) });
    },
  });
  const shadows = numberField({
    label: 'Black point (σ)',
    title: 'How far below the background black is put, in units of the background’s noise',
    min: SHADOWS_RANGE[0],
    max: SHADOWS_RANGE[1],
    digits: 3,
    step: 0.1,
    onChange: (value) => update({ shadows: value }),
  });
  const neutral = el('input', { type: 'checkbox', onchange: () => update({ neutral: neutral.checked }) });
  const neutralField = el('label', {
    class: 'check-field',
    title: 'Bring the background to a neutral grey. Otherwise it keeps the colour it has.',
  }, neutral, el('span', { textContent: 'Neutral background' }));

  // --- The plot ---------------------------------------------------------------

  const view = new HistogramView({ height: 130, inset: 5 });
  view.overlay = (g, plot) => {
    for (const knot of knots) {
      const x = plot.xOf(knot.x);
      if (x < -6 || x > plot.width + 18) continue;
      g.beginPath();
      g.arc(x, plot.yOf(knot.y), 3.5, 0, 2 * Math.PI);
      g.fillStyle = knot.tint;
      g.fill();
      g.lineWidth = 1.2;
      g.strokeStyle = '#101010';
      g.stroke();
    }
  };
  /** The range that frames both the data and the levels the curve is pinned at. */
  const framed = ([low, high]) => {
    const last = knots.reduce((most, knot) => Math.max(most, knot.x), -Infinity);
    if (!(last > high)) return [low, high];
    return [low, Math.min(1, last + (last - low) * 0.08, low + (high - low) * 4)];
  };
  const dots = (part, tint) => part.knots.map((knot) => ({ x: knot.x, y: knot.y, tint: tint ?? ZONE_TINTS[knot.zone] }));
  const ignoredNote = (zones) => {
    const names = zones.map((zone) => ZONE_NAMES[zone]);
    return `${list(names)} ${names.length > 1 ? 'are' : 'is'} not brighter than the zone below, `
      + `by measurement or by target, and ${names.length > 1 ? 'are' : 'is'} left out.`;
  };

  const note = el('p', { class: 'editor-note' });
  const originalNote = el('p', { class: 'editor-note' });
  const original = el('div', { class: 'original-row' }, originalNote,
    button('Use on the original data', () => ctx.useOnOriginal(), {
      title: 'Move this layer to the top of the stack and switch the other layers off',
    }));
  const clear = button('Remove all samples', () => {
    selected = null;
    update({ samples: [] });
  });

  const element = el('div', { class: 'editor samples-editor', onpointerdown: () => ctx.activate() },
    note,
    view.element,
    el('div', { class: 'zone-rows' },
      el('div', { class: 'zone-heading' },
        el('span', { textContent: 'Place samples' }), el('span', { textContent: 'Target brightness' })),
      ...zoneRows.map((row) => row.element)),
    coloursSection,
    el('div', { class: 'field-row' }, size.element, shadows.element),
    neutralField,
    original,
    el('div', { class: 'button-row' }, clear));

  const editor = {
    element,
    overlayTarget,
    refresh() {
      const { layer } = ctx;
      const p = params();
      const channels = ctx.channels();
      const index = ctx.index();
      result = fit(layer, channels);
      const inColours = channels === 3 && layer.mode === 'colours';
      // Samples and colours can vanish under us (undo, a loaded stack).
      if (selected !== null && !p.samples.some((sample) => sample.id === selected)) selected = null;
      if (placing?.colour != null && !p.colours.some((colour) => colour.id === placing.colour)) placing = null;
      if (placing?.colour != null && !inColours) placing = null;
      if (shown !== null && !p.colours.some((colour) => colour.id === shown)) shown = null;

      // The plot: what the curve is applied to, the curve, and where it is pinned.
      const mixParts = result.parts.filter((part) => part.component !== undefined);
      if (result.op?.kind === 'mix') {
        const part = mixParts.find((candidate) => candidate.kind === 'colour' && candidate.id === shown) ?? mixParts[0];
        if (part.kind === 'colour') shown = part.id;
        const tint = css(part.colour.map((v) => 0.25 + 0.75 * v));
        knots = dots(part);
        view.curve = [{ fn: part.fn, color: tint }];
        const live = ctx.pipeline.isMix(index);
        view.source = {
          histograms: (lo, hi, bins) => (live ? [{
            counts: ctx.pipeline.mixHistogram(index, part.component, lo, hi, bins),
            color: css(part.colour.map((v) => 0.12 + 0.5 * v)),
          }] : []),
          fit: () => framed(live
            ? ctx.fitRange(ctx.pipeline.mixSummary(index, part.component))
            : [0, part.pedestal * 3]),
        };
      } else {
        const parts = result.parts.filter((part) => part.kind === 'channel' || part.kind === 'luminance');
        knots = parts.flatMap((part) => dots(part, parts.length > 1 ? CHANNEL_CURVES[part.channel] : null));
        if (parts.length > 1) view.curve = parts.map((part) => ({ fn: part.fn, color: CHANNEL_CURVES[part.channel] }));
        else view.curve = parts[0]?.fn ?? result.op?.fns?.[0] ?? ((x) => x);
        view.source = { histograms: ctx.source.histograms, fit: () => framed(ctx.source.fit()) };
      }

      for (const row of zoneRows) row.refresh();

      // Colours.
      coloursSection.hidden = !inColours;
      if (inColours) {
        const ids = p.colours.map((colour) => colour.id);
        for (const [id, row] of colourRows) {
          if (!ids.includes(id)) {
            row.element.remove();
            colourRows.delete(id);
          }
        }
        p.colours.forEach((colour, i) => {
          let row = colourRows.get(colour.id);
          if (!row) colourRows.set(colour.id, row = createColourRow(colour.id));
          if (colourList.children[i] !== row.element) colourList.insertBefore(row.element, colourList.children[i] ?? null);
          row.refresh(colour, i + 1, result.parts.find((part) => part.kind === 'colour' && part.id === colour.id));
        });
        addButton.disabled = p.colours.length >= MAX_COLOURS;
      }

      size.set(p.size);
      shadows.set(p.shadows);
      neutral.checked = p.neutral;
      neutralField.hidden = channels !== 3 || layer.mode === 'luminance';
      clear.disabled = p.samples.length === 0;

      // What to do next, and what is not as it should be.
      const notes = [];
      const nebula = p.samples.some((sample) => sample.zone !== 'background');
      if (result.status !== 'fitted') {
        notes.push('Press Background, then click a patch of empty sky in the picture.');
        if (result.status === 'fallback') notes.push('Until then the picture is shown with an automatic stretch.');
      } else {
        if (!nebula) notes.push('Now press Dim, Mid or Bright and click nebulosity of that strength.');
        const general = result.parts.find((part) => part.kind !== 'colour');
        if (general?.ignored.length) notes.push(ignoredNote(general.ignored));
        if (result.alike) notes.push('The colours are close to one another, so telling them apart adds noise.');
        if (result.grain > GRAINY) {
          notes.push(`The sky’s noise comes out at about ±${result.grain.toFixed(2)} at 100% zoom, because the `
            + 'faintest samples are close to the noise. Noise that strong also makes the sky look brighter than '
            + 'its target. Lower targets give a smoother picture.');
        }
      }
      if (placing) {
        const of = placing.colour === null ? '' : ` of colour ${p.colours.findIndex((colour) => colour.id === placing.colour) + 1}`;
        notes.unshift(`Click the picture to place ${ZONE_NAMES[placing.zone]} samples${of}. Escape stops.`);
      }
      note.textContent = notes.join(' ');
      note.hidden = notes.length === 0;
      original.hidden = ctx.layersAbove() === 0;
      originalNote.textContent = inColours
        ? 'This layer is working on what the layers above it produce. Colours separate best on the original data.'
        : 'This layer is working on what the layers above it produce.';
      view.draw();
    },
  };
  return editor;
}
