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

test('primary controls meet the 44px touch target', async ({ page }) => {
  await page.goto('/studio.html');
  for (const selector of ['#generate', '#qualityMode', '#fastMode', '#checkConnection', '.mobile-dock a', '.duration-picks button', '.random-toggle']) {
    const box = await page.locator(selector).first().boundingBox();
    expect(box, selector).not.toBeNull();
    expect(box?.height ?? 0, selector).toBeGreaterThanOrEqual(43.5);
  }
});

test('the dock steps aside while a field has the keyboard', async ({ page }) => {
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
