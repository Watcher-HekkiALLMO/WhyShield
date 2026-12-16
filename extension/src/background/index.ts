import { isLocalHost } from "../../../backend/src/heuristics/domain";
import { isKnownDomain } from "../../../backend/src/known-domains";
import {
  EMAIL_VERDICT_KEY_PREFIX,
  EXPLAIN_CONTEXT_KEY_PREFIX,
  STALE_VERDICT_KEY_PREFIXES,
  VERDICT_KEY_PREFIX,
  WARNING_PAGE_PATH,
} from "../shared/config";
import { getSettings, isTrustedHost } from "../shared/settings";
import type { AnalyzeEmailRequest, AnalyzeResponse, ExplainContext } from "../shared/types";
import { analyzeEmail, analyzeUrl } from "./api";
import {
  bypassHost,
  getCachedEmailVerdict,
  getCachedVerdict,
  isHostBypassed,
  isMessageMarkedSafe,
  markMessageSafe,
  putCachedEmailVerdict,
  putCachedVerdict,
} from "./storage";

// Only real web pages are analyzed. Everything else (chrome://, about:,
// file://, devtools://, view-source:, data:, blob:, other extensions) is
// either Chrome's own surface or not a realistic phishing vector, and
// warning there is pure noise.
function isWebPage(url: URL): boolean {
  return url.protocol === "http:" || url.protocol === "https:";
}

// Sites answered on the spot, without contacting the backend: addresses
// on the user's own machine or network, and well-known established sites.
// The lists are the backend's own (same files), so the two can't drift.
// Besides never warning on these, it means the address of most everyday
// browsing never leaves the machine at all.
function isClearedLocally(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return isLocalHost(host) || isKnownDomain(host);
}

// Malicious always warns. Suspicious warns only at or above the user's
// sensitivity threshold — that's the knob on the settings page.
function shouldInterstitial(v: AnalyzeResponse, threshold: number): boolean {
  if (v.verdict === "malicious") return true;
  if (v.verdict === "suspicious" && v.confidence >= threshold) return true;
  return false;
}

// Build the URL the tab gets redirected to when we want to show the
// warning. The interstitial reads back the verdict from the query string.
function buildWarningUrl(originalUrl: string, verdict: AnalyzeResponse): string {
  const params = new URLSearchParams({
    url: originalUrl,
    verdict: verdict.verdict,
    confidence: String(verdict.confidence),
    explanation: verdict.explanation,
    reasons: JSON.stringify(verdict.reasons),
  });
  return `${chrome.runtime.getURL(WARNING_PAGE_PATH)}?${params.toString()}`;
}

// On install/update, drop verdicts cached by an older version. Their keys
// are no longer read (the prefix is versioned), so this is housekeeping:
// without it a day's worth of dead entries would sit in storage.
chrome.runtime.onInstalled.addListener(async () => {
  const current = [VERDICT_KEY_PREFIX, EMAIL_VERDICT_KEY_PREFIX];
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter(
    (key) =>
      STALE_VERDICT_KEY_PREFIXES.some((p) => key.startsWith(p)) &&
      !current.some((p) => key.startsWith(p)),
  );
  if (stale.length > 0) await chrome.storage.local.remove(stale);
});

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  // frameId 0 = top-level frame. Subframes (iframes) navigate constantly
  // and aren't the right surface for phishing UX.
  if (details.frameId !== 0) return;

  let parsed: URL;
  try {
    parsed = new URL(details.url);
  } catch {
    return;
  }
  if (!isWebPage(parsed)) return;
  if (isClearedLocally(parsed)) return;

  // Settings are read per navigation (not cached at startup) so a change
  // on the options page takes effect on the very next page load without
  // reloading the extension.
  const settings = await getSettings();
  if (!settings.urlWarnings) return;
  // Trusted hosts skip analysis entirely: no cache lookup, no backend
  // call. The host never leaves the machine.
  if (isTrustedHost(parsed.host, settings)) return;
  if (await isHostBypassed(parsed.host)) return;

  let verdict = await getCachedVerdict(parsed);
  if (!verdict) {
    verdict = await analyzeUrl(details.url);
    if (!verdict) return; // backend unreachable: fail open
    await putCachedVerdict(parsed, verdict);
  }

  if (!shouldInterstitial(verdict, settings.sensitivity)) return;

  await chrome.tabs.update(details.tabId, { url: buildWarningUrl(details.url, verdict) });
});

