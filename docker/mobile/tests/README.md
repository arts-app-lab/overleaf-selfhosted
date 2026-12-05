# Mobile layer UI tests

Real geometry from a real browser, at the three viewports that actually broke it: a phone (390×844),
a phone in landscape (844×390 — 844 CSS px wide, which the first `max-width: 768px` version never
matched), and a desktop (1440×900).

Fixtures reproduce the markup of both editors shipped in 6.1.2 — the default `ide-react` one and the
`[data-panel]` redesign — with the host rules from the served bundle, including the inline pane sizes
that defeated the first attempt. `overleaf-mobile.css` and `overleaf-mobile.js` are loaded from the
real files, so the tests exercise the shim too.

```sh
bun add -d playwright
bunx playwright install chromium
bun run test:mobile-ui          # screenshots in docker/mobile/tests/out/
```

Checks per viewport: panes stacked on phones (both editors, both orientations) and side by side on
desktop, drag handle hidden on touch, floating **Compile** present only on phones, inputs 16px so
iOS does not zoom on focus, modals no wider than the viewport.

## In CI

`playwright` is not a dependency of this repo (adding it would churn `bun.lock`), so the test installs
it on the fly. Wire it as a job of its own — the bot token cannot edit workflow files, so this goes in
by hand:

```yaml
  mobile-ui:
    name: Mobile layer (Playwright UI)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
        with: {bun-version: 1.4.4}
      - run: bun add -d playwright
      - run: bunx playwright install --with-deps chromium
      - run: bun run test:mobile-ui
      - uses: actions/upload-artifact@v7
        if: always()
        with:
          name: mobile-ui-screenshots
          path: docker/mobile/tests/out/
          if-no-files-found: ignore
```
