/*
 * UI tests for the mobile layer.
 *
 *   bun add -d playwright && bunx playwright install chromium
 *   bun run test:mobile-ui
 *
 * They assert real geometry (boxes from the browser), not selectors: the
 * layer's job is a stacked editor on a phone and an untouched split on a
 * desktop, so that is what is measured. Screenshots land in tests/out/.
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'out')
const FIXTURES = ['editor-legacy', 'editor-redesign']

let chromium
try {
  ({ chromium } = await import('playwright'))
} catch {
  console.error('playwright is required: bun add -d playwright && bunx playwright install chromium')
  process.exit(2)
}

const failures = []
function check(ok, what) {
  if (!ok) failures.push(what)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
}

const VIEWPORTS = {
  phone: { width: 390, height: 844, isMobile: true, hasTouch: true },
  landscape: { width: 844, height: 390, isMobile: true, hasTouch: true },
  desktop: { width: 1440, height: 900 }
}

await mkdir(OUT, { recursive: true })
const browser = await chromium.launch()

for (const fixture of FIXTURES) {
  for (const [name, viewport] of Object.entries(VIEWPORTS)) {
    const ctx = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      isMobile: !!viewport.isMobile,
      hasTouch: !!viewport.hasTouch
    })
    const page = await ctx.newPage()
    await page.goto(pathToFileURL(join(HERE, 'fixtures', `${fixture}.html`)).href)
    // the shim stacks once the app has painted
    await page.waitForTimeout(500)
    await page.evaluate(() => window.dispatchEvent(new Event('resize')))
    await page.waitForTimeout(400)

    const editor = await page.locator('#editor-pane').boundingBox()
    const pdf = await page.locator('#pdf-pane').boundingBox()
    const label = `${fixture}/${name}`

    check(!!editor && !!pdf, `${label}: both panes render`)
    if (editor && pdf) {
      if (name === 'desktop') {
        check(pdf.x >= editor.x + editor.width - 8, `${label}: panes stay side by side`)
        check(Math.abs(pdf.y - editor.y) < 8, `${label}: panes share a row`)
      } else {
        check(pdf.y >= editor.y + editor.height - 8, `${label}: PDF is stacked under the editor`)
        check(editor.width >= viewport.width * 0.85, `${label}: editor gets the full width`)
      }
    }

    const handle = await page.locator('.horizontal-resize-handle').first()
    const handleShown = (await handle.count()) ? await handle.isVisible() : false
    check(handleShown === (name === 'desktop'), `${label}: drag handle ${name === 'desktop' ? 'kept' : 'hidden'}`)

    const fab = page.locator('.olm-fab-compile')
    const fabShown = (await fab.count()) ? await fab.isVisible() : false
    check(fabShown === (name !== 'desktop'), `${label}: floating Compile ${name === 'desktop' ? 'absent' : 'present'}`)

    if (name !== 'desktop') {
      const compile = await page.locator('.olm-fab-compile').boundingBox()
      const pdfFab = await page.locator('.olm-fab-pdf').boundingBox()
      if (compile && pdfFab) {
        const overlap = !(pdfFab.y + pdfFab.height <= compile.y + 1)
        check(!overlap, `${label}: PDF and Compile buttons do not overlap`)
      }
    }

    if (name !== 'desktop' && (await page.locator('#m-input').count())) {
      const small = await page.evaluate(() => {
        const nodes = document.querySelectorAll('#m-input, #m-textarea, .toolbar button')
        return Array.from(nodes).map((n) => parseFloat(getComputedStyle(n).fontSize))
      })
      check(small.every((px) => px >= 12), `${label}: text is not shrink-wrapped`)
      const input = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('#m-input')).fontSize))
      check(input >= 16, `${label}: inputs are 16px (no iOS zoom on focus)`)

      const dialog = await page.evaluate(() => {
        const d = document.querySelector('.modal-dialog')
        d.parentElement.style.display = 'block'
        const r = d.getBoundingClientRect()
        const w = r.width
        d.parentElement.style.display = 'none'
        return w
      })
      check(dialog <= viewport.width + 1, `${label}: modals fit the viewport (${dialog}px)`)
    }

    await page.screenshot({ path: join(OUT, `${fixture}-${name}.png`), fullPage: false })
    await ctx.close()
  }
}

await browser.close()

if (failures.length) {
  console.error(`\n${failures.length} failing check(s):\n - ${failures.join('\n - ')}`)
  process.exit(1)
}
console.log('\nmobile layer: all UI checks passed')
