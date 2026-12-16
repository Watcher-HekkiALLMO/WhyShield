import type { ExplainContext, Reason, ReasonCode, Verdict } from "../shared/types";

interface WarningParams {
  url: string;
  verdict: Verdict;
  confidence: number;
  explanation: string;
  reasons: Reason[];
  // How many history entries "Go back" has to step over (1 or 2).
  back: number;
}

function parseParams(): WarningParams | null {
  const p = new URLSearchParams(window.location.search);
  const url = p.get("url");
  const verdict = p.get("verdict");
  const confidenceStr = p.get("confidence");
  const explanation = p.get("explanation");
  const reasonsStr = p.get("reasons");
  if (!url || !verdict || !confidenceStr || !explanation || !reasonsStr) return null;
  let reasons: Reason[];
  try {
    reasons = JSON.parse(reasonsStr) as Reason[];
  } catch {
    return null;
  }
  return {
    url,
    verdict: verdict as Verdict,
    confidence: Number(confidenceStr),
    explanation,
    reasons,
    back: p.get("back") === "2" ? 2 : 1,
  };
}

// Pick the most informative human headline from the reasons.
//
// Not simply reasons[0]: for a model verdict the list starts with the
// pre-filter's hints, and several of those are weak on their own (an
// unusual ending is common on legitimate sites). Leading with one would
// put the least convincing fact in the biggest type. So: the strongest
// specific finding first, then the brand hints, then the general model
// finding, and the weak hints only when nothing else is there.
function headlineFor(reasons: Reason[]): string {
  const find = (code: ReasonCode) => reasons.find((r) => r.code === code);

  const typo = find("typosquat-of-brand");
  if (typo) {
    return typo.detail
      ? `This site might not be the real ${typo.detail}`
      : "This site might be impersonating a brand you know";
  }
  const brand = find("near-brand-name") ?? find("brand-name-in-host");
  if (brand?.detail) return `This site might not be the real ${brand.detail}`;
  if (find("model-flagged")) return "This site shows signs of a phishing page";
  if (find("ip-as-host")) return "This link points to an IP address instead of a domain name";
  if (find("punycode-host")) return "This site uses unusual characters in its address";
  if (find("suspicious-tld")) return "This site uses a top-level domain often used by phishers";
  return "This site might not be what it claims";
}

// Edit distance, used only to find which host label the typosquat
// heuristic matched. Hosts are a handful of short labels, so the naive
// O(n*m) table is fine.
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0] ?? 0;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j] ?? 0;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(tmp + 1, (prev[j - 1] ?? 0) + 1, diag + cost);
      diag = tmp;
    }
  }
  return prev[b.length] ?? 0;
}

// Render the address. When the top reason is typosquat-of-brand, the
// host label closest to the brand's first label (paypa1 vs paypal) gets
// a wavy crimson underline so the eye lands on the swapped character.
// Built from text nodes and spans only: the URL is attacker-controlled
// and must never go through innerHTML.
function renderSourceUrl(el: HTMLElement, url: string, reasons: Reason[]): void {
  el.textContent = "";
  const top = reasons[0];
  // `reasons` comes from the query string with no shape check. Only the
  // extension itself opens this page (no web_accessible_resources entry
  // since session 8b), but detail is still verified as a string before
  // use; a bad shape falls back to the plain URL, not a crash.
  const brandLabel =
    top?.code === "typosquat-of-brand" && typeof top.detail === "string"
      ? top.detail.split(".")[0]
      : undefined;

  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!brandLabel || !parsed || !url.includes(parsed.hostname)) {
    el.textContent = url;
    return;
  }

  const labels = parsed.hostname.split(".");
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  labels.forEach((label, i) => {
    const d = editDistance(label.toLowerCase(), brandLabel.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  });
  // Only underline a near miss. A label that merely shares a letter or
  // two with the brand would be a confusing thing to point at.
  if (best === -1 || bestDistance > 2) {
    el.textContent = url;
    return;
  }

  const hostStart = url.indexOf(parsed.hostname);
  const labelOffset = labels.slice(0, best).reduce((n, l) => n + l.length + 1, 0);
  const start = hostStart + labelOffset;
  const end = start + (labels[best]?.length ?? 0);

  el.append(url.slice(0, start));
  const bad = document.createElement("span");
  bad.className = "bad";
  bad.textContent = url.slice(start, end);
  el.append(bad, url.slice(end));
}

