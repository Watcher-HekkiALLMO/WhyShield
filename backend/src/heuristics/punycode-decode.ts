// Minimal punycode decoder (RFC 3492) for "xn--" host labels. Workers
// have no built-in for this, and the typosquat check needs the Unicode
// form: "xn--pypal-4ve.com" only reveals itself as a PayPal look-alike
// once it is decoded to "pаypal.com" (Cyrillic а) and folded.
const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;

function adapt(delta: number, numPoints: number, first: boolean): number {
  let d = first ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
    d = Math.floor(d / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
}

function digitOf(code: number): number {
  if (code >= 48 && code <= 57) return code - 22; // 0-9 → 26..35
  if (code >= 97 && code <= 122) return code - 97; // a-z → 0..25
  return -1;
}

// Returns null when the input isn't valid punycode.
function decodeLabel(input: string): string | null {
  const output: number[] = [];
  const lastDash = input.lastIndexOf("-");
  for (let j = 0; j < Math.max(lastDash, 0); j++) output.push(input.charCodeAt(j));

  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;
  let pos = lastDash >= 0 ? lastDash + 1 : 0;

  while (pos < input.length) {
    const oldI = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (pos >= input.length) return null;
      const digit = digitOf(input.charCodeAt(pos++));
      if (digit < 0) return null;
      i += digit * w;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (digit < t) break;
      w *= BASE - t;
    }
    const len = output.length + 1;
    bias = adapt(i - oldI, len, oldI === 0);
    n += Math.floor(i / len);
    i %= len;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

// Decode every "xn--" label of a host; other labels pass through.
export function hostToUnicode(host: string): string {
  return host
    .split(".")
    .map((label) => (label.startsWith("xn--") ? (decodeLabel(label.slice(4)) ?? label) : label))
    .join(".");
}
