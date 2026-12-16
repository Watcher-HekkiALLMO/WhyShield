import { FREE_EMAIL_PROVIDERS } from "../email-brands";
import { CREDENTIAL_REQUEST_KEYWORDS, URGENCY_KEYWORDS } from "../email-keywords";
import { normalizeUrl } from "../heuristics/normalize";
import { isKnownDomain } from "../known-domains";
import type { AnalyzeEmailRequest, AnalyzeResponse, Reason } from "../types";
import { detectAuthFailures } from "./auth-hints";
import { detectDisplayMismatch } from "./display-mismatch";
import { detectFreeEmailImpersonation } from "./free-email-impersonation";
import { scanKeywords } from "./keyword-scan";
import { analyzeLinks } from "./link-analysis";
import { parseFromHeader } from "./parse-from";
import { detectReplyToMismatch } from "./reply-to";

// Run every email heuristic. If any conclusive signal fires, return a
// fully-formed malicious response immediately and skip Haiku. If nothing
// fires at all AND the email verifiably comes from a well-known sender
// (DMARC passed) linking only to well-known sites, return a fully-formed
// safe response and skip Haiku too. Otherwise collect the inconclusive
// reasons for Haiku to weigh.
//
// Order matters: link analysis runs first because (a) typosquatted links
// are the cleanest possible phishing signal, and (b) it short-circuits
// cheaply without needing the parsed From header.

export interface EmailHeuristicVerdict {
  conclusive: boolean;
  response: AnalyzeResponse | null;
  inconclusiveReasons: Reason[];
}

export function runEmailHeuristics(input: AnalyzeEmailRequest): EmailHeuristicVerdict {
  const inconclusive: Reason[] = [];

  // Conclusive (a): a link in the body trips a conclusive URL heuristic.
  const linkResult = analyzeLinks(input.links);
  if (linkResult.conclusive && linkResult.conclusiveReason) {
    return {
      conclusive: true,
      response: {
        verdict: "malicious",
        confidence: 0.95,
        reasons: [linkResult.conclusiveReason],
        explanation:
          linkResult.conclusiveExplanation ??
          "This email contains a link that matches a known phishing pattern.",
      },
      inconclusiveReasons: [],
    };
  }
  inconclusive.push(...linkResult.inconclusiveReasons);

  // From-header parsing happens before any From-dependent heuristic.
  // Unparseable From is suspicious but not conclusive — let Haiku see it.
  const fromParsed = parseFromHeader(input.from);
  if (!fromParsed) {
    inconclusive.push({ code: "unparseable-from", detail: input.from.slice(0, 120) });
    return finishInconclusive(input, inconclusive);
  }

  const reply = detectReplyToMismatch(fromParsed, input.replyTo);
  if (reply) inconclusive.push(reply.reason);

  const text = `${input.subject}\n${input.body}`;

  const urgency = scanKeywords(text, URGENCY_KEYWORDS);
  if (urgency) {
    inconclusive.push({
      code: "urgency-language",
      detail: urgency.matched.slice(0, 3).join(", "),
    });
  }

  const cred = scanKeywords(text, CREDENTIAL_REQUEST_KEYWORDS);
  if (cred) {
    inconclusive.push({
      code: "credential-request-language",
      detail: cred.matched.slice(0, 3).join(", "),
    });
  }

  // Conclusive (b): the display name claims a regulated brand from an
  // unrelated address AND the message itself agrees — it pressures the
  // reader or asks for credentials. The name mismatch alone is only a
  // hint, even from a free mail account: "Chase Miller" at gmail.com is a
  // person, "Apple Valley HOA" at yahoo.com is a neighbourhood, and
  // "Dana via Google Docs" is a share notice.
  const displaySpoof = detectDisplayMismatch(fromParsed);
  if (displaySpoof) {
    const corroborated = urgency !== null || cred !== null;
    if (corroborated) {
      return {
        conclusive: true,
        response: {
          verdict: "malicious",
          confidence: 0.95,
          reasons: [displaySpoof.reason, ...inconclusive],
          explanation: explainDisplaySpoof(displaySpoof.brand.humanName, fromParsed.host),
        },
        inconclusiveReasons: [],
      };
    }
    inconclusive.push(displaySpoof.reason);
  }

  const free = detectFreeEmailImpersonation(fromParsed, input.subject);
  if (free) inconclusive.push(free.reason);

  inconclusive.push(...detectAuthFailures(input.headerHints));

  return finishInconclusive(input, inconclusive);
}

function finishInconclusive(input: AnalyzeEmailRequest, reasons: Reason[]): EmailHeuristicVerdict {
  if (reasons.length === 0 && isFromEstablishedSender(input)) {
    return {
      conclusive: true,
      response: {
        verdict: "safe",
        confidence: 0.9,
        reasons: [{ code: "no-signals" }],
        explanation:
          "This email comes from a well-known sender, links only to well-known sites, and matched no phishing pattern.",
      },
      inconclusiveReasons: [],
    };
  }
  return { conclusive: false, response: null, inconclusiveReasons: reasons };
}

// A company's own domain (not a free mailbox anyone can open), proven by
// a DMARC pass, and no web link that leaves the set of well-known sites.
// With no other signal, that is an ordinary receipt, notification or
// newsletter.
//
// The DMARC pass is essential: a From line is just text the sender typed,
// so without it "from paypal.com" proves nothing. When the extension
// can't supply that result, this never clears and the model decides.
function isFromEstablishedSender(input: AnalyzeEmailRequest): boolean {
  if (input.headerHints?.dmarcPass !== true) return false;
  const from = parseFromHeader(input.from);
  if (!from) return false;
  if (FREE_EMAIL_PROVIDERS.has(from.host) || !isKnownDomain(from.host)) return false;
  return input.links.every((link) => {
    // mailto:, tel: and the like go nowhere on the web.
    if (!/^https?:/i.test(link.trim())) return true;
    const n = normalizeUrl(link);
    return n !== null && isKnownDomain(n.host);
  });
}

// Tone-compliant copy for the display-spoof conclusive case. Soft
// framings, second person, no banned words.
function explainDisplaySpoof(brand: string, host: string): string {
  return `The sender name on this email mentions ${brand}, but the address it actually came from (${host}) doesn't belong to ${brand}. Legitimate ${brand} email comes from their own domain, so this looks like a common impersonation pattern.`;
}