// Message channel for the warning page to ask the background worker for
// privileged actions: registering a 1h bypass before continuing, or
// closing the tab when "Go back" is pressed and there's no history.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  void (async () => {
    if (msg?.type === "bypass-host" && typeof msg.host === "string") {
      // CONTRACT: respond AFTER chrome.storage.local.set resolves. The
      // warning page awaits this ack before redirecting the tab to the
      // original URL; if we acked synchronously, the redirect would race
      // the storage write and trigger an immediate re-warning loop.
      // bypassHost() awaits chrome.storage.local.set internally, so the
      // await chain holds.
      await bypassHost(msg.host);
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "close-tab" && sender.tab?.id !== undefined) {
      await chrome.tabs.remove(sender.tab.id);
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "explain-context" && msg.context && sender.tab?.id !== undefined) {
      // CONTRACT: respond AFTER chrome.storage.session.set resolves.
      // The warning page awaits this ack before calling
      // chrome.sidePanel.open; if we acked early, the panel could mount
      // before the entry exists and render no-data.
      const key = `${EXPLAIN_CONTEXT_KEY_PREFIX}${sender.tab.id}`;
      await chrome.storage.session.set({ [key]: msg.context as ExplainContext });
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "analyze-email" && msg.payload) {
      const verdict = await handleAnalyzeEmail(
        msg.messageId as string | undefined,
        msg.payload as AnalyzeEmailRequest,
      );
      sendResponse(verdict);
      return;
    }
    if (msg?.type === "explain-email-context" && msg.context && sender.tab?.id !== undefined) {
      // Mirror of the URL "explain-context" handler, plus a sidePanel.open
      // call. The Gmail content script can't open the side panel itself
      // (chrome.sidePanel isn't exposed to content scripts), so we
      // delegate. The user-gesture from the banner button click is
      // preserved across the runtime.sendMessage boundary, which is what
      // chrome.sidePanel.open requires.
      //
      // CONTRACT: stash context in storage BEFORE opening the panel, so
      // when the panel mounts and reads its tab's entry, it's there.
      const tabId = sender.tab.id;
      const key = `${EXPLAIN_CONTEXT_KEY_PREFIX}${tabId}`;
      await chrome.storage.session.set({ [key]: msg.context as ExplainContext });
      await chrome.sidePanel.open({ tabId });
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "mark-email-safe" && typeof msg.messageId === "string") {
      // CONTRACT: respond AFTER chrome.storage.local.set resolves so the
      // content script's banner removal can rely on the safe-list being
      // durable before the next mutation tick re-injects.
      await markMessageSafe(msg.messageId);
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true; // keep the response channel open for the async work above
});

// Email analysis flow. Mirrors the URL flow in onBeforeNavigate but
// runs on demand from the Gmail content script (no navigation event to
// hook). Bundles the safe-list pre-check so the content script doesn't
// need a separate round-trip.
async function handleAnalyzeEmail(
  messageId: string | undefined,
  payload: AnalyzeEmailRequest,
): Promise<{ skipped: true } | { verdict: AnalyzeResponse } | { verdict: null }> {
  if (messageId && (await isMessageMarkedSafe(messageId))) {
    return { skipped: true };
  }

  const cached = await getCachedEmailVerdict(payload);
  if (cached) return { verdict: cached };

  const verdict = await analyzeEmail(payload);
  if (!verdict) return { verdict: null }; // backend unreachable: fail open
  await putCachedEmailVerdict(payload, verdict);
  return { verdict };
}
