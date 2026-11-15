import { test, expect, type Page } from '@playwright/test';

// Every network call is stubbed: these tests exercise layout and behaviour, not
// a GPU. Real generation is verified separately against a running backend.
const stub = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

async function stubApi(page: Page) {
  await page.route('**/api/studio', route => route.fulfill(stub({
    characters: [],
    jobs: [],
    connection: { configured: false, imageReady: false, videoReady: false, video: { ready: false, fast: false, quality: false, h3: false } },
  })));
  await page.route('**/api/connection**', route => route.fulfill(stub({ connected: false, error: 'GPU is offline in this test.' })));
  await page.route('**/api/video/connection**', route => route.fulfill(stub({ connected: false })));
  await page.route('**/api/instances**', route => route.fulfill(stub({ provider: 'gcp', configured: false, name: 'Google Cloud', status: 'unconfigured', hourlyUsd: null })));
  await page.route('**/api/media/**', route => route.fulfill({ status: 404, contentType: 'text/plain', body: 'no media' }));
}

async function stubInstanceState(page: Page, payload: Record<string, unknown>) {
  await page.unroute('**/api/instances**');
  await page.route('**/api/instances**', route => route.fulfill(stub(payload)));
}

async function openWithProvider(page: Page, provider: 'default' | 'gcp' | 'vast') {
  await page.addInitScript(value => {
    try { localStorage.setItem('joshbox-provider', value); } catch {}
  }, provider);
  await page.goto('/studio.html');
}

const viewportOf = (testInfo: { project: { use: { viewport?: { width: number; height: number } | null } } }) =>
  testInfo.project.use.viewport ?? { width: 390, height: 844 };

test.beforeEach(async ({ page }) => { await stubApi(page); });

test('studio renders from local compiled CSS with no third-party requests', async ({ page }) => {
  const external: string[] = [];
  page.on('request', request => {
    const url = request.url();
    if (!url.startsWith('http://127.0.0.1:4173')) external.push(url);
  });
  await page.goto('/studio.html');
  await expect(page.locator('.app-wrap')).toBeVisible();
  expect(external).toEqual([]);
  // Proves Tailwind utilities came from the committed stylesheet, not a CDN.
  const maxWidth = await page.locator('.app-wrap').evaluate(el => getComputedStyle(el).maxWidth);
  expect(maxWidth).not.toBe('none');
  const head = await page.locator('head').innerHTML();
  expect(head).toContain('interactive-widget=resizes-content');
  await expect(page.locator('#abandon')).toBeHidden();
});

test('no horizontal overflow at rest or after scrolling to the end', async ({ page }) => {
  await page.goto('/studio.html');
  const atRest = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(atRest.scroll).toBeLessThanOrEqual(atRest.inner + 1);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(50);
  const scrolled = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(scrolled.scroll).toBeLessThanOrEqual(scrolled.inner + 1);
});

test('thumb navigation exists wherever the layout is single-column', async ({ page }, testInfo) => {
  const { width } = viewportOf(testInfo);
  await page.goto('/studio.html');
  const dock = page.locator('.mobile-dock');
  if (width < 1024) {
    await expect(dock).toBeVisible();
    const links = dock.locator('a');
    expect(await links.count()).toBe(3);
    for (let index = 0; index < 3; index += 1) await expect(links.nth(index)).toBeVisible();
    const box = await links.first().boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
  } else {
    await expect(dock).toBeHidden();
  }
});

test('form fields use 16px type so iOS does not zoom and stay zoomed', async ({ page }, testInfo) => {
  const { width } = viewportOf(testInfo);
  // iOS zooms on focus below 16px; the rule is scoped to phone widths.
  test.skip(width > 640, 'phone-width rule');
  await page.goto('/studio.html');
  for (const selector of ['#positivePrompt', '#builderSubject', '#builderSetting', '#provider', '#seed']) {
    const size = await page.locator(selector).evaluate(el => Number.parseFloat(getComputedStyle(el).fontSize));
    expect(size, selector).toBeGreaterThanOrEqual(16);
  }
});

test('primary controls meet the 44px touch target', async ({ page }, testInfo) => {
  const { width } = viewportOf(testInfo);
  await page.goto('/studio.html');
  const selectors = ['#generate', '#qualityMode', '#fastMode', '#checkConnection', '.duration-picks button', '.random-toggle'];
  if (width < 1024) selectors.push('.mobile-dock a');
  for (const selector of selectors) {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, selector).not.toBeNull();
    expect(box?.height ?? 0, selector).toBeGreaterThanOrEqual(43.5);
  }
});

