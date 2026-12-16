import { beforeEach, describe, expect, it, vi } from "vitest";

// Stand-in for the Anthropic SDK: every test sets what the "model" says.
const reply = { text: "" };
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async () => ({ content: [{ type: "text", text: reply.text }] }),
    };
  },
}));

import { buildUserMessage, classifyWithClaude } from "../src/claude";
import type { PageEvidence } from "../src/page-inspect";

const plainPage: PageEvidence = {
  requestedUrl: "https://millerplumbing.example/",
  probedFrontPageOnly: false,
  redirectChain: ["millerplumbing.example"],
  finalHost: "millerplumbing.example",
  status: 200,
  isHtml: true,
  title: "Miller Plumbing",
  hasPasswordField: false,
  externalFormHosts: [],
  textSnippet: "Call us today.",
};

const base = {
  url: "https://millerplumbing.example/",
  host: "millerplumbing.example",
  heuristicHints: [],
  page: plainPage,
  apiKey: "test",
};

function modelSays(verdict: string, confidence: number) {
  reply.text = JSON.stringify({ verdict, confidence, explanation: "x" });
}

describe("classifyWithClaude — a warning needs something concrete behind it", () => {
  beforeEach(() => {
    reply.text = "";
  });

  it("keeps a safe verdict as is", async () => {
    modelSays("safe", 0.9);
    const v = await classifyWithClaude(base);
    expect(v.verdict).toBe("safe");
    expect(v.reasons.at(-1)?.code).toBe("model-cleared");
  });

  it("holds an unsupported 'malicious' below the warning threshold", async () => {
    // No pre-filter signal, no password prompt, no off-site form: the
    // model is going on the look of the address alone.
    modelSays("malicious", 0.95);
    const v = await classifyWithClaude(base);
    expect(v.verdict).toBe("suspicious");
    expect(v.confidence).toBeLessThan(0.7);
  });

  it("holds a flag below the threshold when the page couldn't be fetched and no signal fired", async () => {
    modelSays("suspicious", 0.9);
    const v = await classifyWithClaude({ ...base, page: null });
    expect(v.confidence).toBeLessThan(0.7);
  });

  it("lets a flag through when the page asks for a password", async () => {
    modelSays("malicious", 0.9);
    const v = await classifyWithClaude({ ...base, page: { ...plainPage, hasPasswordField: true } });
    expect(v.verdict).toBe("malicious");
    expect(v.confidence).toBe(0.9);
  });

  it("lets a flag through when the page title names a brand it isn't hosted by", async () => {
    modelSays("malicious", 0.9);
    const page = { ...plainPage, title: "PayPal - confirm your card" };
    const v = await classifyWithClaude({ ...base, page });
    expect(v.verdict).toBe("malicious");
    expect(v.confidence).toBe(0.9);
  });

  it("reads a verdict the model wrapped in prose", async () => {
    reply.text = 'Here you go: {"verdict":"safe","confidence":0.9,"explanation":"Fine."} Thanks!';
    const v = await classifyWithClaude(base);
    expect(v.reasons.at(-1)?.code).toBe("model-cleared");
  });

  it("lets a flag through when the pre-filter raised a signal", async () => {
    modelSays("suspicious", 0.8);
    const v = await classifyWithClaude({
      ...base,
      heuristicHints: [{ code: "brand-name-in-host", detail: "paypal.com" }],
    });
    expect(v.verdict).toBe("suspicious");
    expect(v.confidence).toBe(0.8);
  });

  it("answers safe, not suspicious, when the model's reply can't be read", async () => {
    for (const text of [
      "not json",
      JSON.stringify({ verdict: "maybe", confidence: 1, explanation: "x" }),
    ]) {
      reply.text = text;
      const v = await classifyWithClaude(base);
      expect(v.verdict, text).toBe("safe");
    }
  });
});

describe("buildUserMessage (URL classifier)", () => {
  it("quotes page evidence inside <page> tags", () => {
    const msg = buildUserMessage({ ...base, page: { ...plainPage, hasPasswordField: true } });
    expect(msg).toContain("<page>");
    expect(msg).toContain("title: Miller Plumbing");
    expect(msg).toContain("asks for a password: yes");
    expect(msg).toContain("</page>");
  });

  it("says so when there is no page evidence and no signal", () => {
    const msg = buildUserMessage({ ...base, page: null });
    expect(msg).toContain("Pre-filter signals:\n(none fired)");
    expect(msg).toContain("we could not fetch this page");
  });

  it("labels weak signals so they aren't read as accusations", () => {
    const msg = buildUserMessage({
      ...base,
      heuristicHints: [{ code: "suspicious-tld", detail: "xyz" }],
    });
    expect(msg).toContain("suspicious-tld: xyz (weak: common on legitimate sites)");
  });
});
