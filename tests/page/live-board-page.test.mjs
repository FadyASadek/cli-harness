import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";

import { writeSession } from "../../lib/session-records.mjs";
import { computePageCsp } from "../../live-board/lib/csp.mjs";
import { createBoardServer } from "../../live-board/server.mjs";
import { findBrowserExecutable, launchHeadlessBrowser } from "./cdp-harness.mjs";
import { PAGE_HTML_PATH, startFixtureServer } from "./fixture-server.mjs";
import { createAdversarialScaleState, createRichBoardState } from "./fixtures.mjs";

const BROWSER_EXECUTABLE = findBrowserExecutable();
const SKIP_NO_BROWSER = !BROWSER_EXECUTABLE
  ? "No installed Chrome, Edge, or Chromium found for headless CDP tests."
  : false;

let browser = null;
const activeClosers = [];
const activePages = [];
const tempDirs = [];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function openFixtureServer(initialState) {
  const srv = await startFixtureServer(initialState);
  activeClosers.push(() => srv.close());
  return srv;
}

async function openPage(srv, options = {}) {
  const page = await browser.newPage({
    width: 1280,
    height: 900,
    colorScheme: "light",
    allowedOrigin: srv.baseUrl,
    ...options,
  });
  activePages.push(page);
  return page;
}

function assertPageHealthy(page, { allowConnectionErrors = false } = {}) {
  assert.deepEqual(page.exceptions, [], `Unexpected page exceptions: ${page.exceptions.join("; ")}`);
  assert.deepEqual(page.cspViolations, [], `Unexpected CSP violations: ${page.cspViolations.join("; ")}`);
  assert.deepEqual(page.externalRequests, [], `Unexpected external requests: ${page.externalRequests.join(", ")}`);
  if (!allowConnectionErrors) {
    assert.deepEqual(page.consoleErrors, [], `Unexpected console errors: ${page.consoleErrors.join("; ")}`);
  }
}

before(async () => {
  if (BROWSER_EXECUTABLE) {
    browser = await launchHeadlessBrowser();
  }
});

