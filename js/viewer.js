// WebGL2 image viewer. Each channel is held as a 32-bit float texture and the stretch is
// applied per fragment from float transfer tables (see stretch/domain.js), so changing
// the stretch only costs a small texture upload and a redraw.

import { GLSL_DOMAIN, TABLE_HEIGHT, TABLE_WIDTH } from './stretch/domain.js';
import { MAX_MIX_STAGES, MAX_STAGES, STAGE_CHANNELS, STAGE_MIX } from './stretch/pipeline.js';

const BACKGROUND = [0.086, 0.086, 0.086]; // matches --canvas in style.css
const MAX_SCALE = 64;
const CLICK_SLOP = 4; // CSS pixels the pointer may travel and still count as a click
const FIT_MARGIN = 16; // CSS pixels kept clear around a fitted image
const ZOOM_STEPS = [
  1 / 64, 1 / 48, 1 / 32, 1 / 24, 1 / 16, 1 / 12, 1 / 8, 1 / 6, 1 / 4, 1 / 3, 1 / 2, 2 / 3,
  1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64,
];

const VERTEX_SHADER = `#version 300 es
void main() {
  // A single triangle covering the viewport.
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uChannel0;
uniform sampler2D uChannel1;
uniform sampler2D uChannel2;
uniform sampler2D uTransfer;   // the stretch: one float table per stage
uniform int uStageCount;
uniform int uStageKind[${MAX_STAGES}];
uniform vec3 uStageWeights[${MAX_STAGES}]; // luminance weights; for a mix, x is its index below
uniform mat3 uMixIn[${MAX_MIX_STAGES}];
uniform vec3 uMixInOffset[${MAX_MIX_STAGES}];
uniform mat3 uMixOut[${MAX_MIX_STAGES}];
uniform vec3 uMixOutOffset[${MAX_MIX_STAGES}];
uniform float uDither;         // dither amplitude in output units, or 0
uniform float uViewportHeight; // device pixels
uniform vec2 uImageSize;       // image pixels
uniform vec2 uOrigin;          // device pixel position of the image's top-left corner
uniform float uScale;          // device pixels per image pixel
uniform vec3 uBackground;

out vec4 fragColor;
${GLSL_DOMAIN}
// The stages of the stretch in turn; the twin of applyOps in stretch/apply.js.
vec3 stretch(vec3 rgb) {
  for (int stage = 0; stage < ${MAX_STAGES}; stage++) {
    if (stage >= uStageCount) break;
    if (uStageKind[stage] == ${STAGE_CHANNELS}) {
      // A curve for each channel.
      rgb = vec3(transfer(rgb.r, stage, 0), transfer(rgb.g, stage, 1), transfer(rgb.b, stage, 2));
    } else if (uStageKind[stage] == ${STAGE_MIX}) {
      // Three components of the pixel, a curve for each, and back to a pixel.
      int mixIndex = int(uStageWeights[stage].x);
      vec3 parts = uMixIn[mixIndex] * clamp(rgb, 0.0, 1.0) + uMixInOffset[mixIndex];
      parts = vec3(transfer(parts.x, stage, 0), transfer(parts.y, stage, 1), transfer(parts.z, stage, 2));
      rgb = clamp(uMixOut[mixIndex] * clamp(parts, 0.0, 1.0) + uMixOutOffset[mixIndex], 0.0, 1.0);
    } else {
      // A curve for the luminance, with the channels scaled alike to keep the colour.
      rgb = clamp(rgb, 0.0, 1.0);
      float luminance = dot(rgb, uStageWeights[stage]);
      float target = clamp(transfer(luminance, stage, 0), 0.0, 1.0);
      if (luminance > 0.0) {
        float scale = target / luminance;
        float peak = max(rgb.r, max(rgb.g, rgb.b));
        rgb = peak * scale > 1.0 ? rgb / peak : rgb * scale;
      } else {
        rgb = vec3(target);
      }
    }
  }
  return rgb;
}

void main() {
  vec2 pixel = vec2(gl_FragCoord.x, uViewportHeight - gl_FragCoord.y);
  vec2 uv = (pixel - uOrigin) / (uScale * uImageSize);
  vec3 rgb = vec3(texture(uChannel0, uv).r, texture(uChannel1, uv).r, texture(uChannel2, uv).r);
  rgb = stretch(rgb);
  // The canvas holds 8 bits per channel. Dithering by half a step either way before it
  // rounds keeps smooth gradients from banding without changing their average level.
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  rgb = clamp(rgb, 0.0, 1.0) + (noise - 0.5) * uDither;
  bool inside = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)));
  fragColor = vec4(inside ? rgb : uBackground, 1.0);
}`;

