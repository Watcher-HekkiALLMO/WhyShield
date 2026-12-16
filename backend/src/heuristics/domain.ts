// Pragmatic "registrable domain" without shipping the full public-suffix
// list: last two labels for most TLDs, last three for the multi-part
// suffixes we know about. Brand and known-domain lists use the same shape
// so they match.
const MULTI_PART_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.kr",
  "co.in",
  "co.nz",
  "co.za",
  "co.il",
  "com.au",
  "net.au",
  "org.au",
  "gov.au",
  "edu.au",
  "com.br",
  "com.mx",
  "com.ar",
  "com.co",
  "com.tr",
  "com.sg",
  "com.hk",
  "com.tw",
  "com.cn",
  "com.ph",
  "com.my",
]);

// Second-level labels that countries use the same way everywhere:
// "com.ng", "co.id", "gov.vn", "ac.nz". Recognised generically so a
// look-alike on any of them ("paypa1.com.ng") is still read correctly,
// without listing every country.
const GENERIC_SECOND_LEVELS = new Set(["com", "co", "net", "org", "gov", "edu", "ac"]);

function isMultiPartSuffix(secondLast: string, last: string): boolean {
  if (MULTI_PART_SUFFIXES.has(`${secondLast}.${last}`)) return true;
  return last.length === 2 && GENERIC_SECOND_LEVELS.has(secondLast);
}

export function registrableDomain(host: string): string {
  const parts = host.split(".");
  if (parts.length < 2) return host;
  if (parts.length >= 3 && isMultiPartSuffix(parts[parts.length - 2]!, parts[parts.length - 1]!)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

// Split a registrable domain into its name and its suffix:
// "paypal.com" → ["paypal", "com"], "amazon.co.uk" → ["amazon", "co.uk"].
export function splitRegistrable(reg: string): [name: string, suffix: string] {
  const dot = reg.indexOf(".");
  if (dot < 0) return [reg, ""];
  return [reg.slice(0, dot), reg.slice(dot + 1)];
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isIpHost(host: string): boolean {
  const bare = stripBrackets(host);
  // Cheap IPv6 sniff: a colon and no dots. We only need "this is an IP".
  return IPV4_RE.test(bare) || (bare.includes(":") && !bare.includes("."));
}

// Addresses that only exist on the user's own machine or network: home
// routers, printers, NAS boxes, local dev servers, intranet names. A
// phishing page can't be served to the public from one of these, and
// warning on someone's router login page is pure noise.
export function isLocalHost(host: string): boolean {
  // A fully-qualified "localhost." or "printer.local." is the same host.
  const bare = stripBrackets(host).replace(/\.$/, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (bare.endsWith(".local") || bare.endsWith(".internal") || bare.endsWith(".lan")) return true;
  if (bare.endsWith(".home.arpa")) return true;
  // Single-label names ("intranet", "nas") only resolve on a local network.
  if (!bare.includes(".") && !bare.includes(":")) return true;

  const m = IPV4_RE.exec(bare);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT / Tailscale
    return false;
  }
  if (bare === "::1" || bare === "::") return true;
  // fc00::/7 unique-local and fe80::/10 link-local.
  return /^(fc|fd|fe8|fe9|fea|feb)[0-9a-f]*:/.test(bare);
}

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}
