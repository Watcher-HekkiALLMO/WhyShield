import { isIpHost, isLocalHost, registrableDomain } from "./heuristics/domain";
import type { NormalizedUrl } from "./heuristics/normalize";

// Server-side look at the page behind a link.
//
// A web address alone says very little: "billing.acme-tools.io" could be
// a real invoice portal or a fake Microsoft sign-in. Asking the model to
// judge from the address alone is what made it answer "suspicious" for
// ordinary sites. So for any link the heuristics can't settle, the Worker
// requests the page itself — from Cloudflare, with no cookies and none of
// the user's identity — and hands the model what is actually there: where
// it redirects, its title, whether it asks for a password, and where its
// forms send data.
//
// Safety rules for the request we make:
//   - Query string and fragment are dropped, and a path that looks like
//     it carries a one-time token, or contains an action word (reset,
//     confirm, unsubscribe, login, ...), is replaced by the site's front
//     page.
//     Password-reset, sign-in, confirm and unsubscribe links must never
//     be "clicked" by us on the user's behalf.
//   - GET only, http/https only, default ports only, no credentials.
//   - Every redirect hop goes through the same rules as the first
//     request: a redirect cannot steer us to a local or private address,
//     nor hand us a query string or one-time path to open.
//   - Bounded: a few hops, a few seconds, a capped number of bytes.
//
// What comes back is untrusted text written by whoever runs the page. It
// is only ever shown to the model as quoted evidence, never as
// instructions (see claude.ts).

const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 4000;
const MAX_BYTES = 150_000;
const MAX_TEXT_CHARS = 600;
const MAX_TITLE_CHARS = 150;
const USER_AGENT =
  "Mozilla/5.0 (compatible; WhyShield-LinkCheck/1.0; +https://github.com/Watcher-HekkiALLMO/WhyShield)";

export interface PageEvidence {
  // What we actually requested (may be the front page; see above).
  requestedUrl: string;
  probedFrontPageOnly: boolean;
  // Host of each hop, starting with the requested one.
  redirectChain: string[];
  finalHost: string;
  status: number;
  isHtml: boolean;
  title: string;
  hasPasswordField: boolean;
  // Hosts that forms on the page submit to, when different from the page.
  externalFormHosts: string[];
  textSnippet: string;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// A path segment that looks machine-generated or personal rather than
// like a page name. "reset/8f3a9c0e1b7d4a6f9c2e", "u/Zx81QpLm42Ab",
// "order/123456789" and "for/dana@example.com" yes;
// "products/blue-running-shoes" no. Errs towards yes: a wrong yes only
// means we look at the front page instead.
function looksLikeToken(segment: string): boolean {
  if (segment.length >= 40) return true;
  if (segment.includes("@") || /%40/i.test(segment)) return true;
  if (/^\d{9,}$/.test(segment)) return true;
  const digits = (segment.match(/\d/g) ?? []).length;
  const letters = (segment.match(/[a-z]/gi) ?? []).length;
  if (segment.length >= 16 && digits >= 4 && letters >= 4) return true;
  // One unbroken run (no word separators) with digits or MiXed case.
  if (segment.length >= 12 && !/[-_.~+]/.test(segment)) {
    const mixedCase = /[a-z]/.test(segment) && /[A-Z]/.test(segment);
    return (digits > 0 && letters > 0) || mixedCase;
  }
  return false;
}

// Path words that mark a link as doing something when opened, whatever
// the token after them looks like ("/confirm/AbC123", "/unsubscribe/42").
const ACTION_PATH_WORD =
  /(^|[^a-z])(reset|verify|verification|confirm|confirmation|unsubscribe|optout|opt-out|activate|activation|invite|invitation|accept|magic|token|auth|oauth|sso|callback|login|signin|sign-in|logout|signout|approve|authorize|redeem|download|delete|cancel|click|track)([^a-z]|$)/i;

// The address we are willing to request for this link, or null if we
// shouldn't request anything at all.
export function probeTarget(url: URL): { href: string; frontPageOnly: boolean } | null {
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  const host = url.hostname.toLowerCase();
  if (isIpHost(host) || isLocalHost(host)) return null;

  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  const frontPageOnly =
    url.pathname.length > 200 ||
    segments.some(looksLikeToken) ||
    ACTION_PATH_WORD.test(url.pathname);
  const path = frontPageOnly ? "/" : url.pathname;
  return { href: `${url.protocol}//${url.host}${path}`, frontPageOnly };
}

// Request the page and summarise it. Returns null whenever we couldn't
// or shouldn't look — the caller then judges on the address alone.
export async function inspectPage(
  n: NormalizedUrl,
  fetchImpl: FetchLike = fetch,
): Promise<PageEvidence | null> {
  const first = probeTarget(n.url);
  if (!first) return null;

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const chain: string[] = [];
  let current = first.href;
  let frontPageOnly = first.frontPageOnly;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const here = new URL(current);
      chain.push(here.hostname.toLowerCase());

      const res = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*;q=0.5" },
      });

      const location = res.headers.get("Location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        // A redirect target gets exactly the treatment the first address
        // got: public http(s) only, no query string, and the front page
        // instead of anything that looks like a one-time link.
        const next = probeTarget(new URL(location, current));
        if (!next) return null;
        frontPageOnly ||= next.frontPageOnly;
        current = next.href;
        continue;
      }

      const isHtml = (res.headers.get("Content-Type") ?? "").toLowerCase().includes("html");
      const html = isHtml ? await readCapped(res) : "";
      if (!isHtml) await res.body?.cancel();

      return {
        requestedUrl: first.href,
        probedFrontPageOnly: frontPageOnly,
        redirectChain: chain,
        finalHost: here.hostname.toLowerCase(),
        status: res.status,
        isHtml,
        ...summariseHtml(html, here),
      };
    }
  } catch {
    // Timeout, DNS failure, TLS error, reset: no evidence, not a signal.
    return null;
  }
  return null; // too many redirects
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  let received = 0;
  while (received < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    out += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return out;
}

// Regex extraction on purpose: this only needs a rough, bounded summary
// of hostile markup, and must run identically in Workers and in tests.
export function summariseHtml(
  html: string,
  pageUrl: URL,
): Pick<PageEvidence, "title" | "hasPasswordField" | "externalFormHosts" | "textSnippet"> {
  const title = clean(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").slice(
    0,
    MAX_TITLE_CHARS,
  );

  const hasPasswordField = /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);

  const pageSite = registrableDomain(pageUrl.hostname.toLowerCase());
  const formHosts = new Set<string>();
  for (const m of html.matchAll(/<form\b[^>]*\baction\s*=\s*["']?([^"'\s>]+)/gi)) {
    try {
      // Another site, not another host of the same one: a form on
      // www.example.com posting to login.example.com is ordinary.
      const host = new URL(m[1]!, pageUrl).hostname.toLowerCase();
      if (registrableDomain(host) !== pageSite) formHosts.add(host);
    } catch {
      // unparseable action: ignore
    }
  }

  const textSnippet = clean(
    html
      .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  ).slice(0, MAX_TEXT_CHARS);

  return {
    title,
    hasPasswordField,
    externalFormHosts: [...formHosts].slice(0, 5),
    textSnippet,
  };
}

function clean(s: string): string {
  return (
    s
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&[a-z#0-9]+;/gi, " ")
      // No angle brackets survive: this text is quoted to the model inside
      // a <page> block and must not be able to close it.
      .replace(/[<>]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}