const UNIFORMS = [
  'uChannel0', 'uChannel1', 'uChannel2', 'uTransfer', 'uStageCount', 'uStageKind',
  'uStageWeights', 'uMixIn', 'uMixInOffset', 'uMixOut', 'uMixOutOffset', 'uDither',
  'uViewportHeight', 'uImageSize', 'uOrigin', 'uScale', 'uBackground',
];

/** A 3 × 3 matrix in row order as the column order that GLSL keeps. */
const columns = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const TRANSFER_UNIT = 3;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`Shader compilation failed: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

export class Viewer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ onViewChange?: (scale: number) => void, onHover?: (pixel: {x: number, y: number} | null) => void, onClick?: (point: {x: number, y: number}) => boolean }} callbacks
   *   `onClick` is given the image point that was clicked (the pointer went down and up in
   *   one place) and returns true if it made use of the click.
   */
  constructor(canvas, { onViewChange = () => {}, onHover = () => {}, onClick = () => false } = {}) {
    this.canvas = canvas;
    this.onViewChange = onViewChange;
    this.onHover = onHover;
    this.onClick = onClick;
    this.image = null;
    this.textures = [];
    this.transfer = null; // the program currently applied (Pipeline.program), or null for linear
    this.dither = true;
    this.view = { cx: 0, cy: 0, scale: 1 }; // image point at the viewport centre, and zoom
    this.fitted = true;
    this.frame = 0;
    this.initGL();
    this.bindEvents();
    this.observeSize();
  }

  // --- Public API ---------------------------------------------------------

  /** Display a new image: { width, height, channels, data } with planar Float32 data. */
  setImage(image) {
    this.image = image;
    try {
      this.uploadTextures();
    } catch (error) {
      this.image = null;
      this.requestRender();
      throw error;
    }
    this.fit();
  }

  /**
   * Set the stretch as a program of stages with their tables, as built by
   * Pipeline.program(), or null to show the linear data. Only the tables from the
   * program's `dirtyFrom` onward are sent to the GPU.
   */
  setTransfer(program) {
    this.transfer = program;
    if (program) this.uploadTransfer(program.dirtyFrom);
    this.requestRender();
  }

  /** Dithering only affects how the float result is rounded to the 8-bit canvas. */
  setDither(enabled) {
    this.dither = enabled;
    this.requestRender();
  }

  fit() {
    if (!this.image) return;
    const { width, height } = this.image;
    this.view = { cx: width / 2, cy: height / 2, scale: this.fitScale() };
    this.fitted = true;
    this.viewChanged();
  }

  actualSize() {
    this.zoomTo(1);
  }

  zoomIn() {
    const { scale } = this.view;
    this.zoomTo(ZOOM_STEPS.find((step) => step > scale * 1.001) ?? MAX_SCALE);
  }

  zoomOut() {
    const { scale } = this.view;
    this.zoomTo(ZOOM_STEPS.findLast((step) => step < scale * 0.999) ?? ZOOM_STEPS[0]);
  }

  /** Zoom to `scale` (device pixels per image pixel), keeping the given canvas point fixed. */
  zoomTo(scale, px = this.canvas.width / 2, py = this.canvas.height / 2) {
    if (!this.image) return;
    const view = this.view;
    const next = Math.min(MAX_SCALE, Math.max(this.minScale(), scale));
    const dx = px - this.canvas.width / 2;
    const dy = py - this.canvas.height / 2;
    view.cx += dx / view.scale - dx / next;
    view.cy += dy / view.scale - dy / next;
    view.scale = next;
    this.fitted = false;
    this.viewChanged();
  }

  requestRender() {
    if (!this.frame) this.frame = requestAnimationFrame(() => this.render());
  }

  // --- View geometry ------------------------------------------------------

  fitScale() {
    const { width, height } = this.image;
    const margin = 2 * FIT_MARGIN * devicePixelRatio;
    const scale = Math.min(
      (this.canvas.width - margin) / width, (this.canvas.height - margin) / height);
    return Math.min(MAX_SCALE, Math.max(scale, 1e-3));
  }

  minScale() {
    return Math.min(this.fitScale(), 1) / 2;
  }

  /** Device pixel position of the image's top-left corner, snapped so pixels stay crisp. */
  origin() {
    const { cx, cy, scale } = this.view;
    return [
      Math.round(this.canvas.width / 2 - cx * scale),
      Math.round(this.canvas.height / 2 - cy * scale),
    ];
  }

  viewChanged() {
    const { width, height } = this.image;
    this.view.cx = Math.min(width, Math.max(0, this.view.cx));
    this.view.cy = Math.min(height, Math.max(0, this.view.cy));
    this.onViewChange(this.view.scale);
    this.requestRender();
  }

  // --- WebGL --------------------------------------------------------------

  initGL() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL 2 is not available in this browser');
    this.gl = gl;
    // Float textures need these extensions to be filtered and mipmapped.
    this.floatLinear = !!gl.getExtension('OES_texture_float_linear');
    this.mipmaps = this.floatLinear && !!gl.getExtension('EXT_color_buffer_float');

    const program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;
    this.uniforms = Object.fromEntries(
      UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)]));
    this.vao = gl.createVertexArray();

    gl.useProgram(program);
    gl.uniform1i(this.uniforms.uChannel0, 0);
    gl.uniform1i(this.uniforms.uChannel1, 1);
    gl.uniform1i(this.uniforms.uChannel2, 2);
    gl.uniform1i(this.uniforms.uTransfer, TRANSFER_UNIT);
    gl.uniform3fv(this.uniforms.uBackground, BACKGROUND);

    /** The most stages the transfer texture can hold on this GPU. */
    this.maxStages = Math.min(
      MAX_STAGES, Math.floor(gl.getParameter(gl.MAX_TEXTURE_SIZE) / TABLE_HEIGHT));
    this.transferTexture = null;
    this.allocateTransfer(1);
    if (this.transfer) this.uploadTransfer(0);
  }

  /** (Re)create the transfer texture with room for `capacity` stages. */
  allocateTransfer(capacity) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + TRANSFER_UNIT);
    gl.deleteTexture(this.transferTexture);
    this.transferCapacity = capacity;
    this.transferTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.transferTexture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, TABLE_WIDTH, TABLE_HEIGHT * capacity);
    // The tables are read with texelFetch and interpolated in the shader: no filtering.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  /** Send the program's tables from stage `from` onward to the GPU. */
  uploadTransfer(from) {
    const gl = this.gl;
    const count = Math.min(this.transfer.stages.length, this.maxStages);
    if (count > this.transferCapacity) {
      // Textures cannot grow: make a larger one and fill it from the start.
      this.allocateTransfer(Math.min(this.maxStages, Math.max(count, 2 * this.transferCapacity)));
      from = 0;
    }
    gl.activeTexture(gl.TEXTURE0 + TRANSFER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.transferTexture);
    for (let stage = from; stage < count; stage++) {
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, stage * TABLE_HEIGHT, TABLE_WIDTH, TABLE_HEIGHT, gl.RGBA, gl.FLOAT,
        this.transfer.tables[stage]);
    }
  }

  deleteTextures() {
    for (const texture of this.textures) this.gl.deleteTexture(texture);
    this.textures = [];
  }

  uploadTextures() {
    const gl = this.gl;
    this.deleteTextures();
    const { width, height, channels, data } = this.image;
    const limit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    if (width > limit || height > limit) {
      throw new Error(`Image is larger than this GPU's maximum texture size (${limit} px)`);
    }
    const levels = this.mipmaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    const minFilter = this.mipmaps
      ? gl.LINEAR_MIPMAP_LINEAR
      : this.floatLinear ? gl.LINEAR : gl.NEAREST;

    while (gl.getError() !== gl.NO_ERROR); // discard stale errors
    gl.activeTexture(gl.TEXTURE0);
    for (let c = 0; c < channels; c++) {
      const texture = gl.createTexture();
      this.textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.R32F, width, height);
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RED, gl.FLOAT, data, c * width * height);
      if (levels > 1) gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
    const error = gl.getError();
    if (error !== gl.NO_ERROR) {
      this.deleteTextures();
      throw new Error(error === gl.OUT_OF_MEMORY
        ? 'Not enough GPU memory to display this image'
        : `WebGL error 0x${error.toString(16)} while uploading the image`);
    }
  }

  render() {
    this.frame = 0;
    const gl = this.gl;
    if (gl.isContextLost()) return;
    const { canvas, image } = this;
    gl.viewport(0, 0, canvas.width, canvas.height);
    if (!image || this.textures.length === 0) {
      gl.clearColor(...BACKGROUND, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    const u = this.uniforms;
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    for (let unit = 0; unit < 3; unit++) {
      // A mono image feeds its single channel to all three samplers.
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[Math.min(unit, this.textures.length - 1)]);
    }
    gl.uniform1f(u.uViewportHeight, canvas.height);
    gl.uniform2f(u.uImageSize, image.width, image.height);
    gl.uniform2f(u.uOrigin, ...this.origin());
    gl.uniform1f(u.uScale, this.view.scale);
    const stages = this.transfer ? this.transfer.stages.slice(0, this.maxStages) : [];
    gl.activeTexture(gl.TEXTURE0 + TRANSFER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.transferTexture);
    gl.uniform1i(u.uStageCount, stages.length);
    if (stages.length) {
      const mixes = stages.filter((stage) => stage.kind === STAGE_MIX).map((stage) => stage.mix);
      let mixIndex = 0;
      gl.uniform1iv(u.uStageKind, stages.map((stage) => stage.kind));
      gl.uniform3fv(u.uStageWeights, stages.flatMap(
        (stage) => (stage.kind === STAGE_MIX ? [mixIndex++, 0, 0] : stage.weights)));
      if (mixes.length) {
        gl.uniformMatrix3fv(u.uMixIn, false, mixes.flatMap((mix) => columns(mix.matrixIn)));
        gl.uniform3fv(u.uMixInOffset, mixes.flatMap((mix) => mix.offsetIn));
        gl.uniformMatrix3fv(u.uMixOut, false, mixes.flatMap((mix) => columns(mix.matrixOut)));
        gl.uniform3fv(u.uMixOutOffset, mixes.flatMap((mix) => mix.offsetOut));
      }
    }
    gl.uniform1f(u.uDither, this.dither ? 1 / 255 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // --- Interaction --------------------------------------------------------

  /** The image point, in pixels from its top-left corner, under a point of the page. */
  clientToImage(clientX, clientY) {
    const [px, py] = this.pointerPosition({ clientX, clientY });
    const [ox, oy] = this.origin();
    return { x: (px - ox) / this.view.scale, y: (py - oy) / this.view.scale };
  }

  /** Where an image point is on the page, and how many CSS pixels an image pixel spans. */
  imageToClient(x, y) {
    const rect = this.canvas.getBoundingClientRect();
    const ratio = rect.width / this.canvas.width;
    const [ox, oy] = this.origin();
    return {
      x: rect.left + (ox + x * this.view.scale) * ratio,
      y: rect.top + (oy + y * this.view.scale) * ratio,
      scale: this.view.scale * ratio,
    };
  }

  /** Pointer position in device pixels relative to the canvas. */
  pointerPosition(event) {
    const rect = this.canvas.getBoundingClientRect();
    return [
      (event.clientX - rect.left) * (this.canvas.width / rect.width),
      (event.clientY - rect.top) * (this.canvas.height / rect.height),
    ];
  }

  reportHover(event) {
    if (!this.image) return;
    const [px, py] = this.pointerPosition(event);
    const [ox, oy] = this.origin();
    const x = Math.floor((px - ox) / this.view.scale);
    const y = Math.floor((py - oy) / this.view.scale);
    const inside = x >= 0 && y >= 0 && x < this.image.width && y < this.image.height;
    this.onHover(inside ? { x, y } : null);
  }

  bindEvents() {
    const canvas = this.canvas;
    let drag = null;
    let pressed = null; // where the pointer went down, until it strays too far to be a click
    let usedClick = -Infinity; // when a click was last put to use

    canvas.addEventListener('pointerdown', (event) => {
      if (!this.image || event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      drag = this.pointerPosition(event);
      pressed = [event.clientX, event.clientY];
      canvas.classList.add('panning');
    });
    canvas.addEventListener('pointermove', (event) => {
      if (pressed && Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) > CLICK_SLOP) {
        pressed = null;
      }
      if (drag) {
        const [px, py] = this.pointerPosition(event);
        this.view.cx -= (px - drag[0]) / this.view.scale;
        this.view.cy -= (py - drag[1]) / this.view.scale;
        drag = [px, py];
        this.fitted = false;
        this.viewChanged();
      }
      this.reportHover(event);
    });
    const endDrag = () => {
      drag = null;
      pressed = null;
      canvas.classList.remove('panning');
    };
    canvas.addEventListener('pointerup', (event) => {
      const clicked = pressed && this.image;
      endDrag();
      if (clicked && this.onClick(this.clientToImage(event.clientX, event.clientY))) {
        usedClick = event.timeStamp;
      }
    });
    canvas.addEventListener('pointercancel', endDrag);
    canvas.addEventListener('pointerleave', () => this.onHover(null));

    canvas.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (!this.image) return;
      const lines = event.deltaMode === WheelEvent.DOM_DELTA_LINE;
      const delta = event.deltaY * (lines ? 16 : 1);
      // Pinch gestures arrive as ctrl+wheel with small deltas.
      const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015));
      this.zoomTo(this.view.scale * factor, ...this.pointerPosition(event));
      this.reportHover(event);
    }, { passive: false });

    canvas.addEventListener('dblclick', (event) => {
      // Two clicks that each did something are not a request to zoom.
      if (!this.image || event.timeStamp - usedClick < 600) return;
      if (Math.abs(this.view.scale - 1) < 1e-6) this.fit();
      else this.zoomTo(1, ...this.pointerPosition(event));
    });

    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      cancelAnimationFrame(this.frame);
      this.frame = 0;
      this.textures = [];
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.initGL();
      if (this.image) this.uploadTextures();
      this.render();
    });
  }

  observeSize() {
    const canvas = this.canvas;
    const observer = new ResizeObserver(([entry]) => {
      let width;
      let height;
      if (entry.devicePixelContentBoxSize) {
        width = entry.devicePixelContentBoxSize[0].inlineSize;
        height = entry.devicePixelContentBoxSize[0].blockSize;
      } else {
        width = Math.round(entry.contentRect.width * devicePixelRatio);
        height = Math.round(entry.contentRect.height * devicePixelRatio);
      }
      if (width === 0 || height === 0) return;
      if (canvas.width === width && canvas.height === height) return;
      canvas.width = width;
      canvas.height = height;
      if (this.image) {
        if (this.fitted) this.fit();
        else this.viewChanged();
      }
      // Resizing clears the drawing buffer, so redraw before the browser paints.
      cancelAnimationFrame(this.frame);
      this.render();
    });
    try {
      observer.observe(canvas, { box: 'device-pixel-content-box' });
    } catch {
      observer.observe(canvas);
    }
  }
}
