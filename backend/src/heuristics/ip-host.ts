import type { Reason } from "../types";
import { isIpHost, isLocalHost } from "./domain";
import type { NormalizedUrl } from "./normalize";

export interface IpHostHit {
  reason: Reason;
  confidence: number;
}

// A public numeric address instead of a domain name. Consumer-facing
// services don't do this, so it is a real signal — but people also open
// their own servers and devices by IP, so on a page the user navigated to
// it is a hint for the model, not a verdict. (Inside an email it is
// treated as conclusive; see email-heuristics/link-analysis.ts.)
//
// Private and loopback addresses never fire: a router or printer admin
// page on 192.168.x.x is not a phishing page.
export function detectIpHost(n: NormalizedUrl): IpHostHit | null {
  if (!isIpHost(n.host)) return null;
  if (isLocalHost(n.host)) return null;
  const host = n.host;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return {
    reason: { code: "ip-as-host", detail: bare },
    confidence: 0.6,
  };
}
