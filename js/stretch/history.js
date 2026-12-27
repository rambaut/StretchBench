// Undo and redo for the stack.
//
// The stack changes many times during one gesture (every frame of a drag), so steps are
// recorded when a gesture ends: on commit(), which the page calls when the pointer is
// released, or after a short pause in changes made any other way.
//
// Something that tries out one stack after another, to be kept or dropped as a whole (the
// stack generator's dialog), suspends all of this while it does: whatever the stack has
// become when it resumes is a single step, or none if it is back where it was.

const PAUSE = 500; // milliseconds without a change before it is recorded as a step
const LIMIT = 200; // steps kept

/**
 * A layer's state apart from whether its card is collapsed, which is not worth a step, and
 * from what it has measured, which follows from the rest.
 */
const significant = (layers) => JSON.stringify(layers.map(({ collapsed, measured, ...rest }) => rest));

export class History {
  /** @param {import('./stack.js').Stack} stack */
  constructor(stack, onChange = () => {}) {
    this.stack = stack;
    this.onChange = onChange;
    this.past = [];
    this.future = [];
    this.holding = false; // a pointer is down: the gesture is still going on
    this.restoring = false;
    this.suspended = false; // changes are being tried out: none is a step
    this.timer = 0;
    this.present = this.capture();
    stack.subscribe(() => {
      if (this.restoring || this.suspended) return;
      clearTimeout(this.timer);
      if (!this.holding) this.timer = setTimeout(() => this.commit(), PAUSE);
    });
  }

  capture() {
    const layers = this.stack.snapshot();
    return { layers, key: significant(layers) };
  }

  get canUndo() {
    if (this.suspended) return false;
    return this.past.length > 0 || significant(this.stack.layers) !== this.present.key;
  }

  get canRedo() {
    if (this.suspended) return false;
    return this.future.length > 0 && significant(this.stack.layers) === this.present.key;
  }

  /** Forget everything: the stack as it is now becomes the starting point. */
  clear() {
    clearTimeout(this.timer);
    this.past = [];
    this.future = [];
    this.present = this.capture();
    this.onChange();
  }

  /**
   * A gesture is starting (pointer down) or has ended (pointer up). Either way, whatever
   * has changed up to now is a step of its own.
   */
  hold(holding) {
    this.commit();
    this.holding = holding;
  }

  /**
   * Stop recording: what has changed up to now is a step, and nothing after it is, nor
   * can anything be undone, until resume().
   */
  suspend() {
    this.commit();
    this.suspended = true;
    this.onChange();
  }

  /** Record again. The stack as it is now is one step on from where it was suspended. */
  resume() {
    this.suspended = false;
    this.commit();
    this.onChange();
  }

  /** Record the stack as a new step if it has changed since the last one. */
  commit() {
    clearTimeout(this.timer);
    if (this.suspended) return;
    const now = this.capture();
    if (now.key === this.present.key) {
      this.present = now; // keeps what is not significant up to date
      return;
    }
    this.past.push(this.present);
    if (this.past.length > LIMIT) this.past.shift();
    this.future = [];
    this.present = now;
    this.onChange();
  }

  undo() {
    if (this.suspended) return;
    this.commit();
    if (this.past.length === 0) return;
    this.future.push(this.present);
    this.apply(this.past.pop());
  }

  redo() {
    if (this.suspended) return;
    this.commit();
    if (this.future.length === 0) return;
    this.past.push(this.present);
    this.apply(this.future.pop());
  }

  apply(step) {
    this.present = step;
    this.restoring = true;
    try {
      this.stack.restore(step.layers);
    } finally {
      this.restoring = false;
    }
    this.onChange();
  }
}
