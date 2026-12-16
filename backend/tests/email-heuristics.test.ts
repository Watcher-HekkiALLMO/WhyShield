import { describe, expect, it } from "vitest";
import { runEmailHeuristics } from "../src/email-heuristics";
import type { AnalyzeEmailRequest } from "../src/types";

function email(overrides: Partial<AnalyzeEmailRequest> = {}): AnalyzeEmailRequest {
  return {
    from: "alice@example.com",
    subject: "hello",
    body: "hi there",
    links: [],
    ...overrides,
  };
}

describe("runEmailHeuristics — conclusive paths", () => {
  it("a typosquatted link in body short-circuits to malicious", () => {
    const v = runEmailHeuristics(
      email({
        subject: "Account update",
        body: "Please log in: https://paypa1.com/login",
        links: ["https://paypa1.com/login"],
      }),
    );
    expect(v.conclusive).toBe(true);
    expect(v.response!.verdict).toBe("malicious");
    expect(v.response!.reasons[0]!.code).toBe("link-typosquat-of-brand");
  });

  it("display-name spoof plus pressure language short-circuits to malicious", () => {
    const v = runEmailHeuristics(
      email({
        from: "PayPal Support <noreply@randomshop.xyz>",
        subject: "Account verification",
        body: "Your account will be suspended. Click here to verify.",
      }),
    );
    expect(v.conclusive).toBe(true);
    expect(v.response!.verdict).toBe("malicious");
    expect(v.response!.reasons[0]!.code).toBe("display-name-spoof");
  });

  it("a brand word from a free mail account alone is only a hint", () => {
    for (const from of [
      "Chase Miller <chase.miller@gmail.com>",
      "Apple Valley HOA <applevalleyhoa@yahoo.com>",
    ]) {
      const v = runEmailHeuristics(email({ from, subject: "Hello", body: "See you Thursday." }));
      expect(v.conclusive, from).toBe(false);
      expect(v.inconclusiveReasons.map((r) => r.code)).toContain("display-name-spoof");
    }
  });

  it("a brand's country site or sister domain is not a display-name spoof", () => {
    for (const from of [
      "PayPal <service@paypal.co.uk>",
      "Binance <do-not-reply@binance.us>",
      "Workday <notify@myworkday.com>",
      "Amazon Web Services <no-reply@signin.aws>",
    ]) {
      const v = runEmailHeuristics(
        email({ from, subject: "Action required", body: "Please verify your account now." }),
      );
      expect(v.response?.verdict, from).not.toBe("malicious");
      expect(v.inconclusiveReasons.map((r) => r.code)).not.toContain("display-name-spoof");
    }
  });

  it("a brand word in a display name alone is only a hint (Chase is also a first name)", () => {
    const v = runEmailHeuristics(
      email({
        from: "Chase Miller <chase@millerplumbing.net>",
        subject: "Quote for Thursday",
        body: "Hi, attached is the quote we talked about.",
      }),
    );
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons.map((r) => r.code)).toEqual(["display-name-spoof"]);
  });

  it("link conclusive fires before display-spoof check (link is cheaper)", () => {
    const v = runEmailHeuristics(
      email({
        from: "PayPal Support <noreply@randomshop.xyz>",
        body: "https://paypa1.com/login",
        links: ["https://paypa1.com/login"],
      }),
    );
    expect(v.conclusive).toBe(true);
    expect(v.response!.reasons[0]!.code).toBe("link-typosquat-of-brand");
  });
});

