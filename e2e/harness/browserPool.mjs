import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright-core";
import { redactSecrets } from "./environment.mjs";

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
];

async function findBrowserExecutable() {
  for (const p of CHROME_CANDIDATES) {
    try {
      await fs.access(p);
      return p;
    } catch {}
  }
  return undefined;
}

export async function createBrowserPool({ reportDir }) {
  const executablePath = await findBrowserExecutable();
  const headless = process.env.ANCHOR_E2E_HEADED !== "true";
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    headless
  });

  const contexts = new Map();
  const pages = new Map();
  const apiTrace = [];
  const consoleErrors = [];
  const screenshots = [];

  const roles = ["captainA", "captainB", "kitchen", "bar", "cashier"];
  for (const role of roles) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();

    page.on("pageerror", (err) => {
      consoleErrors.push({
        role,
        category: "UNCAUGHT_PAGE_ERROR",
        type: "pageerror",
        message: err.message,
        at: new Date().toISOString()
      });
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        let category = "CONSOLE_ERROR";
        if (/Content Security Policy/i.test(text)) category = "CSP_VIOLATION";
        else if (/403 \(Forbidden\)/i.test(text)) category = "UNEXPECTED_403";
        consoleErrors.push({ role, category, type: "console.error", message: text, at: new Date().toISOString() });
      }
    });
    page.on("response", async (res) => {
      const url = res.url();
      if (!url.includes("/api/")) return;
      const req = res.request();
      let reqBody = null;
      try {
        const raw = req.postData();
        if (raw) reqBody = redactSecrets(JSON.parse(raw));
      } catch {}
      apiTrace.push({
        role,
        method: req.method(),
        url: url.replace(/^https?:\/\/[^/]+/, "").replace(/([?&](?:token|ticket)=)[^&]+/gi, "$1[REDACTED]"),
        status: res.status(),
        requestBody: reqBody,
        at: new Date().toISOString()
      });
    });

    contexts.set(role, ctx);
    pages.set(role, page);
  }

  async function captureScreenshot(role, label) {
    const page = pages.get(role);
    if (!page || page.isClosed()) return null;
    const dir = path.join(reportDir, "screenshots");
    await fs.mkdir(dir, { recursive: true });
    const safeLabel = String(label || "failure").replace(/[^a-zA-Z0-9_-]/g, "_");
    const filePath = path.join(dir, `${role}_${safeLabel}_${Date.now()}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
    screenshots.push({ role, label, path: filePath });
    return filePath;
  }

  async function loginCaptainPwa(role, baseUrl, pin) {
    const page = pages.get(role);
    await page.goto(`${baseUrl}/captain`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#pin-pad .pin-key", { timeout: 10000 });
    for (const digit of String(pin)) {
      await page.click(`#pin-pad .pin-key[data-key="${digit}"]`);
    }
    await page.click('#pin-pad .pin-key[data-key="GO"]');
    await page.waitForSelector("#cap-tabs:not([hidden])", { timeout: 10000 });
    return page;
  }

  async function loginLanWorkspace(role, baseUrl, pin) {
    const page = pages.get(role);
    await page.goto(`${baseUrl}/lan`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#pin", { timeout: 10000 });
    await page.fill("#pin", String(pin));
    await page.click("#login-form button");
    await page.waitForSelector("#workspace:not([hidden])", { timeout: 10000 });
    return page;
  }

  async function loginAppPin(role, baseUrl, pin) {
    const page = pages.get(role);
    await page.goto(`${baseUrl}/app`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".pin-grid .keypad-btn", { timeout: 15000 });
    for (const digit of String(pin)) {
      await page.click(`.pin-grid .keypad-btn[data-val="${digit}"]`);
    }
    // Wait for PIN pad to disappear after successful LAN authentication
    await page.waitForSelector(".pin-pad-container", { state: "detached", timeout: 15000 });
    return page;
  }

  async function close() {
    for (const ctx of contexts.values()) {
      await ctx.close().catch(() => {});
    }
    await browser.close().catch(() => {});
  }

  return {
    pages,
    contexts,
    loginCaptainPwa,
    loginLanWorkspace,
    loginAppPin,
    captureScreenshot,
    getApiTrace: () => [...apiTrace],
    getConsoleErrors: () => [...consoleErrors],
    getScreenshots: () => [...screenshots],
    close
  };
}