afterEach(async () => {
  while (activePages.length > 0) {
    await activePages.pop().close();
  }
  while (activeClosers.length > 0) {
    await activeClosers.pop()();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

after(async () => {
  if (browser) {
    await browser.close();
    browser = null;
  }
});

describe("live-board/index.html static contract", () => {
  it("contains no unsafe sinks, external URLs, inline handlers/styles, tool names, or emojis and computes hash CSP", () => {
    const html = fs.readFileSync(PAGE_HTML_PATH, "utf8");
    const htmlWithoutSvgNs = html.replaceAll("http://www.w3.org/2000/svg", "");

    assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/.test(html), false);
    assert.equal(/https?:\/\//i.test(htmlWithoutSvgNs), false);
    assert.equal(/linear-gradient|radial-gradient|conic-gradient/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);
    assert.equal(/\sstyle\s*=/i.test(html), false);
    assert.equal(/\.style\./.test(html), false);
    assert.equal(/\b(?:claude|codex|opencode|agy)\b/i.test(html), false, "Page must not hardcode tool names");
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, "Page must not contain emoji icons");

    const csp = computePageCsp(html);
    assert.equal(csp.includes("'unsafe-inline'"), false);
    assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(csp, /style-src 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(csp, /style-src-attr 'none'/);
  });
});

describe("live-board/index.html headless CDP browser tests", { skip: SKIP_NO_BROWSER, timeout: 45_000 }, () => {
  it("loads initial language from config.board.language, remembers manual toggle, and renders adapter badges with Custom fallback", async () => {
    const state = createRichBoardState(Date.now(), { language: "ar", longRunMinutes: 60 });
    const srv = await openFixtureServer(state);
    const page = await openPage(srv);

    await page.goto(`${srv.baseUrl}/`);
    await page.waitFor(() => document.querySelectorAll('[role="tab"]').length === 3);

    // First load with empty localStorage must adopt config.language === "ar"
    const initialAr = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
      sessionTitle: document.getElementById("sessionTitle").textContent,
      waitingHeading: document.getElementById("waitingTitle").textContent,
      tabBadges: Array.from(document.querySelectorAll(".session-tab .badge")).map((b) => ({
        text: b.textContent,
        dotFill: b.querySelector("circle")?.getAttribute("fill") ?? null,
      })),
      tabTitles: Array.from(document.querySelectorAll(".session-tab .tab-title")).map((t) => t.textContent),
      memoryText: document.getElementById("metricMemoryValue").textContent,
      sessionsMetric: document.getElementById("metricSessionsValue").textContent,
      workersMetric: document.getElementById("metricWorkersValue").textContent,
    }));

    assert.equal(initialAr.lang, "ar");
    assert.equal(initialAr.dir, "rtl");
    assert.equal(initialAr.sessionTitle, "متجر أكمي: الدفع والفوترة");
    assert.equal(initialAr.waitingHeading, "في انتظار قرارك");
    assert.deepEqual(initialAr.tabBadges, [
      { text: "Claude", dotFill: "#d97757" },
      { text: "OpenCode", dotFill: "#6366f1" },
      { text: "Custom", dotFill: "#64748b" },
    ]);
    assert.equal(initialAr.tabTitles[2], "English-Only Fallback Session");
    assert.equal(initialAr.memoryText, "1,240 / 16,384 MB");
    assert.equal(initialAr.sessionsMetric, "2 / 3");
    assert.equal(initialAr.workersMetric, "4 / 8");

    // Toggle to English without triggering an extra network fetch, and remember across reload
    const reqsBeforeToggle = srv.getStateRequestCount();
    await page.evaluate(() => document.getElementById("langEnBtn").click());

    const switchedEn = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      dir: document.documentElement.dir,
      storedLang: localStorage.getItem("cli-harness.board.lang"),
      sessionTitle: document.getElementById("sessionTitle").textContent,
      waitingHeading: document.getElementById("waitingTitle").textContent,
    }));
    assert.equal(srv.getStateRequestCount(), reqsBeforeToggle, "Language switch must not re-fetch");
    assert.equal(switchedEn.lang, "en");
    assert.equal(switchedEn.dir, "ltr");
    assert.equal(switchedEn.storedLang, "en");
    assert.equal(switchedEn.sessionTitle, "Acme Shop: Checkout v2 & Billing");
    assert.equal(switchedEn.waitingHeading, "Waiting on you");

    await page.reload();
    await page.waitFor(() => document.querySelectorAll('[role="tab"]').length === 3);
    assert.equal(await page.evaluate(() => document.documentElement.lang), "en");
    assert.equal(await page.evaluate(() => document.documentElement.dir), "ltr");

    assertPageHealthy(page);
  });

  it("supports ?session=<slug> deep links, Back/Forward history, keyboard navigation in LTR/RTL, and missing slug notice", async () => {
    const state = createRichBoardState();
    const srv = await openFixtureServer(state);
    const page = await openPage(srv);

    await page.goto(`${srv.baseUrl}/?session=demo-app--catalog-api`);
    await page.waitFor(() => document.getElementById("sessionTitle").textContent.includes("Catalog"));

    const deep = await page.evaluate(() => ({
      selectedSlug: document.querySelector('[role="tab"][aria-selected="true"]')?.dataset.slug,
      badge: document.getElementById("sessionOrchestratorBadge").textContent,
      waitingHidden: document.getElementById("waitingBox").hidden,
      missingHidden: document.getElementById("missingSessionNotice").hidden,
    }));
    assert.equal(deep.selectedSlug, "demo-app--catalog-api");
    assert.equal(deep.badge, "OpenCode");
    assert.equal(deep.waitingHidden, true);
    assert.equal(deep.missingHidden, true);

    // Keyboard navigation on tabs in LTR then RTL
    await page.evaluate(() => document.querySelector('[role="tab"][aria-selected="true"]').focus());
    await page.pressKey("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.slug), "english-only-session");
    await page.pressKey("Enter");
    await page.waitFor(() => window.location.search === "?session=english-only-session");

    await page.evaluate(() => window.history.back());
    await page.waitFor(() => window.location.search === "?session=demo-app--catalog-api");

    // In RTL, ArrowLeft moves to next tab
    await page.evaluate(() => {
      document.getElementById("langArBtn").click();
      document.querySelector('[role="tab"][aria-selected="true"]').focus();
    });
    await page.pressKey("ArrowLeft");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.slug), "english-only-session");

    await page.goto(`${srv.baseUrl}/?session=nonexistent-slug`);
    await page.waitFor(() => !document.getElementById("missingSessionNotice").hidden);
    assert.equal(await page.evaluate(() => document.getElementById("missingSessionSlug").textContent), "nonexistent-slug");

    assertPageHealthy(page);
  });

  it("renders all worker labels, config-driven overLongRun, foreignHost badge, LTR isolation, checklist marks, and orphan-only endCommand", async () => {
    const state = createRichBoardState(Date.now(), { language: "en", longRunMinutes: 60 });
    const srv = await openFixtureServer(state);
    const page = await openPage(srv);

    await page.goto(`${srv.baseUrl}/`);
    await page.waitFor(() => document.querySelectorAll("#workersGrid .worker-card").length === 4);

    const inspection = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll("#workersGrid .worker-card")).map((card) => ({
        key: card.dataset.workerKey,
        label: card.dataset.workerLabel,
        badges: Array.from(card.querySelectorAll(".worker-badges .badge:not([hidden])")).map((b) => b.textContent),
        cmdVisible: !card.querySelector(".worker-command-box").hidden,
        cmdText: card.querySelector(".command-code")?.textContent || "",
        cmdLtr: card.querySelector(".command-code")?.classList.contains("ltr-iso") || false,
        pidVal: card.querySelector(".worker-field:nth-child(3) .worker-field-value")?.textContent || "",
      }));
      const unassigned = Array.from(document.querySelectorAll("#unassignedGrid .worker-card")).map((card) => ({
        key: card.dataset.workerKey,
        label: card.dataset.workerLabel,
        badges: Array.from(card.querySelectorAll(".worker-badges .badge:not([hidden])")).map((b) => b.textContent),
        cmdVisible: !card.querySelector(".worker-command-box").hidden,
      }));
      const hashStyle = (() => {
        const el = document.querySelector(".checklist-items .hash-chip:not([hidden])");
        const cs = getComputedStyle(el);
        return { text: el.textContent, dir: cs.direction, bidi: cs.unicodeBidi };
      })();
      const publishBadges = Array.from(document.querySelectorAll(".checklist-tags .badge:not([hidden])")).map(
        (el) => el.textContent,
      );
      return { cards, unassigned, hashStyle, publishBadges };
    });

    const runningCard = inspection.cards.find((c) => c.key === "run-checkout-api");
    const orphanCard = inspection.cards.find((c) => c.key === "run-orphan-audit");
    const doneCard = inspection.cards.find((c) => c.key === "run-done-tokens");

    assert.equal(runningCard.pidVal, "18420");
    assert.equal(runningCard.cmdVisible, false);
    assert.equal(doneCard.cmdVisible, false);
    assert.equal(orphanCard.cmdVisible, true);
    assert.equal(orphanCard.cmdText, "taskkill /F /PID 9142");
    assert.equal(orphanCard.cmdLtr, true);
    assert.equal(orphanCard.badges.includes("> 60 min"), true, "overLongRun badge must reflect config.longRunMinutes");
    assert.equal(orphanCard.badges.includes("Orphaned"), true);

    const foreignUnknown = inspection.unassigned.find((c) => c.key === "run-foreign-stale");
    assert.equal(foreignUnknown.label, "unknown");
    assert.equal(foreignUnknown.badges.includes("Unknown"), true);
    assert.equal(foreignUnknown.badges.includes("Other host"), true);
    assert.equal(foreignUnknown.cmdVisible, false);

    const endedCard = inspection.unassigned.find((c) => c.key === "run-ended-orphan");
    assert.equal(endedCard.label, "ended");
    assert.equal(endedCard.badges.includes("Ended"), true);

    assert.equal(inspection.hashStyle.dir, "ltr");
    assert.equal(inspection.hashStyle.bidi, "isolate");
    assert.equal(inspection.publishBadges.includes("Pushed"), true);
    assert.equal(inspection.publishBadges.includes("Local"), true);

    assertPageHealthy(page);
  });

  it("polls with zero DOM mutations on equal data, preserves open sections/focus/scroll, ticks timers, and recovers from connection loss", async () => {
    const baseNow = Date.now();
    let currentState = createRichBoardState(baseNow);
    let offsetMs = 0;

    const srv = await openFixtureServer(() => ({ ...currentState, now: baseNow + offsetMs }));
    const page = await openPage(srv, { width: 1280, height: 500 });

    await page.goto(`${srv.baseUrl}/`);
    await page.waitFor(() => document.querySelectorAll("#workersGrid .worker-card").length === 4);

    const initialElapsed = await page.evaluate(() => document.getElementById("sessionElapsedValue").textContent);
    await page.waitFor((prev) => document.getElementById("sessionElapsedValue").textContent !== prev, 2_500, initialElapsed);

    await page.evaluate(() => {
      const firstGroup = document.querySelector("#checklistGroups details.checklist-group");
      firstGroup.open = false;
      const tab0 = document.querySelectorAll('[role="tab"]')[0];
      tab0.focus();
      window.scrollTo(0, 180);
      window.__refs = { tab0, firstGroup, scrollY: window.scrollY };
      window.__mutations = 0;
      const observer = new MutationObserver((recs) => {
        window.__mutations += recs.length;
      });
      observer.observe(document.getElementById("checklistGroups"), {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
    });

    const reqsBefore = srv.getStateRequestCount();
    offsetMs = 3000;
    const deadline = Date.now() + 5_000;
    while (srv.getStateRequestCount() <= reqsBefore && Date.now() < deadline) {
      await sleep(60);
    }
    await sleep(120);

    const afterEqualPoll = await page.evaluate(() => ({
      mutations: window.__mutations,
      sameTab: document.querySelectorAll('[role="tab"]')[0] === window.__refs.tab0,
      sameFocus: document.activeElement === window.__refs.tab0,
      groupOpen: document.querySelector("#checklistGroups details.checklist-group").open,
      scrollY: window.scrollY,
      expectedScrollY: window.__refs.scrollY,
    }));
    assert.equal(afterEqualPoll.mutations, 0);
    assert.equal(afterEqualPoll.sameTab, true);
    assert.equal(afterEqualPoll.sameFocus, true);
    assert.equal(afterEqualPoll.groupOpen, false);
    assert.equal(afterEqualPoll.scrollY, afterEqualPoll.expectedScrollY);

    // Simulate connection loss -> banner appears while cached data stays visible, then Retry recovers
    srv.setFailure("http500");
    await page.waitFor(() => !document.getElementById("connectionBanner").hidden, 5_500);
    assert.equal(
      await page.evaluate(() => document.getElementById("sessionTitle").textContent),
      "Acme Shop: Checkout v2 & Billing",
    );

    srv.setFailure(null);
    await page.evaluate(() => document.getElementById("retryBtn").click());
    await page.waitFor(() => document.getElementById("connectionBanner").hidden, 3_000);

    assertPageHealthy(page, { allowConnectionErrors: true });
  });

  it("blocks XSS as plain text, handles 200 tasks and 20 workers without horizontal overflow at 360px, and supports dark mode", async () => {
    const adversarial = createAdversarialScaleState();
    const srv = await openFixtureServer(adversarial);
    const page = await openPage(srv, { width: 1280, height: 900, colorScheme: "light" });

    await page.goto(`${srv.baseUrl}/`);
    await page.waitFor(() => document.querySelectorAll("#checklistGroups .checklist-item").length === 200);

    const audit = await page.evaluate(() => ({
      xssExecuted: window.__xss,
      scriptCount: document.querySelectorAll("script").length,
      imgCount: document.querySelectorAll("img").length,
      hasLiteralScript: document.body.textContent.includes("<script>window.__xss="),
      hasNaN: /\bNaN\b/.test(document.body.textContent),
      hasInvalidDate: document.body.textContent.includes("Invalid Date"),
      workerCount: document.querySelectorAll("#workersGrid .worker-card").length,
      visibleEndCmdLabels: Array.from(document.querySelectorAll("#workersGrid .worker-card"))
        .filter((c) => !c.querySelector(".worker-command-box").hidden)
        .map((c) => c.dataset.workerLabel),
      lightBg: getComputedStyle(document.documentElement).backgroundColor,
    }));

    assert.equal(audit.xssExecuted, undefined);
    assert.equal(audit.scriptCount, 1);
    assert.equal(audit.imgCount, 0);
    assert.equal(audit.hasLiteralScript, true);
    assert.equal(audit.hasNaN, false);
    assert.equal(audit.hasInvalidDate, false);
    assert.equal(audit.workerCount, 20);
    assert.equal(audit.visibleEndCmdLabels.every((lbl) => lbl === "orphaned"), true);

    // Dark mode through prefers-color-scheme must switch page surface color
    await page.setColorScheme("dark");
    await sleep(60);
    const darkBg = await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    assert.notEqual(darkBg, audit.lightBg, "prefers-color-scheme: dark must change theme colors");

    // Zero horizontal overflow at 360px and 1280px in both EN and AR
    for (const vp of [
      { lang: "en", width: 360, height: 740 },
      { lang: "ar", width: 360, height: 740 },
      { lang: "en", width: 1280, height: 900 },
      { lang: "ar", width: 1280, height: 900 },
    ]) {
      await page.setViewport(vp.width, vp.height);
      await page.evaluate((lang) => {
        document.getElementById(lang === "ar" ? "langArBtn" : "langEnBtn").click();
      }, vp.lang);
      await sleep(60);
      const dims = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      assert.ok(
        dims.scrollWidth <= dims.clientWidth,
        `Horizontal overflow in ${vp.lang} at ${vp.width}px: ${dims.scrollWidth} > ${dims.clientWidth}`,
      );
    }

    assertPageHealthy(page);
  });

  it("loads cleanly against the real board server with strict hash CSP and zero CSP violations", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-harness-e2e-page-"));
    tempDirs.push(root);
    const env = {
      ...process.env,
      CLI_HARNESS_TEST: "1",
      CLI_HARNESS_USER_HOME: root,
      CLI_HARNESS_HOME: path.join(root, ".cli-harness"),
      CLI_HARNESS_PORT: "0",
    };
    writeSession(
      {
        slug: "acme-shop--live-e2e",
        orchestrator: "opencode",
        sessionId: "ses-e2e-1",
        titleEn: "Real Server Smoke Test",
        titleAr: "اختبار الخادم الحقيقي",
        status: "waiting",
      },
      env,
    );

    const realServer = createBoardServer({
      port: 0,
      env,
      queryProcesses: async () => new Map(),
      sweepIntervalMs: 0,
      getSelfStartId: async () => 9999,
    });
    const { url } = await realServer.start();
    activeClosers.push(() => realServer.close());

    const page = await openPage({ baseUrl: url });
    await page.goto(`${url}/`);
    await page.waitFor(() => document.getElementById("sessionTitle").textContent === "Real Server Smoke Test");

    assert.equal(
      await page.evaluate(() => document.getElementById("sessionOrchestratorBadge").textContent),
      "OpenCode",
    );
    assertPageHealthy(page);
  });
});
