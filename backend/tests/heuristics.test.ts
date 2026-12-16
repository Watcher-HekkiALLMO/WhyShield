import { describe, expect, it } from "vitest";
import { runHeuristics } from "../src/heuristics";
import { normalizeUrl } from "../src/heuristics/normalize";
import { isKnownDomain } from "../src/known-domains";

function run(url: string) {
  const n = normalizeUrl(url);
  if (!n) throw new Error(`bad url in test: ${url}`);
  return runHeuristics(n);
}

describe("runHeuristics — legitimate sites are cleared without the model", () => {
  it("answers safe for well-known sites, including deep links and subdomains", () => {
    for (const url of [
      "https://www.google.com/search?q=weather",
      "https://accounts.google.com/signin/v2/identifier",
      "https://www.paypal.com/signin",
      "https://secure.chase.com/web/auth/dashboard",
      "https://www.amazon.co.uk/gp/css/order-history",
      "https://tools.usps.com/go/TrackConfirmAction?tLabels=9400",
      "https://www.irs.gov/refunds",
      "https://www.usa.gov/",
      "https://github.com/Watcher-HekkiALLMO/WhyShield",
    ]) {
      const v = run(url);
      expect(v.conclusive, url).toBe(true);
      expect(v.response?.verdict, url).toBe("safe");
      expect(v.response?.reasons[0]?.code, url).toBe("known-domain");
    }
  });

  it("answers safe for addresses on the user's own machine or network", () => {
    for (const url of [
      "http://192.168.1.1/",
      "http://localhost:5173/",
      "http://nas.local/",
      "http://intranet/",
    ]) {
      const v = run(url);
      expect(v.response?.verdict, url).toBe("safe");
      expect(v.response?.reasons[0]?.code, url).toBe("local-address");
    }
  });

  it("does not clear a look-alike that merely contains a known name", () => {
    expect(run("https://paypal.com.account-check.xyz/login").response?.verdict).not.toBe("safe");
    expect(run("https://www.paypa1.com/").response?.verdict).toBe("malicious");
  });

  it("does not clear hosts where anyone can publish a page", () => {
    expect(isKnownDomain("sites.google.com")).toBe(false);
    expect(isKnownDomain("someone.github.io")).toBe(false);
    expect(isKnownDomain("evil.blogspot.com")).toBe(false);
  });

  it("does not clear link shorteners or hosted-content hosts", () => {
    for (const url of [
      "https://bit.ly/3xYz",
      "https://t.co/abc",
      "https://storage.googleapis.com/bucket/login.html",
      "https://forms.office.com/r/abc",
    ]) {
      expect(run(url).conclusive, url).toBe(false);
    }
  });

  it("clears official government endings", () => {
    for (const url of ["https://www2.ed.gov/", "https://www.tax.service.gov.uk/"]) {
      expect(run(url).response?.verdict, url).toBe("safe");
    }
  });

  it("leaves an unknown site for the model with no hints (the model defaults to safe)", () => {
    const v = run("https://www.millerplumbing.net/contact");
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons).toEqual([]);
  });

  it("passes a public IP and a risky ending to the model as hints, not verdicts", () => {
    expect(run("http://203.0.113.10/").inconclusiveReasons.map((r) => r.code)).toEqual([
      "ip-as-host",
    ]);
    const v = run("https://cool-startup.xyz/");
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons.map((r) => r.code)).toEqual(["suspicious-tld"]);
  });
});
