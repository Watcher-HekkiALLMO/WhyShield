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

// Names shorter than this are too easy to land next to by accident:
// ubs.com is not a fake ups.com, usa.gov is not a fake ssa.gov, and
// xe.com is not a fake x.com. For those we only accept a character
// swap that is visually deceptive (see lookalikeForms).
const MIN_NAME_FOR_EDIT_DISTANCE = 6;
const MIN_NAME_FOR_NEAR_MISS = 5;
const MIN_NAME_FOR_LOOKALIKE = 3;

// Digit and letter-pair swaps that read as another letter at a glance.
// "1" is ambiguous (l or i), so both readings are produced.
function lookalikeForms(name: string): string[] {
  const base = name
    .replace(/0/g, "o")
    .replace(/3/g, "e")
    .replace(/5/g, "s")
    .replace(/rn/g, "m")
    .replace(/vv/g, "w");
  return base.includes("1") ? [base.replace(/1/g, "l"), base.replace(/1/g, "i")] : [base];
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
// Conclusive:
//   - a visually deceptive spelling of a brand name, on any ending and
//     also as one hyphen-separated part ("paypa1.com", "amaz0n-help.top",
//     Cyrillic "pаypal.com");
//   - one typo away from a longer brand name on the brand's own ending,
//     keeping the first letter ("paypall.com", "paypla.com").
// Near miss (a hint for the model, never a warning by itself):
//   - one typo away in any other case where the name is long enough to
//     mean something.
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
  const parts = name.split("-");

  for (const brand of BRANDS) {
    for (const part of parts) {
      if (isVisualLookalike(part, brand.name, changedByFolding)) {
        return hit(brand.domain, 0.95, true);
      }
    }
  }

  for (const brand of BRANDS) {
    if (suffix !== brand.suffix) continue;
    if (brand.name.length < MIN_NAME_FOR_NEAR_MISS) continue;
    if (editDistance(name, brand.name) !== 1) continue;
    const strong = brand.name.length >= MIN_NAME_FOR_EDIT_DISTANCE && name[0] === brand.name[0];
    return strong ? hit(brand.domain, 0.9, true) : hit(brand.domain, 0.5, false);
  }

  // A brand's exact name sitting inside somebody else's domain
  // ("paypal-secure-login.com", "paypal.com.account-check.xyz"). Common
  // in phishing, but also in fan sites, resellers and plain English
  // ("target-marketing.com"), so it is only ever a hint.
  const labels = new Set([...folded.split(".").slice(0, -1), ...parts]);
  for (const brand of BRANDS) {
    if (brand.name.length < MIN_NAME_FOR_NEAR_MISS) continue;
    if (labels.has(brand.name)) {
      return {
        reason: { code: "brand-name-in-host", detail: brand.domain },
        confidence: 0.5,
        conclusive: false,
      };
    }
  }
  return null;
}

function hit(brand: string, confidence: number, conclusive: boolean): TyposquatHit {
  return {
    reason: { code: conclusive ? "typosquat-of-brand" : "near-brand-name", detail: brand },
    confidence,
    conclusive,
  };
}
