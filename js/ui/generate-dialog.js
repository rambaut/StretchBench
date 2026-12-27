// The Generate stack dialog: say what the picture is of, and get a stack fitted to it.
//
// The dialog floats over a corner of the picture and does not take the page over: the
// picture can still be panned and zoomed, because the point of it is to look. Every change
// of a control makes the stack again (../generate/generate.js) from what was measured of
// the image when the dialog opened (../generate/analyse.js) and puts it in place of the
// stack, so the picture and the layer cards show it at once. None of that is a step to
// undo: the history is suspended while the dialog is open. Cancel puts back the stack
// that was there; Use this stack keeps the new one, as one step.

import { analyseImage } from '../generate/analyse.js';
import {
  BACKGROUND_RANGE, FILTERS, STARS, STRENGTHS, TARGETS, defaultOptions, generateStack,
} from '../generate/generate.js';
import { formatPercent, formatSample } from '../format.js';
import { button, el, sliderField } from './fields.js';

const TARGET_HINTS = {
  galaxy: 'A small, bright object on a dark sky: the core is kept from burning out and the faint outer parts are raised',
  reflection: 'Faint dust lit by stars: a brighter background and a lift of what is only just above it',
  emission: 'Glowing gas: more contrast between the background and the body of the nebula',
};
const FILTER_HINTS = {
  broadband: 'A colour camera, or red, green and blue filters',
  'ha-oiii': 'A dual-band filter on a colour camera: red is Hα, green and blue are OIII',
  'oiii-sii': 'A dual-band filter on a colour camera: red is SII, green and blue are OIII',
  sho: 'Three lines in the Hubble palette: red is SII, green is Hα, blue is OIII',
};
const STRENGTH_LABELS = { gentle: 'Gentle', medium: 'Medium', strong: 'Strong' };
const STRENGTH_HINTS = {
  gentle: 'A restrained stretch, with the least noise',
  medium: 'A stretch for most pictures',
  strong: 'Brings out the most, noise included',
};
const STAR_LABELS = { auto: 'Auto', present: 'Present', removed: 'Removed' };
const STAR_HINTS = {
  auto: 'Go by whether stars are found in the image',
  present: 'The picture has stars: colour and the lifting of faint parts are kept off them',
  removed: 'The stars have been taken out: nothing is held back for them',
};

/**
 * The filters an image says it was taken through (its FILTER keyword), as a key of
 * FILTERS, or null if it does not say or it is not one of them.
 */
export function filtersOf(image) {
  const named = image.keywords?.find((keyword) => /^FILTER$/i.test(keyword.name) && keyword.value)?.value;
  if (typeof named !== 'string') return null;
  const name = named.toLowerCase().replace(/[^a-z0-9]/g, '');
  const ha = /ha|halpha/.test(name);
  const oiii = /oiii|o3/.test(name);
  const sii = /sii|s2/.test(name);
  if (ha && oiii && sii) return 'sho';
  if (/^sho$/.test(name)) return 'sho';
  if (ha && oiii) return 'ha-oiii';
  if (sii && oiii) return 'oiii-sii';
  if (/^(rgb|lrgb|l|luminance|uvir|uvircut|none|clear|osc)$/.test(name)) return 'broadband';
  return null;
}

/**
 * A row of the dialog: a label and one of several choices, beside it or (`wide`) under it.
 * Returns { element, set(value) }.
 */
function choice(label, options, onChange, wide = false) {
  const buttons = options.map(([value, text, title]) => {
    const node = el('button', { type: 'button', textContent: text, title, onclick: () => onChange(value) });
    node.value = value;
    return node;
  });
  return {
    element: el('div', { class: wide ? 'dialog-row wide' : 'dialog-row' },
      el('span', { class: 'dialog-label', textContent: label }),
      el('div', { class: 'channel-select choice', role: 'group', 'aria-label': label }, ...buttons)),
    set(value) {
      for (const node of buttons) node.setAttribute('aria-pressed', String(node.value === value));
    },
  };
}

