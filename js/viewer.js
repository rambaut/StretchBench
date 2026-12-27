// WebGL2 image viewer. Each channel is held as a 32-bit float texture and the stretch is
// applied per fragment from float transfer tables (see stretch/domain.js), so changing
// the stretch only costs a small texture upload and a redraw.
//
// A blurred mask (see stretch/mask.js) is the exception: it is a picture in its own right,
// built here by drawing every pixel's selection into a texture and blurring that, whenever
// the mask's layer or one above it changes. The stretch then reads the mask's texture.

import { GLSL_DOMAIN, TABLE_HEIGHT, TABLE_ROWS, TABLE_WIDTH, TABLE_WIDTH_BITS } from './stretch/domain.js';
import { GLSL_COMBINE, GLSL_SELECT, GLSL_SPLINE, MAX_RADIUS, blurPlan } from './stretch/mask.js';
import {
  MAX_MASK_STAGES, MAX_MASK_TEXTURES, MAX_MIX_STAGES, MAX_STAGES, STAGE_CHANNELS, STAGE_MASK, STAGE_MIX,
} from './stretch/pipeline.js';

const BACKGROUND = [0.086, 0.086, 0.086]; // matches --canvas in style.css
const MAX_SCALE = 64;
const CLICK_SLOP = 4; // CSS pixels the pointer may travel and still count as a click
// The key that, held down, makes a drag on the image a rectangle to zoom into in place of
// a pan: Command on a Mac, where Control and a click is a right click, and Control elsewhere.
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export const ZOOM_KEY = MAC
  ? { held: 'metaKey', key: 'Meta', label: '⌘' }
  : { held: 'ctrlKey', key: 'Control', label: 'Ctrl+' };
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

const MODE_PICTURE = 0;
const MODE_SELECT = 1;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uChannel0;
uniform sampler2D uChannel1;
uniform sampler2D uChannel2;
uniform sampler2D uTransfer;   // the stretch: one float table per stage
uniform sampler2D uMask0;      // the blurred masks
uniform sampler2D uMask1;
uniform sampler2D uMask2;
uniform sampler2D uMask3;
uniform ivec2 uMaskSize[${MAX_MASK_TEXTURES}];  // of each, in its own pixels
uniform float uMaskCell[${MAX_MASK_TEXTURES}];  // image pixels to each of those
// What is drawn: the picture in the viewport, or, for every pixel of the image, the
// selection of the last stage (a mask that is being built).
uniform int uMode;
uniform int uShowStage;        // a mask stage whose mask is shown in place of the picture, or -1
uniform int uStageCount;
uniform int uStageKind[${MAX_STAGES}];
uniform int uStageSoft[${MAX_STAGES}];     // whether the stage clips softly (see stretch/apply.js)
// Luminance weights; for a mix or a mask, x is its index below. A mask that selects
// everything has no settings to find and no index: x is -1 if there is no mask at all
// from it on, and -2 if the mask above stands as it was.
uniform vec3 uStageWeights[${MAX_STAGES}];
uniform mat3 uMixIn[${MAX_MIX_STAGES}];
uniform vec3 uMixInOffset[${MAX_MIX_STAGES}];
uniform mat3 uMixOut[${MAX_MIX_STAGES}];
uniform vec3 uMixOutOffset[${MAX_MIX_STAGES}];
uniform vec4 uMaskRange[${MAX_MASK_STAGES}];
uniform vec3 uMaskWeights[${MAX_MASK_STAGES}];
uniform vec4 uMaskHue[${MAX_MASK_STAGES}];
// x: limited to hues; y: inverted; z: where the mask is found: the number of its texture,
// or -1 if it is the selection alone, worked out here; w: how it is combined with the
// mask above (see MASK_COMBINE in stretch/mask.js).
uniform ivec4 uMaskOptions[${MAX_MASK_STAGES}];
uniform float uDither;         // dither amplitude in output units, or 0
uniform float uViewportHeight; // device pixels
uniform vec2 uImageSize;       // image pixels
uniform vec2 uOrigin;          // device pixel position of the image's top-left corner
uniform float uScale;          // device pixels per image pixel
uniform vec3 uBackground;

out vec4 fragColor;
${GLSL_DOMAIN}
${GLSL_SELECT}
${GLSL_COMBINE}
float maskFetch(int slot, ivec2 p) {
  if (slot == 0) return texelFetch(uMask0, p, 0).r;
  if (slot == 1) return texelFetch(uMask1, p, 0).r;
  if (slot == 2) return texelFetch(uMask2, p, 0).r;
  return texelFetch(uMask3, p, 0).r;
}