test('the dock steps aside while a field has the keyboard', async ({ page }, testInfo) => {
  test.skip(viewportOf(testInfo).width >= 1024, 'desktop has no dock');
  await page.goto('/studio.html');
  const dock = page.locator('.mobile-dock');
  await page.locator('#positivePrompt').focus();
  await expect(dock).toBeHidden();
  await page.locator('#positivePrompt').blur();
  await expect(dock).toBeVisible();
});

test('landscape keeps the empty preview from eating the fold', async ({ page }, testInfo) => {
  const { width, height } = viewportOf(testInfo);
  test.skip(width < height, 'portrait viewport');
  test.skip(width >= 1024, 'desktop layout keeps a larger preview');
  await page.goto('/studio.html');
  const box = await page.locator('#emptyPreview').boundingBox();
  expect(box?.height ?? 0).toBeLessThanOrEqual(200);
});

test('headings are not clipped at this width', async ({ page }) => {
  await page.goto('/studio.html');
  for (const selector of ['.panel-title h2', 'h1']) {
    const clipped = await page.locator(selector).first().evaluate(el => el.scrollWidth > el.clientWidth + 1);
    expect(clipped, selector).toBe(false);
  }
});

// The server is the source of truth for what the buttons may do. These stubs
// mirror the payloads GET /api/instances actually returns for the live VM.
test('unmanaged provider keeps Start, Stop and Check disabled', async ({ page }) => {
  await openWithProvider(page, 'default');
  await expect(page.locator('#instanceStatus')).toHaveText('Select a managed GPU');
  await expect(page.locator('#startInstance')).toBeDisabled();
  await expect(page.locator('#stopInstance')).toBeDisabled();
  await expect(page.locator('#refreshInstance')).toBeDisabled();
});

test('a terminated VM with a valid STOP cap enables Start only', async ({ page }) => {
  await stubInstanceState(page, {
    provider: 'gcp', configured: true, name: 'joshbox-gcp-useast4', zone: 'us-east4-a',
    machineType: 'g2-standard-16', status: 'TERMINATED', hourlyUsd: null,
    estimatedHourlyUsd: 0.72, estimatedCostUsd: 0,
    canStart: true, canStop: false, runtimeGuard: { configured: true, deadline: null },
  });
  await openWithProvider(page, 'gcp');
  await expect(page.locator('#instanceStatus')).toHaveText('TERMINATED');
  await expect(page.locator('#instanceDescription')).toContainText('joshbox-gcp-useast4');
  await expect(page.locator('#startInstance')).toBeEnabled();
  await expect(page.locator('#stopInstance')).toBeDisabled();
  await expect(page.locator('#instanceCost')).toContainText('≈$0.72/hr');
});

test('a terminated VM whose cap exceeds the Studio budget keeps Start disabled', async ({ page }) => {
  await stubInstanceState(page, {
    provider: 'gcp', configured: true, name: 'joshbox-gcp-useast4', status: 'TERMINATED',
    canStart: false, canStop: false, runtimeGuard: { configured: false, deadline: null },
    startBlockedReason: 'Set a recurring Compute Engine STOP limit of 90 minutes or less before starting from Studio.',
  });
  await openWithProvider(page, 'gcp');
  await expect(page.locator('#startInstance')).toBeDisabled();
  await expect(page.locator('#stopInstance')).toBeDisabled();
  await expect(page.locator('#instanceCost')).toContainText('recurring Compute Engine STOP limit');
});

test('a running VM enables Stop and shows the Cloud shutdown deadline', async ({ page }) => {
  await stubInstanceState(page, {
    provider: 'gcp', configured: true, name: 'joshbox-gcp-useast4', status: 'RUNNING',
    estimatedHourlyUsd: 0.72, estimatedCostUsd: 0.14, elapsedMinutes: 12,
    canStart: false, canStop: true,
    runtimeGuard: { configured: true, deadline: '2026-11-15T02:00:00.000Z' },
    autoStopAt: '2026-11-15T01:30:00.000Z',
  });
  await openWithProvider(page, 'gcp');
  await expect(page.locator('#instanceStatus')).toHaveText('RUNNING');
  await expect(page.locator('#startInstance')).toBeDisabled();
  await expect(page.locator('#stopInstance')).toBeEnabled();
  await expect(page.locator('#instanceCost')).toContainText('Google Cloud shutdown');
});