export class GenerateDialog {
  /**
   * @param {HTMLDialogElement} dialog
   * @param {{ stack, history, image: () => object | null, onOpen?: () => void, onClose?: () => void }} context
   * `image` gives the image that is open; `onOpen` and `onClose` are called as the dialog
   * opens and after it has closed.
   */
  constructor(dialog, { stack, history, image, onOpen, onClose }) {
    Object.assign(this, { dialog, stack, history, image, onOpen, onClose });
    this.options = null;
    this.touched = {}; // the controls that the user has set, which a change of target leaves alone
    this.last = null; // the choices made last time, for the rest of the session
    this.analysis = null;
    this.snapshot = null;
    this.frame = 0;
    this.editing = null; // an Escape that belongs to a number being typed, not to the dialog

    const change = (patch, touched) => {
      Object.assign(this.options, patch);
      if (touched) this.touched[touched] = true;
      this.refresh();
      this.schedule();
    };
    this.target = choice('Target',
      Object.entries(TARGETS).map(([key, { label }]) => [key, label, TARGET_HINTS[key]]),
      (target) => this.retarget({ target }), true);
    this.filters = choice('Filters',
      Object.entries(FILTERS).map(([key, { short }]) => [key, short, FILTER_HINTS[key]]),
      (filters) => this.retarget({ filters }), true);
    this.strength = choice('Strength',
      STRENGTHS.map((key) => [key, STRENGTH_LABELS[key], STRENGTH_HINTS[key]]),
      (strength) => change({ strength }, 'strength'));
    this.stars = choice('Stars',
      STARS.map((key) => [key, STAR_LABELS[key], STAR_HINTS[key]]),
      (stars) => change({ stars }));
    this.background = sliderField({
      label: 'Background',
      title: 'How bright the background of the picture is made',
      min: BACKGROUND_RANGE[0],
      max: BACKGROUND_RANGE[1],
      step: 0.005,
      digits: 3,
      onChange: (background) => change({ background }, 'background'),
    });
    this.colour = sliderField({
      label: 'Colour boost',
      title: 'How much colour is put back after the stretch, in percent. With narrowband filters it '
        + 'also says how far the fainter lines are brought up towards the strongest.',
      min: 0,
      max: 100,
      step: 1,
      digits: 3,
      onChange: (percent) => change({ colour: percent / 100 }, 'colour'),
    });
    this.found = el('p', { class: 'dialog-note' });
    this.warning = el('p', { class: 'dialog-note warning-note' });
    this.count = el('span', { class: 'dialog-count' });

    dialog.classList.add('generate-dialog');
    dialog.setAttribute('aria-label', 'Generate stack');
    dialog.tabIndex = -1; // takes the focus itself when it opens, not its first control
    dialog.replaceChildren(
      el('h2', { textContent: 'Generate stack' }),
      el('p', { class: 'dialog-note', textContent: 'Replaces the stack with one fitted to this image. Every layer can be changed afterwards.' }),
      this.target.element,
      this.filters.element,
      this.strength.element,
      this.background.element,
      this.stars.element,
      this.colour.element,
      this.found,
      this.warning,
      el('div', { class: 'dialog-buttons' },
        button('Defaults', () => this.reset(), { title: 'Put the controls back to where this target starts' }),
        this.count,
        button('Cancel', () => this.cancel(), { title: 'Put back the stack that was there (Escape)' }),
        button('Use this stack', () => this.accept(), { class: 'button small primary' })),
    );
    // Seen on the way down, before a number field has dealt with the key itself.
    dialog.addEventListener('keydown', (event) => {
      this.editing = event.key === 'Escape' && event.target.editing?.() ? event : null;
    }, true);
    // The browser closes a dialog by itself in some cases (a form's cancel, for one).
    dialog.addEventListener('close', () => {
      if (this.snapshot) this.cancel();
    });
  }

  get isOpen() {
    return this.dialog.open;
  }