float maskSmooth(int slot, vec2 uv, float lod) {
  if (slot == 0) return textureLod(uMask0, uv, lod).r;
  if (slot == 1) return textureLod(uMask1, uv, lod).r;
  if (slot == 2) return textureLod(uMask2, uv, lod).r;
  return textureLod(uMask3, uv, lod).r;
}
${GLSL_SPLINE}
// The weight that a blurred mask gives the image point \`at\` (in pixels; whole numbers
// are the centres of pixels).
float maskLookup(int slot, vec2 at) {
  float cell = uMaskCell[slot];
  float texels = uScale * cell; // device pixels to each pixel of the mask
  if (uMode == ${MODE_PICTURE} && texels < 1.0) {
    // Zoomed out past the mask's own pixels: average them, as the image's are averaged.
    return maskSmooth(slot, (at + 0.5) / (cell * vec2(uMaskSize[slot])), -log2(texels));
  }
  if (cell == 1.0) return maskFetch(slot, clamp(ivec2(at), ivec2(0), uMaskSize[slot] - 1));
  return maskSpline(slot, (at + 0.5) / cell - 0.5);
}

// What a stage clips its pixel to: [0, 1], or softly, only to the ends of the domain.
vec3 clipStage(vec3 rgb, bool soft) {
  return soft ? clamp(rgb, -DOMAIN_LIMIT, DOMAIN_LIMIT) : clamp(rgb, 0.0, 1.0);
}

// The stages of the stretch in turn; the twin of applyOps in stretch/apply.js. \`at\` is
// where in the image the pixel is, which only masks care about. The pixel comes clamped to
// [0, 1], and is not clamped again on the way out.
vec3 stretch(vec3 rgb, vec2 at) {
  bool masked = false;
  float m = 1.0;
  for (int stage = 0; stage < ${MAX_STAGES}; stage++) {
    if (stage >= uStageCount) break;
    int kind = uStageKind[stage];
    if (kind == ${STAGE_MASK}) {
      // From here on the layers are applied as far as the mask in force says: this one,
      // or what it and the one above come to.
      int index = int(uStageWeights[stage].x);
      if (index == -1) {
        masked = false;
        m = 1.0;
      } else if (index >= 0) {
        ivec4 options = uMaskOptions[index];
        bool building = uMode == ${MODE_SELECT} && stage == uStageCount - 1;
        float w = (options.z < 0 || building) ? maskSelect(rgb, index) : maskLookup(options.z, at);
        // A mask is built, and kept, as it is by itself.
        if (building) return vec3(w);
        m = maskCombine(options.w, masked, m, w);
        masked = true;
      }
      if (stage == uShowStage) return vec3(m);
      continue;
    }
    bool soft = uStageSoft[stage] != 0;
    vec3 before = rgb;
    if (kind == ${STAGE_CHANNELS}) {
      // A curve for each channel.
      rgb = vec3(transfer(rgb.r, stage, 0), transfer(rgb.g, stage, 1), transfer(rgb.b, stage, 2));
    } else if (kind == ${STAGE_MIX}) {
      // Three components of the pixel, a curve for each, and back to a pixel.
      int mixIndex = int(uStageWeights[stage].x);
      vec3 parts = uMixIn[mixIndex] * rgb + uMixInOffset[mixIndex];
      if (!soft) parts = clamp(parts, 0.0, 1.0);
      parts = vec3(transfer(parts.x, stage, 0), transfer(parts.y, stage, 1), transfer(parts.z, stage, 2));
      if (!soft) parts = clamp(parts, 0.0, 1.0);
      rgb = uMixOut[mixIndex] * parts + uMixOutOffset[mixIndex];
    } else {
      // A curve for the luminance, with the channels scaled alike to keep the colour. A
      // hard stage holds the brightest channel at 1; a soft one lets it go past.
      float luminance = dot(rgb, uStageWeights[stage]);
      float target = clipStage(vec3(transfer(luminance, stage, 0)), soft).x;
      if (luminance > 0.0) {
        float scale = target / luminance;
        float peak = max(rgb.r, max(rgb.g, rgb.b));
        rgb = !soft && peak * scale > 1.0 ? rgb / peak : rgb * scale;
      } else {
        rgb = vec3(target);
      }
    }
    rgb = clipStage(rgb, soft);
    if (masked && m < 1.0) rgb = clipStage(m > 0.0 ? before + m * (rgb - before) : before, soft);
  }
  return rgb;
}

