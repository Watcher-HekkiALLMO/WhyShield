import { BRAND_DOMAINS } from "../brands";
import { isKnownDomain } from "../known-domains";
import type { Reason } from "../types";
import { registrableDomain, splitRegistrable } from "./domain";
import type { NormalizedUrl } from "./normalize";
import { foldHomoglyphs } from "./normalize";
import { hostToUnicode } from "./punycode-decode";

export interface TyposquatHit {
  reason: Reason;
  confidence: number;
  // true → strong enough to warn on its own. false → a near miss that is
  // only worth mentioning to the model (many real sites sit one letter
  // away from a famous name: finance.com / binance.com).
  conclusive: boolean;
}

// Damerau-Levenshtein: like Levenshtein, but counts a swap of two adjacent
// characters as one edit instead of two. That's why "paypla" reads as
// 1 edit from "paypal" — pure Levenshtein would call it 2 and miss it.
export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const d: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i]![0] = i;
  for (let j = 0; j <= n; j++) d[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1, // deletion
        d[i]![j - 1]! + 1, // insertion
        d[i - 1]![j - 1]! + cost, // substitution
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + cost);
      }
    }
  }
  return d[m]![n]!;
}

function stripWww(host: string): string {
  return host.startsWith("www.") ? host.slice(4) : host;
}

const BRAND_SET: ReadonlySet<string> = new Set(BRAND_DOMAINS);
const BRANDS = BRAND_DOMAINS.map((domain) => {
  const [name, suffix] = splitRegistrable(domain);
  return { domain, name, suffix };
});

// Short brand names are too easy to land next to by accident: ubs.com is
// not a fake ups.com, usa.gov is not a fake ssa.gov, xe.com is not a fake
// x.com, and "dh1" is a Durham postcode, not a fake DHL. So:
//   - plain one-typo matching needs a name of at least 5 letters;
//   - a visually deceptive swap of a name under 5 letters is only a hint.
const MIN_NAME_FOR_NEAR_MISS = 5;
const MIN_NAME_FOR_CONCLUSIVE_LOOKALIKE = 5;
const MIN_NAME_FOR_LOOKALIKE = 3;

// Digit and letter-pair swaps that read as another letter at a glance.
// "1" is ambiguous (l or i), so every reading is produced.
function lookalikeForms(name: string): string[] {
  const base = name
    .replace(/0/g, "o")
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w");
  let forms = [base];
  // Expand each "1" both ways; capped so a string of 1s can't blow up.
  for (let i = 0; i < base.length && forms.length <= 16; i++) {
    if (base[i] !== "1") continue;
    forms = forms.flatMap((f) => [
      `${f.slice(0, i)}l${f.slice(i + 1)}`,
      `${f.slice(0, i)}i${f.slice(i + 1)}`,
    ]);
  }
  return forms;
}

// Does `name` read as `brandName` without being it? True for "paypa1",
// "g00gle", "arnazon", and for homoglyph spoofs (which arrive here
// already folded to Latin, so `changedByFolding` carries that fact).
function isVisualLookalike(name: string, brandName: string, changedByFolding: boolean): boolean {
  if (brandName.length < MIN_NAME_FOR_LOOKALIKE) return false;
  if (name === brandName) return changedByFolding;
  return lookalikeForms(name).includes(brandName);
}

// Detect a host dressed up as one of our protected brands.
//
// Conclusive — the only finding strong enough to warn by itself:
//   - a visually deceptive spelling of a brand name of 5+ letters, in any
//     label of the host and also as one hyphen-separated part of a label
//     ("paypa1.com", "amaz0n-help.top", "paypa1.evil.com", Cyrillic
//     "pаypal.com").
// Hints for the model, never a warning by themselves:
//   - one typo away from a brand on the brand's own ending
//     ("paypall.com" — but equally papal.com, discard.com, twister.com,
//     finance.com, which is why this is not conclusive);
//   - a deceptive spelling of a short brand name ("3bay.com");
//   - a brand's exact name inside somebody else's host.
// Never fires for the brand's real domain or for a known site.
export function detectTyposquat(n: NormalizedUrl): TyposquatHit | null {
  const rawHost = stripWww(n.host);
  const unicodeHost = hostToUnicode(rawHost);
  const folded = foldHomoglyphs(unicodeHost);
  const changedByFolding = folded !== unicodeHost;

  const rawReg = registrableDomain(rawHost);
  if (BRAND_SET.has(rawReg) || isKnownDomain(rawHost)) return null;

  const reg = registrableDomain(folded);
  const [name, suffix] = splitRegistrable(reg);
  // Every label left of the ending, and every hyphen-separated part of
  // each: "paypa1.evil.com" and "secure-paypa1.com" both expose "paypa1".
  const hostLabels = folded.slice(0, folded.length - suffix.length - 1).split(".");
  const pieces = new Set(hostLabels.flatMap((label) => [label, ...label.split("-")]));

  let shortLookalike: string | null = null;
  for (const brand of BRANDS) {
    for (const piece of pieces) {
      if (!isVisualLookalike(piece, brand.name, changedByFolding)) continue;
      if (brand.name.length >= MIN_NAME_FOR_CONCLUSIVE_LOOKALIKE) {
        return hit("typosquat-of-brand", brand.domain, 0.95, true);
      }
      // Only when it is the site's whole name; "dh1-lettings.co.uk" and
      // "up5.example.com" are nothing.
      if (piece === name) shortLookalike ??= brand.domain;
    }
  }
  if (shortLookalike) return hit("near-brand-name", shortLookalike, 0.5, false);

  for (const brand of BRANDS) {
    if (suffix !== brand.suffix) continue;
    if (brand.name.length < MIN_NAME_FOR_NEAR_MISS) continue;
    if (editDistance(name, brand.name) === 1) {
      return hit("near-brand-name", brand.domain, 0.5, false);
    }
  }

  // A brand's exact name sitting inside somebody else's host
  // ("paypal-secure-login.com", "paypal.com.account-check.xyz",
  // "microsoft-login.web.app"). Common in phishing, but also in fan
  // sites, resellers and plain English ("target-marketing.com"), so it is
  // only ever a hint. Not raised when the brand name IS the site's whole
  // name on another ending ("amazon.nl", "paypal.co.uk"): those are
  // almost always the brand's own country sites.
  for (const brand of BRANDS) {
    if (brand.name.length < MIN_NAME_FOR_NEAR_MISS) continue;
    if (name === brand.name) continue;
    if (pieces.has(brand.name)) return hit("brand-name-in-host", brand.domain, 0.5, false);
  }
  return null;
}

function hit(
  code: "typosquat-of-brand" | "near-brand-name" | "brand-name-in-host",
  brand: string,
  confidence: number,
  conclusive: boolean,
): TyposquatHit {
  return { reason: { code, detail: brand }, confidence, conclusive };
}

// Does free text (a page title) name one of our protected brands, while
// `host` is not that brand's own site? Returns the brand's domain. Whole
// words only, and only names long enough not to be everyday fragments.
export function brandNamedIn(text: string, host: string): string | null {
  const words = new Set(text.toLowerCase().split(/[^a-z0-9]+/));
  const reg = registrableDomain(stripWww(host));
  for (const brand of BRANDS) {
    if (brand.name.length < MIN_NAME_FOR_NEAR_MISS) continue;
    if (!words.has(brand.name)) continue;
    if (reg === brand.domain || splitRegistrable(reg)[0] === brand.name) continue;
    return brand.domain;
  }
  return null;
}
