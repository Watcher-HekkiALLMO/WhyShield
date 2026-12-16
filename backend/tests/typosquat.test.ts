import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../src/heuristics/normalize";
import { detectTyposquat, editDistance } from "../src/heuristics/typosquat";

function n(url: string) {
  const r = normalizeUrl(url);
  if (!r) throw new Error(`bad url in test: ${url}`);
  return r;
}

describe("editDistance (Damerau-Levenshtein)", () => {
  it("is 0 for identical strings", () => {
    expect(editDistance("paypal", "paypal")).toBe(0);
  });
  it("is 1 for a single substitution", () => {
    expect(editDistance("paypal", "paypa1")).toBe(1);
  });
  it("is 1 for a single insertion", () => {
    expect(editDistance("paypal", "paypall")).toBe(1);
  });
  it("is 1 for a single deletion", () => {
    expect(editDistance("paypal", "paypa")).toBe(1);
  });
  it("is 1 for a transposition of adjacent characters", () => {
    expect(editDistance("paypal", "paypla")).toBe(1);
  });
  it("is greater than 1 for longer differences", () => {
    expect(editDistance("paypal", "applepay")).toBeGreaterThan(1);
  });
});

describe("detectTyposquat", () => {
  it("flags a one-character substitution of a brand", () => {
    const hit = detectTyposquat(n("https://paypa1.com/login"));
    expect(hit?.reason.code).toBe("typosquat-of-brand");
    expect(hit?.reason.detail).toBe("paypal.com");
  });

  it("treats a one-typo neighbour as a hint, never a verdict", () => {
    // paypla.com is one slip from paypal.com, but so are papal.com,
    // discard.com and twister.com from other brands. Only the model,
    // with the page in front of it, can tell them apart.
    for (const url of ["https://paypla.com/", "https://paypall.com/"]) {
      const hit = detectTyposquat(n(url));
      expect(hit?.reason.code, url).toBe("near-brand-name");
      expect(hit?.conclusive, url).toBe(false);
    }
  });

  it("flags a deceptive spelling in any label or hyphen part", () => {
    for (const url of [
      "https://paypa1.com/",
      "https://app1e.com/",
      "https://paypa1.evil-host.com/",
      "https://secure-paypa1.com/",
      "https://paypa1.com.ng/",
      "https://arnazon.com/",
    ]) {
      const hit = detectTyposquat(n(url));
      expect(hit?.reason.code, url).toBe("typosquat-of-brand");
      expect(hit?.conclusive, url).toBe(true);
    }
  });

  it("does not flag short look-alikes that are ordinary names", () => {
    // "dh1" is a Durham postcode; three letters prove nothing.
    expect(detectTyposquat(n("https://dh1-lettings.co.uk/"))).toBeNull();
    expect(detectTyposquat(n("https://dh1.co.uk/"))?.conclusive ?? false).toBe(false);
  });

  it("does not raise a hint for a brand's own name on a country ending", () => {
    expect(detectTyposquat(n("https://www.amazon.nl/"))).toBeNull();
  });

  it("ignores legitimate paypal.com", () => {
    expect(detectTyposquat(n("https://www.paypal.com/login"))).toBeNull();
  });

  it("ignores domains far from any brand", () => {
    expect(detectTyposquat(n("https://example.com"))).toBeNull();
  });

  it("strips www. before comparing", () => {
    expect(detectTyposquat(n("https://www.paypa1.com/"))).not.toBeNull();
  });

  it("never flags a brand's own domain because it sits one letter from another brand", () => {
    // usps.com is one deletion from ups.com; both are on the brand list.
    expect(detectTyposquat(n("https://www.usps.com/"))).toBeNull();
    expect(detectTyposquat(n("https://tools.usps.com/go/TrackConfirmAction"))).toBeNull();
  });

  it("does not flag real sites that happen to sit one letter from a short brand name", () => {
    for (const url of [
      "https://www.usa.gov/", // ssa.gov
      "https://www.tsa.gov/", // ssa.gov
      "https://www.gsa.gov/", // ssa.gov
      "https://www.sba.gov/", // ssa.gov
      "https://www.ubs.com/", // ups.com
      "https://www.up.com/", // ups.com
      "https://www.xe.com/", // x.com
      "https://www.cit.com/", // citi.com
      "https://www.mail.com/", // gmail.com
      "https://metra.com/", // meta.com
      "https://hl.com/", // dhl.com
    ]) {
      const hit = detectTyposquat(n(url));
      expect(hit?.conclusive ?? false, url).toBe(false);
    }
  });

  it("treats a first-letter change of a longer brand as a near miss, not a warning", () => {
    const hit = detectTyposquat(n("https://finance.com/")); // binance.com
    expect(hit?.conclusive).toBe(false);
    expect(hit?.reason.code).toBe("near-brand-name");
  });

  it("flags digit look-alikes of short brands, on any ending", () => {
    expect(detectTyposquat(n("https://app1e.com/"))?.conclusive).toBe(true);
    expect(detectTyposquat(n("https://g00gle.net/"))?.reason.detail).toBe("google.com");
    expect(detectTyposquat(n("https://arnazon.com/"))?.reason.detail).toBe("amazon.com");
  });

  it("flags a look-alike used as one hyphenated part of the name", () => {
    const hit = detectTyposquat(n("https://amaz0n-shipping.tk/track"));
    expect(hit?.conclusive).toBe(true);
    expect(hit?.reason.detail).toBe("amazon.com");
  });

  it("decodes punycode so a Cyrillic look-alike is caught", () => {
    // "pаypal.com" with a Cyrillic а (U+0430).
    const hit = detectTyposquat(n("https://xn--pypal-4ve.com/"));
    expect(hit?.conclusive).toBe(true);
    expect(hit?.reason.detail).toBe("paypal.com");
  });

  it("reports a brand's exact name inside another domain as a hint only", () => {
    const hit = detectTyposquat(n("https://paypal-secure-login.com/"));
    expect(hit?.conclusive).toBe(false);
    expect(hit?.reason.code).toBe("brand-name-in-host");
    expect(detectTyposquat(n("https://paypal.com.account-check.xyz/"))?.reason.code).toBe(
      "brand-name-in-host",
    );
  });
});