void main() {
  if (uMode == ${MODE_SELECT}) {
    ivec2 p = ivec2(gl_FragCoord.xy);
    vec3 rgb = vec3(texelFetch(uChannel0, p, 0).r, texelFetch(uChannel1, p, 0).r, texelFetch(uChannel2, p, 0).r);
    fragColor = vec4(stretch(clamp(rgb, 0.0, 1.0), vec2(p)).r);
    return;
  }
  vec2 pixel = vec2(gl_FragCoord.x, uViewportHeight - gl_FragCoord.y);
  vec2 uv = (pixel - uOrigin) / (uScale * uImageSize);
  vec3 rgb = vec3(texture(uChannel0, uv).r, texture(uChannel1, uv).r, texture(uChannel2, uv).r);
  // At full size and beyond, every device pixel of an image pixel takes that pixel's weight.
  rgb = stretch(clamp(rgb, 0.0, 1.0), uScale >= 1.0 ? floor(uv * uImageSize) : uv * uImageSize - 0.5);
  // The canvas holds 8 bits per channel. Dithering by half a step either way before it
  // rounds keeps smooth gradients from banding without changing their average level.
  float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  rgb = clamp(rgb, 0.0, 1.0) + (noise - 0.5) * uDither;
  bool inside = all(greaterThanEqual(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)));
  fragColor = vec4(inside ? rgb : uBackground, 1.0);
}`;

// The passes that turn a selection into a blurred mask (the twins of halve and gaussian
// in stretch/mask.js), each drawn over the whole of its target.

const HALVE_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uSource;
uniform ivec2 uSourceSize;
out vec4 fragColor;

float across(int x, int y) {
  int last = uSourceSize.x - 1;
  float a = texelFetch(uSource, ivec2(max(x - 1, 0), y), 0).r;
  float b = texelFetch(uSource, ivec2(x, y), 0).r;
  float c = texelFetch(uSource, ivec2(min(x + 1, last), y), 0).r;
  float d = texelFetch(uSource, ivec2(min(x + 2, last), y), 0).r;
  return (a + 3.0 * (b + c) + d) * 0.125;
}

void main() {
  ivec2 p = 2 * ivec2(gl_FragCoord.xy);
  int last = uSourceSize.y - 1;
  float a = across(p.x, max(p.y - 1, 0));
  float b = across(p.x, p.y);
  float c = across(p.x, min(p.y + 1, last));
  float d = across(p.x, min(p.y + 2, last));
  fragColor = vec4((a + 3.0 * (b + c) + d) * 0.125);
}`;

const BLUR_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uSource;
uniform ivec2 uSourceSize;
uniform ivec2 uStep;      // (1, 0) along rows, (0, 1) along columns
uniform int uRadius;
uniform float uWeights[${MAX_RADIUS + 1}];
out vec4 fragColor;

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 last = uSourceSize - 1;
  float sum = uWeights[0] * texelFetch(uSource, p, 0).r;
  for (int i = 1; i <= ${MAX_RADIUS}; i++) {
    if (i > uRadius) break;
    // Beyond an edge the edge pixel stands in.
    float pair = texelFetch(uSource, clamp(p - i * uStep, ivec2(0), last), 0).r
      + texelFetch(uSource, clamp(p + i * uStep, ivec2(0), last), 0).r;
    sum += uWeights[i] * pair;
  }
  fragColor = vec4(sum);
}`;

// Reading a mask at chosen pixels of the image: each is drawn as a point, in the order
// given, along the rows of a small target that is then read back.

const GATHER_VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aPixel; // the image pixel
uniform ivec2 uTargetSize;
flat out vec2 vPixel;

void main() {
  ivec2 cell = ivec2(gl_VertexID % uTargetSize.x, gl_VertexID / uTargetSize.x);
  gl_Position = vec4((vec2(cell) + 0.5) / vec2(uTargetSize) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  vPixel = aPixel;
}`;

const GATHER_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uMask0;
uniform ivec2 uMaskSize[1];
uniform float uMaskCell[1];
flat in vec2 vPixel;
out vec4 fragColor;