describe("runEmailHeuristics — inconclusive accumulation", () => {
  it("clean email yields no reasons and goes inconclusive", () => {
    const v = runEmailHeuristics(email({ subject: "Hi", body: "Lunch tomorrow?" }));
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons).toEqual([]);
  });

  it("accumulates urgency + credential + free-email-impersonation", () => {
    // Display name has no regulated brand — that would short-circuit
    // through display-mismatch. The PayPal mention is in the subject,
    // which feeds free-email-impersonation but not display-mismatch.
    const v = runEmailHeuristics(
      email({
        from: "Notifications <support@gmail.com>",
        subject: "Your PayPal account is on hold",
        body: "Final notice: please verify your password to restore access.",
      }),
    );
    expect(v.conclusive).toBe(false);
    const codes = v.inconclusiveReasons.map((r) => r.code);
    expect(codes).toContain("urgency-language");
    expect(codes).toContain("credential-request-language");
    expect(codes).toContain("free-email-brand-impersonation");
  });

  it("accumulates reply-to-mismatch", () => {
    const v = runEmailHeuristics(
      email({
        from: "service@example.com",
        replyTo: "attacker@otherdomain.xyz",
      }),
    );
    expect(v.inconclusiveReasons.map((r) => r.code)).toContain("reply-to-mismatch");
  });

  it("accumulates auth-hint failures", () => {
    const v = runEmailHeuristics(email({ headerHints: { spfPass: false, dmarcPass: false } }));
    const codes = v.inconclusiveReasons.map((r) => r.code);
    expect(codes).toContain("auth-spf-fail");
    expect(codes).toContain("auth-dmarc-fail");
  });

  it("flags an unparseable From and stops further From-dependent checks", () => {
    const v = runEmailHeuristics(email({ from: "totally not a header", replyTo: "foo@bar.com" }));
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons.map((r) => r.code)).toContain("unparseable-from");
    expect(v.inconclusiveReasons.map((r) => r.code)).not.toContain("reply-to-mismatch");
  });

  it("collects link inconclusive reasons (e.g. suspicious TLD) without short-circuiting", () => {
    const v = runEmailHeuristics(email({ links: ["https://example.zip/sale"] }));
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons.map((r) => r.code)).toContain("link-suspicious-tld");
  });
});

describe("runEmailHeuristics — tone compliance on conclusive copy", () => {
  it("display-spoof explanation has no banned words", () => {
    const v = runEmailHeuristics(
      email({
        from: "Wells Fargo <support@randomshop.xyz>",
        subject: "Final notice",
      }),
    );
    const explanation = v.response!.explanation;
    expect(explanation).not.toMatch(/\battack\b/i);
    expect(explanation).not.toMatch(/\bdanger\b/i);
    expect(explanation).not.toMatch(/\bthreat\b/i);
    expect(explanation).not.toMatch(/\bfraud\b/i);
    expect(explanation).not.toMatch(/\bcriminal\b/i);
  });

  it("link-conclusive explanation has no banned words", () => {
    const v = runEmailHeuristics(email({ links: ["https://paypa1.com/login"] }));
    const explanation = v.response!.explanation;
    expect(explanation).not.toMatch(/\battack\b/i);
    expect(explanation).not.toMatch(/\bdanger\b/i);
    expect(explanation).not.toMatch(/\bthreat\b/i);
    expect(explanation).not.toMatch(/\bfraud\b/i);
    expect(explanation).not.toMatch(/\bcriminal\b/i);
  });
});

describe("runEmailHeuristics — ordinary mail is cleared without the model", () => {
  it("a receipt from a well-known sender linking to well-known sites is safe", () => {
    const v = runEmailHeuristics(
      email({
        from: "Amazon.com <auto-confirm@amazon.com>",
        subject: "Your Amazon.com order has shipped",
        body: "Track your package.",
        links: [
          "https://www.amazon.com/gp/your-account/order-details?orderID=1",
          "https://www.ups.com/track",
          "mailto:help@amazon.com",
        ],
        headerHints: { dmarcPass: true },
      }),
    );
    expect(v.conclusive).toBe(true);
    expect(v.response!.verdict).toBe("safe");
  });

  it("the same receipt without a DMARC pass goes to the model (a From line proves nothing)", () => {
    const v = runEmailHeuristics(
      email({
        from: "Amazon.com <auto-confirm@amazon.com>",
        subject: "Your Amazon.com order has shipped",
        body: "Track your package.",
        links: ["https://www.amazon.com/gp/your-account/order-details?orderID=1"],
      }),
    );
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons).toEqual([]);
  });

  it("a link to a real site that sits one letter from a brand does not flag the email", () => {
    for (const link of [
      "https://www.usps.com/track",
      "https://www.usa.gov/",
      "https://www.ubs.com/",
    ]) {
      const v = runEmailHeuristics(
        email({
          from: "Newsletter <news@nytimes.com>",
          subject: "Today",
          body: "Read more.",
          links: [link],
          headerHints: { dmarcPass: true },
        }),
      );
      expect(v.response?.verdict, link).toBe("safe");
    }
  });

  it("an unknown sender with no signals goes to the model rather than being cleared", () => {
    const v = runEmailHeuristics(
      email({ from: "Someone <hi@tinyshop.example>", subject: "Hello", body: "Hi there." }),
    );
    expect(v.conclusive).toBe(false);
    expect(v.inconclusiveReasons).toEqual([]);
  });
});
