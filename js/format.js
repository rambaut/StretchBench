// Number formatting shared by the readouts and controls.

/** Sample values are often tiny in linear data, so switch to exponent form below 0.001. */
export function formatSample(value) {
  if (value === 0) return '0';
  return Math.abs(value) >= 1e-3 ? value.toFixed(5) : value.toExponential(3);
}

export function formatZoom(scale) {
  const percent = scale * 100;
  return `${percent >= 100 ? Math.round(percent) : percent.toPrecision(3)}%`;
}

/** Text for an editable parameter: a few significant figures, no trailing zeros. */
export function formatParam(value, digits = 6) {
  return Number.isFinite(value) ? String(Number(value.toPrecision(digits))) : '';
}

export function formatPercent(fraction) {
  if (fraction === 0) return '0%';
  const percent = fraction * 100;
  // Two significant figures, written out in full (toPrecision alone gives "1.0e+2" for 99.6).
  return percent < 0.01 ? '<0.01%' : `${Number(percent.toPrecision(2))}%`;
}