float maskFetch(int slot, ivec2 p) {
  return texelFetch(uMask0, p, 0).r;
}
${GLSL_SPLINE}
void main() {
  float m = uMaskCell[0] == 1.0
    ? maskFetch(0, ivec2(vPixel))
    : maskSpline(0, (vPixel + 0.5) / uMaskCell[0] - 0.5);
  fragColor = vec4(m, 0.0, 0.0, 1.0);
}`;

const UNIFORMS = [
  'uChannel0', 'uChannel1', 'uChannel2', 'uTransfer', 'uMask0', 'uMask1', 'uMask2', 'uMask3',
  'uMaskSize', 'uMaskCell', 'uMode', 'uShowStage', 'uStageCount', 'uStageKind', 'uStageSoft',
  'uStageWeights',
  'uMixIn', 'uMixInOffset', 'uMixOut', 'uMixOutOffset', 'uMaskRange', 'uMaskWeights', 'uMaskHue',
  'uMaskOptions', 'uDither', 'uViewportHeight', 'uImageSize', 'uOrigin', 'uScale', 'uBackground',
];

/** A 3 × 3 matrix in row order as the column order that GLSL keeps. */
const columns = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
const TRANSFER_UNIT = 3;
const MASK_UNIT = 4; // the first of the units that the blurred masks are bound to
const SOURCE_UNIT = MASK_UNIT + MAX_MASK_TEXTURES; // what a blurring pass reads
const GATHER_WIDTH = 512; // pixels to a row of the target that masks are read back through

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`Shader compilation failed: ${gl.getShaderInfoLog(shader)}`);
  }
  return shader;
}

/** A linked program and the locations of the uniforms named. */
function link(gl, vertexSource, fragmentSource, uniformNames) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
  }
  const uniforms = Object.fromEntries(
    uniformNames.map((name) => [name, gl.getUniformLocation(program, name)]));
  return { program, uniforms };
}

export class Viewer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ onViewChange?: (scale: number) => void, onHover?: (pixel: {x: number, y: number} | null) => void, onClick?: (point: {x: number, y: number}) => boolean }} callbacks
   *   `onClick` is given the image point that was clicked (the pointer went down and up in
   *   one place) and returns true if it made use of the click. `onRestore` is called when
   *   the GPU has been lost and found again, and with it every mask that was built.
   */
  constructor(canvas, {
    onViewChange = () => {}, onHover = () => {}, onClick = () => false, onRestore = () => {},
  } = {}) {
    this.canvas = canvas;
    this.onViewChange = onViewChange;
    this.onHover = onHover;
    this.onClick = onClick;
    this.onRestore = onRestore;
    this.image = null;
    this.textures = [];
    this.transfer = null; // the program currently applied (Pipeline.program), or null for linear
    this.shownMask = null; // id of a mask layer whose mask is shown in place of the picture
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
    this.discardMasks();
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
   * program's `dirtyFrom` onward are sent to the GPU. The program is that of the whole
   * stack, so masks built for layers that are not in it are let go.
   */
  setTransfer(program) {
    this.transfer = program;
    if (program) this.uploadTransfer(program.dirtyFrom);
    const wanted = new Set((program?.stages ?? [])
      .filter((stage) => stage.kind === STAGE_MASK && stage.mask.sigma > 0)
      .map((stage) => stage.mask.id));
    for (const [id, record] of this.masks) {
      if (wanted.has(id)) continue;
      this.gl.deleteTexture(record.texture);
      this.masks.delete(id);
    }
    this.requestRender();
  }

  /** Show the mask of a mask layer (by its id) in place of the picture, or null for the picture. */
  setShownMask(id) {
    if (this.shownMask === id) return;
    this.shownMask = id;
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

  /** Zoom so that the rectangle between two points of the image, in its pixels, fills the window. */
  zoomToRect(a, b) {
    if (!this.image) return;
    const width = Math.abs(b.x - a.x);
    const height = Math.abs(b.y - a.y);
    if (!(width > 0 && height > 0)) return;
    const scale = Math.min(this.canvas.width / width, this.canvas.height / height);
    this.view = {
      cx: (a.x + b.x) / 2,
      cy: (a.y + b.y) / 2,
      scale: Math.min(MAX_SCALE, Math.max(this.minScale(), scale)),
    };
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
    // Float textures need these extensions to be filtered and mipmapped, and the second
    // to be drawn into, which is how blurred masks are built.
    this.floatLinear = !!gl.getExtension('OES_texture_float_linear');
    this.floatTargets = !!gl.getExtension('EXT_color_buffer_float');
    this.mipmaps = this.floatLinear && this.floatTargets;

    const { program, uniforms } = link(gl, VERTEX_SHADER, FRAGMENT_SHADER, UNIFORMS);
    this.program = program;
    this.uniforms = uniforms;
    this.vao = gl.createVertexArray();

    gl.useProgram(program);
    gl.uniform1i(this.uniforms.uChannel0, 0);
    gl.uniform1i(this.uniforms.uChannel1, 1);
    gl.uniform1i(this.uniforms.uChannel2, 2);
    gl.uniform1i(this.uniforms.uTransfer, TRANSFER_UNIT);
    for (let slot = 0; slot < MAX_MASK_TEXTURES; slot++) {
      gl.uniform1i(this.uniforms[`uMask${slot}`], MASK_UNIT + slot);
    }
    gl.uniform3fv(this.uniforms.uBackground, BACKGROUND);

    // Blurred masks: one texture each, by the id of their layer, and what building them needs.
    this.masks = new Map(); // id → { texture, width, height, cell, ready }
    this.maskTools = null; // made when the first mask is built
    // A sampler must have something to read even when no mask uses it.
    this.blankMask = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.blankMask);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R32F, 1, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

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
    this.transferFilled = 0; // stages from the start whose tables the new texture holds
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
    }
    // A new texture may have been filled only part of the way, by a program that stopped
    // at a mask being built.
    from = Math.min(from, this.transferFilled);
    gl.activeTexture(gl.TEXTURE0 + TRANSFER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.transferTexture);
    for (let stage = from; stage < count; stage++) {
      const { kind, span } = this.transfer.stages[stage];
      if (kind === STAGE_MASK) continue; // a mask has no table
      // Only the rows that the stage's span reaches, and a node beyond, have been filled
      // (see Pipeline.program): the same rows of the node values and of the curvature terms.
      const first = Math.max(0, span[0] - 1) >> TABLE_WIDTH_BITS;
      const rows = Math.min(TABLE_ROWS - 1, (span[1] + 1) >> TABLE_WIDTH_BITS) - first + 1;
      for (let block = 0; block < 2; block++) {
        const row = block * TABLE_ROWS + first;
        gl.texSubImage2D(
          gl.TEXTURE_2D, 0, 0, stage * TABLE_HEIGHT + row, TABLE_WIDTH, rows, gl.RGBA, gl.FLOAT,
          this.transfer.tables[stage], row * TABLE_WIDTH * 4);
      }
    }
    this.transferFilled = Math.max(this.transferFilled, count);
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
    this.applyStages(stages);
    gl.uniform1i(u.uMode, MODE_PICTURE);
    gl.uniform1i(u.uShowStage, this.shownMask === null ? -1 : stages.findIndex(
      (stage) => stage.kind === STAGE_MASK && stage.mask.id === this.shownMask));
    gl.uniform1f(u.uDither, this.dither ? 1 / 255 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Give the stretch program its stages, and bind the tables and the masks they read.
   * While a mask is being built (`building`) it is the last stage, and is not read from
   * its texture but worked out.
   */
  applyStages(stages, building = false) {
    const gl = this.gl;
    const u = this.uniforms;
    gl.activeTexture(gl.TEXTURE0 + TRANSFER_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, this.transferTexture);
    const kinds = [];
    const softs = [];
    const weights = []; // per stage: its luminance weights, or its number among the mixes or masks
    const mixes = [];
    const masks = [];
    const textures = []; // the blurred masks that the stages read, by slot
    stages.forEach((stage, position) => {
      kinds.push(stage.kind);
      softs.push(stage.soft ? 1 : 0);
      if (stage.kind === STAGE_MIX) {
        weights.push(mixes.length, 0, 0);
        mixes.push(stage.mix);
      } else if (stage.kind === STAGE_MASK) {
        const { mask } = stage;
        if (mask.whole) {
          // Its effect is known: it takes none of the places that masks have for their settings.
          weights.push(mask.whole === 'none' ? -1 : -2, 0, 0);
          return;
        }
        let source = -1;
        const record = this.masks.get(mask.id);
        if (mask.sigma > 0 && record?.ready && !(building && position === stages.length - 1)) {
          source = textures.length;
          textures.push(record);
        }
        weights.push(masks.length, 0, 0);
        masks.push({ mask, source });
      } else {
        weights.push(...stage.weights);
      }
    });
    gl.uniform1i(u.uStageCount, stages.length);
    if (stages.length) {
      gl.uniform1iv(u.uStageKind, kinds);
      gl.uniform1iv(u.uStageSoft, softs);
      gl.uniform3fv(u.uStageWeights, weights);
    }
    if (mixes.length) {
      gl.uniformMatrix3fv(u.uMixIn, false, mixes.flatMap((mix) => columns(mix.matrixIn)));
      gl.uniform3fv(u.uMixInOffset, mixes.flatMap((mix) => mix.offsetIn));
      gl.uniformMatrix3fv(u.uMixOut, false, mixes.flatMap((mix) => columns(mix.matrixOut)));
      gl.uniform3fv(u.uMixOutOffset, mixes.flatMap((mix) => mix.offsetOut));
    }
    if (masks.length) {
      gl.uniform4fv(u.uMaskRange, masks.flatMap(({ mask }) => mask.range));
      gl.uniform3fv(u.uMaskWeights, masks.flatMap(({ mask }) => mask.weights));
      gl.uniform4fv(u.uMaskHue, masks.flatMap(({ mask: { hue } }) => (
        hue ? [hue.centre, hue.half, hue.soft, hue.saturation] : [0, 0, 0, 0])));
      gl.uniform4iv(u.uMaskOptions, masks.flatMap(({ mask, source }) => (
        [mask.hue ? 1 : 0, mask.invert ? 1 : 0, source, mask.combine])));
    }
    const sizes = [];
    const cells = [];
    for (let slot = 0; slot < MAX_MASK_TEXTURES; slot++) {
      const record = textures[slot];
      gl.activeTexture(gl.TEXTURE0 + MASK_UNIT + slot);
      gl.bindTexture(gl.TEXTURE_2D, record ? record.texture : this.blankMask);
      sizes.push(record ? record.width : 1, record ? record.height : 1);
      cells.push(record ? record.cell : 1);
    }
    gl.uniform2iv(u.uMaskSize, sizes);
    gl.uniform1fv(u.uMaskCell, cells);
  }

  // --- Blurred masks --------------------------------------------------------

  /** Let go of every mask and of what building them holds on to (a new image is coming). */
  discardMasks() {
    const gl = this.gl;
    for (const record of this.masks.values()) gl.deleteTexture(record.texture);
    this.masks.clear();
    if (!this.maskTools) return;
    for (const scratch of this.maskTools.scratch) if (scratch) gl.deleteTexture(scratch.texture);
    this.maskTools.scratch = [];
  }

  /** The programs and buffers that building and reading masks need, made at first use. */
  tools() {
    if (this.maskTools) return this.maskTools;
    const gl = this.gl;
    const tools = {
      halve: link(gl, VERTEX_SHADER, HALVE_SHADER, ['uSource', 'uSourceSize']),
      blur: link(gl, VERTEX_SHADER, BLUR_SHADER, ['uSource', 'uSourceSize', 'uStep', 'uRadius', 'uWeights']),
      gather: link(gl, GATHER_VERTEX_SHADER, GATHER_SHADER, ['uMask0', 'uMaskSize', 'uMaskCell', 'uTargetSize']),
      framebuffer: gl.createFramebuffer(),
      scratch: [], // by level: { texture, width, height }, the image halved that many times
      points: gl.createBuffer(),
      pointsArray: gl.createVertexArray(),
      target: null, // { texture, rows }: where masks are read back through
    };
    for (const name of ['halve', 'blur']) {
      gl.useProgram(tools[name].program);
      gl.uniform1i(tools[name].uniforms.uSource, SOURCE_UNIT);
    }
    gl.useProgram(tools.gather.program);
    gl.uniform1i(tools.gather.uniforms.uMask0, SOURCE_UNIT);
    gl.bindVertexArray(tools.pointsArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, tools.points);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.maskTools = tools;
    return tools;
  }

  /** A float texture to draw a mask into; `filtered` gives it the levels for zooming out. */
  maskTexture(width, height, filtered) {
    const gl = this.gl;
    const texture = gl.createTexture();
    const levels = filtered && this.mipmaps ? Math.floor(Math.log2(Math.max(width, height))) + 1 : 1;
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, levels, gl.R32F, width, height);
    const smooth = filtered && this.floatLinear;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER,
      levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : smooth ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, smooth ? gl.LINEAR : gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /** The scratch texture holding the image's area halved `level` times. */
  scratch(level) {
    const { scratch } = this.tools();
    if (!scratch[level]) {
      let { width, height } = this.image;
      for (let i = 0; i < level; i++) {
        width = (width + 1) >> 1;
        height = (height + 1) >> 1;
      }
      scratch[level] = { texture: this.maskTexture(width, height, false), width, height };
    }
    return scratch[level];
  }

  /** Draw over the whole of a texture with the program in use. */
  drawInto({ texture, width, height }) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.tools().framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.viewport(0, 0, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** Run one pass of `tool` from `source` into `target`. */
  pass(tool, source, target, setUniforms = () => {}) {
    const gl = this.gl;
    gl.useProgram(tool.program);
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, source.texture);
    gl.uniform2i(tool.uniforms.uSourceSize, source.width, source.height);
    setUniforms(tool.uniforms);
    this.drawInto(target);
  }

  /**
   * Build the blurred mask of a mask layer, for Pipeline (see its `masks`): `program()`
   * gives the stack down to and including the layer. Returns the weights the mask gives
   * the image pixels `indices`, or null if the mask cannot be built here.
   */
  buildMask({ id, program: programFor, indices }) {
    const gl = this.gl;
    if (!this.floatTargets || !this.image || this.textures.length === 0 || gl.isContextLost()) return null;
    // Asking for the program marks its tables as handed over, so they are taken at once.
    const program = programFor();
    this.transfer = program;
    this.uploadTransfer(program.dirtyFrom);
    const stage = program.stages.at(-1);
    if (program.truncated || program.stages.length > this.maxStages
      || stage.kind !== STAGE_MASK || stage.mask.id !== id || !(stage.mask.sigma > 0)) {
      return null;
    }
    const { width, height } = this.image;
    const plan = blurPlan(stage.mask.sigma, width, height);
    const tools = this.tools();
    while (gl.getError() !== gl.NO_ERROR); // discard stale errors

    let record = this.masks.get(id);
    if (!record || record.width !== plan.width || record.height !== plan.height) {
      if (record) gl.deleteTexture(record.texture);
      record = { texture: this.maskTexture(plan.width, plan.height, true), width: plan.width, height: plan.height };
      this.masks.set(id, record);
    }
    record.cell = plan.cell;
    record.ready = false;

    // The selection of every pixel of the image: straight into the mask's texture if the
    // blur is made at full size, else into scratch to be halved.
    gl.bindVertexArray(this.vao);
    gl.useProgram(this.program);
    for (let unit = 0; unit < 3; unit++) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[Math.min(unit, this.textures.length - 1)]);
    }
    this.applyStages(program.stages, true);
    gl.uniform1i(this.uniforms.uMode, MODE_SELECT);
    gl.uniform1i(this.uniforms.uShowStage, -1);
    gl.uniform2f(this.uniforms.uImageSize, width, height);
    let current = plan.levels === 0 ? record : this.scratch(0);
    this.drawInto(current);

    for (let level = 1; level <= plan.levels; level++) {
      const target = level === plan.levels ? record : this.scratch(level);
      this.pass(tools.halve, current, target);
      current = target;
    }
    if (plan.radius > 0) {
      const spare = this.scratch(plan.levels);
      const taps = (step) => (uniforms) => {
        gl.uniform2i(uniforms.uStep, ...step);
        gl.uniform1i(uniforms.uRadius, plan.radius);
        gl.uniform1fv(uniforms.uWeights, plan.weights);
      };
      this.pass(tools.blur, record, spare, taps([1, 0]));
      this.pass(tools.blur, spare, record, taps([0, 1]));
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, record.texture);
    if (this.mipmaps) gl.generateMipmap(gl.TEXTURE_2D);
    gl.bindTexture(gl.TEXTURE_2D, this.blankMask);

    if (gl.getError() !== gl.NO_ERROR) {
      // Most likely there is not the memory for it: do without this mask.
      gl.deleteTexture(record.texture);
      this.masks.delete(id);
      return null;
    }
    record.ready = true;
    this.requestRender();
    return this.readMask(id, indices);
  }

  /**
   * The weights that the blurred mask of layer `id` gives the image pixels `indices`
   * (y × width + x each), or null if there is no such mask.
   */
  readMask(id, indices) {
    const gl = this.gl;
    const record = this.masks.get(id);
    if (!record?.ready || !this.image || gl.isContextLost()) return null;
    const count = indices.length;
    const out = new Float32Array(count);
    if (count === 0) return out;
    const tools = this.tools();
    const { width } = this.image;
    const places = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = indices[i] % width;
      places[2 * i] = x;
      places[2 * i + 1] = (indices[i] - x) / width;
    }
    const rows = Math.ceil(count / GATHER_WIDTH);
    if (!tools.target || tools.target.rows < rows) {
      if (tools.target) gl.deleteTexture(tools.target.texture);
      const texture = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, GATHER_WIDTH, rows);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      tools.target = { texture, rows };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, tools.framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tools.target.texture, 0);
    gl.viewport(0, 0, GATHER_WIDTH, tools.target.rows);
    gl.useProgram(tools.gather.program);
    gl.activeTexture(gl.TEXTURE0 + SOURCE_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, record.texture);
    gl.uniform2i(tools.gather.uniforms.uMaskSize, record.width, record.height);
    gl.uniform1f(tools.gather.uniforms.uMaskCell, record.cell);
    gl.uniform2i(tools.gather.uniforms.uTargetSize, GATHER_WIDTH, tools.target.rows);
    gl.bindVertexArray(tools.pointsArray);
    gl.bindBuffer(gl.ARRAY_BUFFER, tools.points);
    gl.bufferData(gl.ARRAY_BUFFER, places, gl.DYNAMIC_DRAW);
    gl.drawArrays(gl.POINTS, 0, count);
    const read = new Float32Array(GATHER_WIDTH * rows * 4);
    gl.readPixels(0, 0, GATHER_WIDTH, rows, gl.RGBA, gl.FLOAT, read);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, this.blankMask);
    for (let i = 0; i < count; i++) out[i] = read[4 * i];
    return out;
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

  /** Draw the rectangle that is being dragged out to zoom into, over the picture. */
  showZoomBox() {
    // The canvas fills the element that both are placed in.
    const rect = this.canvas.getBoundingClientRect();
    const [[x0, y0], [x1, y1]] = this.zoomBox;
    Object.assign(this.zoomBoxElement.style, {
      left: `${Math.min(x0, x1) - rect.left}px`,
      top: `${Math.min(y0, y1) - rect.top}px`,
      width: `${Math.abs(x1 - x0)}px`,
      height: `${Math.abs(y1 - y0)}px`,
    });
    this.zoomBoxElement.hidden = false;
  }

  /** Put an end to dragging out a rectangle. Returns its corners on the page, or null if there was none. */
  endZoomBox() {
    const box = this.zoomBox;
    this.zoomBox = null;
    this.zoomBoxElement.hidden = true;
    return box;
  }

  /** Give up a rectangle that is being dragged out to zoom into. Returns whether there was one. */
  cancelZoomBox() {
    return this.endZoomBox() !== null;
  }

  bindEvents() {
    const canvas = this.canvas;
    let drag = null;
    let pressed = null; // where the pointer went down, until it strays too far to be a click
    let usedClick = -Infinity; // when a click was last put to use
    // A drag with ZOOM_KEY held draws a rectangle, and the view zooms to it on release.
    this.zoomBox = null; // its two corners on the page, while it is being dragged out
    this.zoomBoxElement = document.createElement('div');
    this.zoomBoxElement.className = 'zoom-box';
    this.zoomBoxElement.hidden = true;
    canvas.after(this.zoomBoxElement);
    /** Where on the page the pointer is, kept to the canvas. */
    const within = (event) => {
      const rect = canvas.getBoundingClientRect();
      return [
        Math.min(rect.right, Math.max(rect.left, event.clientX)),
        Math.min(rect.bottom, Math.max(rect.top, event.clientY)),
      ];
    };

    canvas.addEventListener('pointerdown', (event) => {
      if (!this.image || event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      if (event[ZOOM_KEY.held]) {
        // Neither a pan nor a click.
        this.zoomBox = [within(event), within(event)];
        this.showZoomBox();
        return;
      }
      drag = this.pointerPosition(event);
      pressed = [event.clientX, event.clientY];
      canvas.classList.add('panning');
    });
    canvas.addEventListener('pointermove', (event) => {
      if (this.zoomBox) {
        this.zoomBox[1] = within(event);
        this.showZoomBox();
        this.reportHover(event);
        return;
      }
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
      const box = this.endZoomBox();
      if (box) {
        const [[x0, y0], [x1, y1]] = box;
        // A rectangle too small to see was not meant as one.
        if (this.image && Math.abs(x1 - x0) > CLICK_SLOP && Math.abs(y1 - y0) > CLICK_SLOP) {
          this.zoomToRect(this.clientToImage(x0, y0), this.clientToImage(x1, y1));
        }
        return;
      }
      const clicked = pressed && this.image;
      endDrag();
      if (clicked && this.onClick(this.clientToImage(event.clientX, event.clientY))) {
        usedClick = event.timeStamp;
      }
    });
    canvas.addEventListener('pointercancel', () => {
      endDrag();
      this.endZoomBox();
    });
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
      // The masks went with the old context; whoever had them built will ask again.
      this.onRestore();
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