// `type` discriminator is required: the side panel branches on context
// kind (url vs email).
function explainContext(params: WarningParams): ExplainContext {
  return {
    type: "url",
    url: params.url,
    verdict: params.verdict,
    confidence: params.confidence,
    reasons: params.reasons,
    summary: params.explanation,
  };
}

async function onExplainWhy(params: WarningParams): Promise<void> {
  // The side panel reads its context from chrome.storage.session on
  // mount (and on storage.onChanged, for repeat clicks). The background
  // worker writes the entry under the current tab's id when it receives
  // this message.
  //
  // CONTRACT: await sendMessage before opening the panel. If we open
  // first, the panel mounts before storage.session is populated and
  // renders the no-data state. The worker holds up its side by awaiting
  // the storage write before calling sendResponse.
  await chrome.runtime.sendMessage({
    type: "explain-context",
    context: explainContext(params),
  });

  const win = await chrome.windows.getCurrent();
  if (win.id !== undefined) {
    await chrome.sidePanel.open({ windowId: win.id });
  }
}

async function onGoBack(params: WarningParams): Promise<void> {
  // `back` is 2 when the flagged page had already started loading and is
  // the history entry right behind this one; stepping back just one
  // would land on it and bring this warning straight back.
  if (window.history.length > params.back) {
    window.history.go(-params.back);
    return;
  }
  // No history (user typed the URL directly, or it was opened in a fresh
  // tab — both common for phishing email links). The warning page can't
  // call chrome.tabs.remove itself, so the worker does it.
  await chrome.runtime.sendMessage({ type: "close-tab" });
}

async function onContinue(params: WarningParams): Promise<void> {
  const host = new URL(params.url).host;

  // Bypass scope: by exact host. Subdomains do NOT inherit. If the user
  // continues to paypa1.com/login, login.paypa1.com is still analyzed
  // independently on the next navigation. See storage.ts bypassKey() for
  // the security rationale.
  //
  // CRITICAL: await sendMessage before redirect. If we redirect first,
  // the new navigation triggers onBeforeNavigate before chrome.storage.local
  // has persisted the bypass entry, and the user gets re-warned in a loop.
  // The worker holds up its side of the contract by awaiting the storage
  // write before calling sendResponse.
  await chrome.runtime.sendMessage({ type: "bypass-host", host });

  window.location.replace(params.url);
}

function render(params: WarningParams): void {
  // The stylesheet keys the band color and the malicious-only motifs
  // (X watermark, crack) off this attribute. No other TS involvement.
  document.body.dataset.verdict = params.verdict;

  document.getElementById("headline")!.textContent = headlineFor(params.reasons);
  document.getElementById("explanation")!.textContent = params.explanation;
  renderSourceUrl(document.getElementById("source-url")!, params.url, params.reasons);

  document.getElementById("explain-btn")!.addEventListener("click", () => {
    void onExplainWhy(params);
  });
  document.getElementById("back-btn")!.addEventListener("click", () => {
    void onGoBack(params);
  });
  document.getElementById("continue-btn")!.addEventListener("click", () => {
    void onContinue(params);
  });
}

const params = parseParams();
if (params) {
  render(params);
  // Light up the "!" on the Watcher icon for this tab. Sent from here,
  // once the warning is actually on screen, rather than by the worker
  // when it redirects: Chrome resets a tab's badge when a navigation
  // commits, which would wipe one set before this page loaded.
  void chrome.runtime.sendMessage({ type: "alert-shown", context: explainContext(params) });
} else {
  document.getElementById("headline")!.textContent = "Something went wrong";
  document.getElementById("explanation")!.textContent =
    "We couldn't read the warning details for this page. You can close this tab and try again.";
}
