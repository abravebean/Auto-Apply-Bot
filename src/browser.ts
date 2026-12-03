import { chromium, type Browser, type BrowserContext } from 'playwright';

/**
 * Uses the installed Google Chrome when available (no browser download needed),
 * otherwise Playwright's bundled Chromium (`npx playwright install chromium`).
 */
export async function launchBrowser(opts: { headless?: boolean } = {}): Promise<Browser> {
  const headless = opts.headless ?? true;
  try {
    return await chromium.launch({ channel: 'chrome', headless });
  } catch {
    return chromium.launch({ headless });
  }
}

/**
 * A visible browser with a saved profile (cookies, sign-ins) in a local,
 * gitignored folder, so an account you sign into once (e.g. Workday) stays
 * signed in for the next assisted application.
 */
export async function launchAssistContext(profileDir: string): Promise<BrowserContext> {
  const opts = { headless: false, viewport: null, args: ['--start-maximized'] };
  try {
    return await chromium.launchPersistentContext(profileDir, { ...opts, channel: 'chrome' });
  } catch {
    return chromium.launchPersistentContext(profileDir, opts);
  }
}
