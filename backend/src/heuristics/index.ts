import { isKnownDomain } from "../known-domains";
import type { AnalyzeResponse, Reason } from "../types";
import { isLocalHost } from "./domain";
import { detectIpHost } from "./ip-host";
import type { NormalizedUrl } from "./normalize";
import { detectPunycode } from "./punycode";
import { detectSuspiciousTld } from "./suspicious-tld";
import { detectTyposquat } from "./typosquat";

export interface HeuristicVerdict {
  // true → `response` is the final answer (it can be "safe" as well as
  // "malicious") and nothing else needs to run.
  conclusive: boolean;
  response: AnalyzeResponse | null;
  inconclusiveReasons: Reason[];
}

// Decide what can be decided without the model.
//
// Order matters. Clearing checks run first, so a real, well-known site
// can never be warned about by a later rule or by the model. After that,
// only a deceptive look-alike of a brand is strong enough to warn on its
// own; every other signal is collected as a hint for the model to weigh
// together with what the page itself contains.
export function runHeuristics(n: NormalizedUrl): HeuristicVerdict {
  if (isLocalHost(n.host)) {
    return cleared(
      { code: "local-address", detail: n.host },
      "This address is on your own device or local network, not on the public internet.",
    );
  }
  if (isKnownDomain(n.host)) {
    return cleared(
      { code: "known-domain", detail: n.host },
      "This is a well-known, established site.",
    );
  }

  const inconclusive: Reason[] = [];

  const typo = detectTyposquat(n);
  if (typo?.conclusive) {
    return flagged(typo.reason, typo.confidence, explainTyposquat(typo.reason.detail!, n.host));
  }
  if (typo) inconclusive.push(typo.reason);

  const ip = detectIpHost(n);
  if (ip) inconclusive.push(ip.reason);

  const tld = detectSuspiciousTld(n);
  if (tld) inconclusive.push(tld.reason);

  const puny = detectPunycode(n);
  if (puny) inconclusive.push(puny.reason);

  return { conclusive: false, response: null, inconclusiveReasons: inconclusive };
}

function cleared(reason: Reason, explanation: string): HeuristicVerdict {
  return {
    conclusive: true,
    response: { verdict: "safe", confidence: 0.99, reasons: [reason], explanation },
    inconclusiveReasons: [],
  };
}

function flagged(reason: Reason, confidence: number, explanation: string): HeuristicVerdict {
  return {
    conclusive: true,
    response: { verdict: "malicious", confidence, reasons: [reason], explanation },
    inconclusiveReasons: [],
  };
}

function explainTyposquat(brand: string, host: string): string {
  return `This site (${host}) is spelled almost exactly like ${brand}, which is a common phishing trick. It may not be the real ${brand}.`;
}
