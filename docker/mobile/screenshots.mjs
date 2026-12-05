#!/usr/bin/env node
/*
 * Capture the Overleaf UI at phone and desktop widths with a real account.
 *
 *   npm i -D playwright && npx playwright install chromium
 *   BASE_URL=http://192.168.1.194 EMAIL=you@example.com PASSWORD=... \
 *     node tools/mobile-screenshots.mjs shots/
 *
 * Writes: dashboard-{phone,desktop}.png and editor-{phone,desktop}.png.
 * Credentials are read from the environment only and never logged.
 */
import { chromium } from 'playwright'
import { mkdir } from 'node:fs/promises'

const BASE = process.env.BASE_URL || 'http://192.168.1.194'
const EMAIL = process.env.EMAIL
const PASSWORD = process.env.PASSWORD
const OUT = process.argv[2] || 'shots'

if (!EMAIL || !PASSWORD) {
  console.error('EMAIL and PASSWORD are required (see the header of this file).')
  process.exit(1)
}

const VIEWPORTS = {
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  desktop: { width: 1440, height: 900 }
}

await mkdir(OUT, { recursive: true })
const browser = await chromium.launch()

async function session(kind) {
  const ctx = await browser.newContext({
    viewport: VIEWPORTS[kind],
    isMobile: !!VIEWPORTS[kind].isMobile,
    hasTouch: !!VIEWPORTS[kind].hasTouch,
    deviceScaleFactor: VIEWPORTS[kind].deviceScaleFactor || 1
  })
  const page = await ctx.newPage()
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' })
  await page.fill('input[type="email"], input[name="email"]', EMAIL)
  await page.fill('input[type="password"], input[name="password"]', PASSWORD)
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
    page.click('button[type="submit"], button:has-text("Log in")')
  ])
  return { ctx, page }
}

for (const kind of Object.keys(VIEWPORTS)) {
  const { ctx, page } = await session(kind)

  await page.goto(`${BASE}/project`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${OUT}/dashboard-${kind}.png`, fullPage: false })
  console.log(`dashboard-${kind}.png`)

  const project = page.locator('a[href^="/project/"]').first()
  if (await project.count()) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}),
      project.click()
    ])
    await page.waitForTimeout(4000) // editor and PDF both need a moment
    await page.screenshot({ path: `${OUT}/editor-${kind}.png`, fullPage: false })
    console.log(`editor-${kind}.png`)
  } else {
    console.warn(`no project on the dashboard for ${kind}, skipped the editor shot`)
  }

  await ctx.close()
}

await browser.close()
