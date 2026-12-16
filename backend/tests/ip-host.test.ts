import { describe, expect, it } from "vitest";
import { detectIpHost } from "../src/heuristics/ip-host";
import { normalizeUrl } from "../src/heuristics/normalize";

function n(url: string) {
  const r = normalizeUrl(url);
  if (!r) throw new Error(`bad url in test: ${url}`);
  return r;
}

describe("detectIpHost", () => {
  it("flags a public IPv4 host", () => {
    const hit = detectIpHost(n("http://203.0.113.10/login"));
    expect(hit?.reason.code).toBe("ip-as-host");
    expect(hit?.reason.detail).toBe("203.0.113.10");
  });

  it("ignores private, loopback and link-local addresses (routers, printers, dev servers)", () => {
    for (const url of [
      "http://192.168.1.1/",
      "http://10.0.0.5/admin",
      "http://172.16.4.2/",
      "http://127.0.0.1:3000/",
      "http://169.254.1.1/",
      "http://[::1]/",
      "http://[fd12:3456::1]/",
    ]) {
      expect(detectIpHost(n(url)), url).toBeNull();
    }
  });

  it("flags an IPv6 host", () => {
    const hit = detectIpHost(n("http://[2001:db8::1]/x"));
    expect(hit?.reason.code).toBe("ip-as-host");
  });

  it("ignores normal domain names", () => {
    expect(detectIpHost(n("https://example.com/"))).toBeNull();
  });
});
