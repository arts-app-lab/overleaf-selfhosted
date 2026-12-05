/*
 * Overleaf mobile shim.
 *
 * Injected into the Community Edition image by custom/mobile/apply.sh and
 * loaded after the app bundle. Three jobs, all guarded so a page without an
 * editor (login, dashboard, admin) does nothing:
 *
 *   1. soft-keyboard handling via visualViewport (iOS/Android)
 *   2. a floating Compile button that mirrors the real one
 *   3. swipe / button full-screen PDF reader
 *
 * Nothing here caches, uploads or reads project content.
 */
;(function () {
  'use strict'
  if (window.__overleafMobile) return
  window.__overleafMobile = true

  var root = document.documentElement
  root.dataset.olm = '1'

  function $(sel) { return document.querySelector(sel) }

  var PDF_SELECTORS = [
    '.ide-redesign-pdf-container',
    '.pdfjs-viewer',
    '.pdf-viewer'
  ]
  var EDITOR_SELECTORS = [
    '.ide-redesign-editor-container',
    '.ide-react-editor-panel',
    '.cm-editor'
  ]

  function firstMatch(list) {
    for (var i = 0; i < list.length; i++) {
      var el = $(list[i])
      if (el) return el
    }
    return null
  }

  // ---- 1. soft keyboard ------------------------------------------------
  var vv = window.visualViewport

  function onViewportChange() {
    if (!vv) return
    var height = Math.round(vv.height)
    root.style.setProperty('--olm-vvh', height + 'px')
    var keyboardOpen = window.innerHeight - height > 120
    root.classList.toggle('olm-keyboard', keyboardOpen)
  }

  function keepFieldVisible() {
    var el = document.activeElement
    if (!el) return
    var tag = el.tagName
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return
    if (el.type === 'checkbox' || el.type === 'radio') return
    setTimeout(function () {
      try { el.scrollIntoView({ block: 'center', inline: 'nearest' }) } catch (e) {}
    }, 260)
  }

  if (vv) {
    vv.addEventListener('resize', onViewportChange)
    vv.addEventListener('scroll', onViewportChange)
    onViewportChange()
  }
  document.addEventListener('focusin', keepFieldVisible)
  document.addEventListener('touchstart', keepFieldVisible, { passive: true })

  // ---- 2. floating Compile button --------------------------------------
  var COMPILE_TEXT = /^(re)?compile$/i

  function findCompileButton() {
    var buttons = document.querySelectorAll('button, a.btn')
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i]
      if (b.classList.contains('olm-fab')) continue
      var label = (b.getAttribute('aria-label') || b.textContent || '').trim()
      if (COMPILE_TEXT.test(label) || /^compile\b/i.test(label)) return b
    }
    return null
  }

  var compileFab = null

  function syncCompileFab() {
    var real = findCompileButton()
    if (!real) {
      if (compileFab) { compileFab.remove(); compileFab = null }
      return
    }
    if (!compileFab) {
      compileFab = document.createElement('button')
      compileFab.type = 'button'
      compileFab.className = 'olm-fab olm-fab-compile'
      compileFab.textContent = 'Compile'
      compileFab.setAttribute('aria-label', 'Compile')
      document.body.appendChild(compileFab)
    }
    compileFab.onclick = function () {
      var target = findCompileButton()
      if (target) target.click()
    }
  }

  // ---- 3. full-screen PDF ---------------------------------------------
  var pdfFab = null

  function pdfOpen() { return root.classList.contains('olm-pdf-fullscreen') }

  function openPdf() {
    if (!firstMatch(PDF_SELECTORS)) return
    root.classList.add('olm-pdf-fullscreen')
    syncPdfFab()
  }

  function closePdf() {
    root.classList.remove('olm-pdf-fullscreen')
    syncPdfFab()
  }

  function togglePdf() { pdfOpen() ? closePdf() : openPdf() }

  function syncPdfFab() {
    if (!firstMatch(PDF_SELECTORS)) {
      if (pdfFab) { pdfFab.remove(); pdfFab = null }
      return
    }
    if (!pdfFab) {
      pdfFab = document.createElement('button')
      pdfFab.type = 'button'
      pdfFab.className = 'olm-fab olm-fab-pdf'
      pdfFab.setAttribute('aria-label', 'Show or hide the PDF')
      document.body.appendChild(pdfFab)
      pdfFab.onclick = togglePdf
    }
    pdfFab.textContent = pdfOpen() ? 'Editor' : 'PDF'
  }

  // ---- swipe between editor and PDF -----------------------------------
  var startX = 0, startY = 0, startedAt = 0, tracking = false

  document.addEventListener('touchstart', function (e) {
    if (e.touches.length !== 1) return
    tracking = true
    startX = e.touches[0].clientX
    startY = e.touches[0].clientY
    startedAt = Date.now()
  }, { passive: true })

  document.addEventListener('touchend', function (e) {
    if (!tracking) return
    tracking = false
    var t = e.changedTouches[0]
    var dx = t.clientX - startX
    var dy = t.clientY - startY
    if (Date.now() - startedAt > 600) return      // a slow drag, not a swipe
    if (Math.abs(dx) < 70 || Math.abs(dy) > 60) return
    var target = e.target
    if (target && target.closest &&
        target.closest('.cm-editor, .CodeMirror, input, textarea, select')) return
    if (pdfOpen()) {
      if (dx > 0) closePdf()
    } else if (dx < 0 && firstMatch(EDITOR_SELECTORS)) {
      openPdf()
    }
  }, { passive: true })

  // ---- 5. enforce stacked panes ---------------------------------------
  // react-resizable-panels writes each pane's size into an inline style, so
  // the stylesheet alone loses on specificity in some builds. Setting the same
  // properties on the elements themselves always wins.
  var PHONE_QUERIES = '(max-width: 1024px), (pointer: coarse) and (max-width: 1200px)'

  function phoneLike() {
    return window.matchMedia(PHONE_QUERIES).matches
  }

  // Geometry, not class names: find horizontal flex rows whose children are
  // real panes, and stack them. Works for [data-panel] (react-resizable-panels)
  // and for .ide-react-panel (the default IDE), and survives an upgrade that
  // renames either.
  function stackByGeometry() {
    var nodes = document.querySelectorAll('div')
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i]
      var cs = window.getComputedStyle(el)
      if (cs.display !== 'flex' || cs.flexDirection !== 'row') continue
      if (el.offsetHeight < 300) continue
      var kids = el.children
      if (kids.length < 2 || kids.length > 5) continue
      var panes = []
      for (var j = 0; j < kids.length; j++) {
        var k = kids[j]
        // ignore anything the stylesheet already hid (the resize handle is
        // display:none by then, and a 8px element is not a pane)
        if (window.getComputedStyle(k).display === 'none') continue
        if (k.offsetWidth < 8 || k.offsetHeight < 8) continue
        panes.push(k)
      }
      if (panes.length < 2) continue
      el.style.flexDirection = 'column'
      el.style.height = 'auto'
      el.style.overflowY = 'auto'
      for (var m = 0; m < panes.length; m++) {
        panes[m].style.flex = '0 0 auto'
        panes[m].style.width = '100%'
        panes[m].style.maxWidth = '100%'
        panes[m].style.minHeight = '55vh'
      }
    }
  }

  function stackPanes() {
    if (!phoneLike()) return
    stackByGeometry()
    var groups = document.querySelectorAll('[data-panel-group], .ide-react-panel, .ide-panel-group')
    for (var i = 0; i < groups.length; i++) {
      groups[i].style.flexDirection = 'column'
    }
    var panels = document.querySelectorAll('[data-panel]')
    for (var j = 0; j < panels.length; j++) {
      panels[j].style.flex = '0 0 auto'
      panels[j].style.width = '100%'
      panels[j].style.maxWidth = '100%'
      panels[j].style.minHeight = '60vh'
    }
    var handles = document.querySelectorAll(
      '[data-panel-resize-handle-id], [class*="resize-handle"], .horizontal-resize-handle'
    )
    for (var k = 0; k < handles.length; k++) {
      handles[k].style.display = 'none'
    }
  }

  // ---- wiring ----------------------------------------------------------
  var pending = null
  function scheduleSync() {
    if (pending) return
    pending = setTimeout(function () {
      pending = null
      stackPanes()
      syncCompileFab()
      syncPdfFab()
    }, 400)
  }

  function start() {
    stackPanes()
    scheduleSync()
    // React mounts the editor after the first paint; run again as it settles
    setTimeout(stackPanes, 1200)
    setTimeout(stackPanes, 3000)
    window.addEventListener('resize', function () { setTimeout(stackPanes, 200) })
    if (!document.body) return
    new MutationObserver(scheduleSync).observe(document.body, {
      childList: true,
      subtree: true
    })
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start)
  } else {
    start()
  }

  // ---- 4. PWA (needs a secure context: https or localhost) -------------
  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/olm-sw.js', { scope: '/' }).catch(function () {})
    })
  }
})()
