# Mobile E2E in CI

`pnpm exec playwright test` runs locally today: five emulated viewports
(360×740, 390×844, 412×915, 768×1024, 844×390 landscape) against
`scripts/serve-public.mjs` with every `/api/**` call stubbed.

The GitHub Actions workflow is not committed because the current CLI token
lacks the `workflow` scope:

```
refusing to allow a Personal Access Token to create or update workflow
`.github/workflows/mobile-e2e.yml` without `workflow` scope
```

To enable it, either grant the scope once:

```
gh auth refresh -h github.com -s workflow
```

and copy the YAML below to `.github/workflows/mobile-e2e.yml`, or add the file
through the GitHub web UI.

```yaml
name: JoshBox mobile layout

on:
  pull_request:
    paths:
      - 'public/**'
      - 'tests/mobile/**'
      - 'scripts/serve-public.mjs'
      - 'playwright.config.ts'
      - 'package.json'
      - '.github/workflows/mobile-e2e.yml'
  workflow_dispatch:

jobs:
  mobile:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 11.25.0
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
          cache: pnpm
      - name: Install dependencies
        run: pnpm install --frozen-lockfile
      - name: Install Chromium
        run: pnpm exec playwright install --with-deps chromium
      - name: Mobile viewport regression tests
        run: pnpm exec playwright test
      - uses: actions/upload-artifact@v4
        if: failure()
        with:
          name: playwright-report
          path: playwright-report/
          retention-days: 7
```

Until then the suite is still a working regression net locally and can be added
to any existing runner with the same three commands.