  /** Open the dialog on the image that is open, and show a first stack for it. */
  open() {
    const image = this.image();
    if (!image || this.isOpen) return;
    this.onOpen?.();
    this.history.suspend();
    this.snapshot = this.stack.snapshot();
    this.analysis = analyseImage(image);
    const colour = this.analysis.channels === 3;
    // What was chosen last time is where to start, except that an image which says what
    // filters it was taken through knows better.
    const kept = this.last?.image === image ? this.last : this.last && { ...this.last, options: { ...this.last.options, filters: filtersOf(image) ?? this.last.options.filters } };
    const filters = colour ? kept?.options.filters ?? filtersOf(image) ?? 'broadband' : 'broadband';
    this.options = defaultOptions(this.analysis, kept?.options.target, filters);
    this.touched = {};
    if (kept) {
      // What was set by hand last time is kept; the rest goes with the target.
      this.touched = { ...kept.touched };
      for (const key of Object.keys(this.touched)) this.options[key] = kept.options[key];
      this.options.stars = kept.options.stars;
    }
    this.filters.element.hidden = !colour;
    this.colour.element.hidden = !colour;
    this.describe();
    this.refresh();
    this.dialog.show();
    this.dialog.focus();
    this.apply();
  }

  /** Change the target or the filters: the controls not yet set by hand go to its defaults. */
  retarget(patch) {
    const next = { ...this.options, ...patch };
    const defaults = defaultOptions(this.analysis, next.target, next.filters);
    for (const key of ['strength', 'background', 'colour']) {
      if (!this.touched[key]) next[key] = defaults[key];
    }
    this.options = next;
    this.refresh();
    this.schedule();
  }

  /** Back to where the target starts. */
  reset() {
    this.touched = {};
    this.options = defaultOptions(this.analysis, this.options.target, this.options.filters);
    this.refresh();
    this.schedule();
  }

  /** What was measured, in words. */
  describe() {
    const { background, noise, coverage, stars, core, skyless, faint, looksStretched, empty } = this.analysis;
    if (empty) {
      this.found.textContent = 'There is nothing in this image to measure.';
      this.warning.hidden = true;
      return;
    }
    const levels = background.map(formatSample).join(', ');
    const scatter = formatSample(Math.max(...noise));
    // (Its brightest part that is wider than a star: the core that a galaxy's stack keeps.)
    const object = faint ? 'Little stands out from it'
      : `The object fills ${formatPercent(coverage)} of the frame${core ? ` and reaches ${formatSample(core.level)}` : ''}`;
    this.found.textContent = `Background ${levels}, noise ${scatter}. ${object}. `
      + `${stars.present ? 'Stars were found.' : 'No stars were found.'}`;
    const notes = [];
    if (looksStretched) notes.push('This image does not look linear: the stack is made for one that is.');
    else if (skyless) notes.push('No plain sky was found, so the darkest part of the picture is taken for the background.');
    this.warning.textContent = notes.join(' ');
    this.warning.hidden = notes.length === 0;
  }

  /** Show the options in the controls. */
  refresh() {
    const { target, filters, strength, stars, background, colour } = this.options;
    this.target.set(target);
    this.filters.set(filters);
    this.strength.set(strength);
    this.stars.set(stars);
    this.background.set(background);
    this.colour.set(Math.round(colour * 100));
  }

  /** Make the stack again before the next frame, however many controls have changed. */
  schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.apply());
  }

  /** Make the stack for the options as they are and put it in place. */
  apply() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    const layers = generateStack(this.analysis, this.options);
    this.stack.load(layers);
    this.count.textContent = `${layers.length} layers`;
  }

  /** Keep the generated stack, as one step to undo. Returns whether the dialog was open. */
  accept() {
    if (!this.isOpen) return false;
    if (this.frame) this.apply();
    this.finish();
    return true;
  }

  /** Put back the stack that was there. Returns whether the dialog was open. */
  cancel() {
    if (!this.snapshot) return false;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.stack.restore(this.snapshot);
    this.finish();
    return true;
  }

  /**
   * An Escape key from anywhere on the page: closes the dialog, unless the key was for a
   * number being typed in it. Returns whether the key has been dealt with.
   */
  escape(event) {
    if (!this.isOpen) return false;
    if (this.editing !== event) this.cancel();
    return true;
  }

  finish() {
    this.last = { options: { ...this.options }, touched: { ...this.touched }, image: this.image() };
    this.snapshot = null;
    this.analysis = null;
    this.history.resume();
    if (this.dialog.open) this.dialog.close();
    this.onClose?.();
  }
}
