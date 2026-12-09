// PO 2026-12-09 — ticking „Zaplatené" on an order row keeps the admin where they are.
//
// `togglePaid()` used to call `loadAll()`, which raises `loading` and swaps the whole
// page for „Načítavam..." — so every tick threw the admin back to the top of a long
// list. It now re-reads the order rows only (`reloadOrders()`), and this pins it: the
// page stays scrolled, the placeholder never renders, and the write really landed.
import { test, expect, request as playwrightRequest } from '@playwright/test'
import { ADMIN_PASSWORD, FRIENDS_PASSWORD } from '../fixtures.js'
import { makeAdmin, loginAdmin } from '../helpers/admin.js'

const TIMEOUT = 20_000
const uniq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`

let ctx = null
let adminToken = ''
const admin = makeAdmin({
  ctx: () => ctx,
  token: () => adminToken,
  adopt: (t) => { adminToken = t },
  timeout: TIMEOUT,
})

test.beforeAll(async ({ baseURL }) => {
  ctx = await playwrightRequest.newContext({ baseURL })
  adminToken = await loginAdmin(ctx, { password: ADMIN_PASSWORD })
})
test.afterAll(async () => { await ctx?.dispose() })

test('ticking „Zaplatené" re-reads the rows without the page placeholder or a scroll jump', async ({ page }) => {
  const c = await admin('/api/cycles', { method: 'post', data: { name: `E2E PAID SCROLL ${uniq}`, type: 'coffee', status: 'open' } })
  expect(c.status(), 'cycle').toBe(201)
  const cycle = await c.json()
  const p = await admin('/api/products', { method: 'post', data: { cycle_id: cycle.id, name: `Scroll kava ${uniq}`, purpose: 'Filter', price_250g: 10 } })
  expect(p.status(), 'product').toBe(201)
  const product = await p.json()

  const friendAuth = { 'X-Friends-Password': FRIENDS_PASSWORD }
  const orders = []
  for (let i = 0; i < 4; i++) {
    const f = await admin('/api/friends', { method: 'post', data: { name: `Scroll ${uniq} ${i}`, phone: `0900 100 10${i}` } })
    expect(f.status(), 'friend').toBe(201)
    const friend = await f.json()
    const put = await ctx.put(`/api/orders/cycle/${cycle.id}/friend/${friend.id}`, {
      headers: friendAuth, data: { items: [{ product_id: product.id, variant: '250g', quantity: 1 }] }, timeout: TIMEOUT,
    })
    expect(put.status(), 'cart').toBe(200)
    const sub = await ctx.post(`/api/orders/cycle/${cycle.id}/friend/${friend.id}/submit`, { headers: friendAuth, data: {}, timeout: TIMEOUT })
    expect(sub.status(), 'submit').toBe(200)
    orders.push((await sub.json()).order)
  }

  // The browser adopts the file's token (UI + API admin tests share one session).
  await page.addInitScript((t) => localStorage.setItem('adminToken', t), adminToken)
  await page.setViewportSize({ width: 1280, height: 420 })
  await page.goto(`/admin/cycle/${cycle.id}`)
  await page.getByRole('tab', { name: 'Objednávky', exact: true }).click()

  const ticks = page.getByTestId('order-paid')
  await expect(ticks).toHaveCount(4)
  const last = ticks.last()
  await last.scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const before = await page.evaluate(() => window.scrollY)
  expect(before, 'non-vacuity: the page really is scrolled').toBeGreaterThan(50)

  // The placeholder is the old defect's signature: record whether it EVER renders.
  await page.evaluate(() => {
    window.__sawLoading = false
    new MutationObserver(() => {
      if (document.body.innerText.includes('Načítavam...')) window.__sawLoading = true
    }).observe(document.body, { childList: true, subtree: true, characterData: true })
  })

  await expect(last).toHaveAttribute('aria-pressed', 'false')
  await last.click()
  await expect(last).toHaveAttribute('aria-pressed', 'true')

  expect(await page.evaluate(() => window.__sawLoading), 'the page was never swapped for the placeholder').toBe(false)
  expect(await page.evaluate(() => window.scrollY), 'the scroll position survived the tick').toBe(before)

  // …and the write landed: exactly one order of the four is paid on the server.
  const rows = await (await admin(`/api/orders/cycle/${cycle.id}`)).json()
  expect(rows.filter((r) => orders.some((o) => o.id === r.id) && r.paid).length).toBe(1)
})
