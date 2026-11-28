import { defineConfig } from '@playwright/test';

// Emulated viewports, not real devices. Real iPhone/Android confirmations are
// listed as remaining work in the PR; these tests are the regression net.
const port=process.env.JOSHBOX_E2E_PORT||'4173';
const baseURL='http://127.0.0.1:'+port;
const viewports = [
  { name: 'desktop-1280', width: 1280, height: 800 },
  { name: 'iphone-se-320', width: 320, height: 568 },
  { name: 'android-360', width: 360, height: 740 },
  { name: 'iphone-390', width: 390, height: 844 },
  { name: 'android-412', width: 412, height: 915 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'landscape-740x360', width: 740, height: 360 },
  { name: 'landscape-844x390', width: 844, height: 390 },
];

export default defineConfig({
  testDir: './tests/mobile',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [['github'], ['list']] : [['list']],
  use: {
    baseURL,
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node scripts/serve-public.mjs',
    url: baseURL+'/studio.html',
    env: {PORT: port},
    reuseExistingServer: false,
    timeout: 30000,
  },
  projects: viewports.map(({ name, width, height }) => ({
    name,
    use: { viewport: { width, height } },
  })),
});
