import { FREE_EMAIL_PROVIDERS, REGULATED_BRANDS, type RegulatedBrand } from "../email-brands";
import { registrableDomain, splitRegistrable } from "../heuristics/domain";
import { editDistance } from "../heuristics/typosquat";
import { isKnownDomain } from "../known-domains";
import type { Reason } from "../types";
import type { ParsedFrom } from "./parse-from";

// Detect a display name that claims a regulated brand while the address
// belongs to someone else.
//
// Fires when:
//   - the display name mentions a regulated brand (word-boundary, case-
//     insensitive match on humanName) AND
//   - the From host is not the brand's domain or a subdomain of it AND
//   - the From host is not a 1-edit typosquat of the brand's domain
//     (that case is the link/typosquat heuristics' job) AND
//   - the From host is not some other well-known company.
//
// The last rule exists because real brand mail very often comes from a
// sister or parent domain: "TurboTax" from intuit.com, "Amazon" from
// amazon.co.uk, "Microsoft OneDrive" from onedrive.com, "Google" from
// youtube.com. Free mail providers are well-known too, but anyone can get
// an address there, so they stay in scope.
//
// On its own this is NOT conclusive. Brand words are also ordinary names
// and words — "Chase Miller <chase@smallfirm.com>" is a person, and
// "Dana via Google Docs" is a share notice. The orchestrator upgrades it
// to conclusive only when a second, independent signal agrees (see
// email-heuristics/index.ts).

export interface DisplayMismatchHit {
  reason: Reason;
  confidence: number;
  brand: RegulatedBrand;
}

export function detectDisplayMismatch(parsed: ParsedFrom): DisplayMismatchHit | null {
  if (!parsed.displayName) return null;
  const fromFreeProvider = FREE_EMAIL_PROVIDERS.has(parsed.host);
  if (!fromFreeProvider && isKnownDomain(parsed.host)) return null;

  for (const brand of REGULATED_BRANDS) {
    if (!mentionsBrand(parsed.displayName, brand.humanName)) continue;
    if (hostBelongsToDomain(parsed.host, brand.domain)) return null; // legit
    if (isSisterDomain(parsed.host, brand)) return null; // legit
    if (isOneEditTyposquat(parsed.host, brand.domain)) return null; // not our case
    return {
      reason: {
        code: "display-name-spoof",
        detail: `claims ${brand.humanName}, sent from ${parsed.host}`,
      },
      confidence: 0.7,
      brand,
    };
  }
  return null;
}

// Other domains a brand really sends mail from. Kept here rather than in
// the known-sites list because some of them host anyone's content on the
// web (amazonaws.com) even though only the brand sends mail as them.
const SISTER_DOMAINS: Readonly<Record<string, readonly string[]>> = {
  Amazon: ["amazonaws.com", "signin.aws", "amazonses.com"],
  Workday: ["myworkday.com"],
  IRS: ["govdelivery.com"],
  UPS: ["theupsstore.com"],
  Zelle: ["zelle.com"],
};

// The brand's country site or a listed sister domain: "PayPal" from
// paypal.co.uk, "Binance" from binance.us, "Workday" from myworkday.com.
function isSisterDomain(host: string, brand: RegulatedBrand): boolean {
  const [name] = splitRegistrable(registrableDomain(host));
  const [brandName] = splitRegistrable(brand.domain);
  if (name === brandName) return true;
  return (SISTER_DOMAINS[brand.humanName] ?? []).some((d) => hostBelongsToDomain(host, d));
}

// Word-boundary case-insensitive match. Avoids matching "Apple" inside
// "PineApple" or "Visa" inside "visualization".
function mentionsBrand(text: string, humanName: string): boolean {
  const pattern = new RegExp(`\\b${escapeRegex(humanName)}\\b`, "i");
  return pattern.test(text);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Is `host` the brand's own domain or a subdomain of it? "paypal.com"
// matches, "service.paypal.com" matches, "evil-paypal.com" does not.
export function hostBelongsToDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

// Compare the registrable-domain-ish form (last two labels) against the
// brand domain. Distance 1 catches the classic typosquat pattern; higher
// distances open too many false positives.
function isOneEditTyposquat(host: string, domain: string): boolean {
  const parts = host.split(".");
  if (parts.length < 2) return false;
  const candidate = parts.slice(-2).join(".");
  if (candidate === domain) return false;
  return editDistance(candidate, domain) === 1;
}
