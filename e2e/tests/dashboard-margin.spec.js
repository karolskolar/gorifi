// PO 2026-12-09 — the admin's cycle card says what the operator EARNS, per roastery.
//
// Default roastery (Goriffee): friends pay the 30 %-off-retail price, the operator
// buys at 35 % or 40 % off depending on the round's kilos — the card shows BOTH
// figures (`analytics.js marginAtDiscount`, basis = tier-volume lines only, so
// capsules add value but no margin) and marks the tier the kilos are in right now.
// Any other roastery (Robo): a flat 5 EUR per kg sold, 1.5 kg = 7.50 EUR.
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

test('the cycle card shows the 35 % / 40 % margin for the default roastery and 5 EUR per kg for another', async ({ page }) => {
  const name = `E2E MARGIN ${uniq}`
  const c = await admin('/api/cycles', { method: 'post', data: { name, type: 'coffee', status: 'open' } })
  expect(c.status(), 'cycle').toBe(201)
  const cycle = await c.json()
  const mk = async (data) => {
    const r = await admin('/api/products', { method: 'post', data: { cycle_id: cycle.id, ...data } })
    expect(r.status(), 'product').toBe(201)
    return r.json()
  }
  const kilo = await mk({ name: `Marza kilo ${uniq}`, purpose: 'Espresso', price_250g: 8, price_1kg: 28 })
  const caps = await mk({ name: `Marza kapsule ${uniq}`, purpose: 'Kapsule', price_20pc5g: 7 })
  const robo = await mk({ name: `Marza robo ${uniq}`, purpose: 'Filter', price_250g: 12, roastery: `Robo ${uniq}` })

  const f = await admin('/api/friends', { method: 'post', data: { name: `Marza ${uniq}`, phone: '0900 200 300' } })
  expect(f.status(), 'friend').toBe(201)
  const friend = await f.json()
  const friendAuth = { 'X-Friends-Password': FRIENDS_PASSWORD }
  const save = async (items) => {
    const put = await ctx.put(`/api/orders/cycle/${cycle.id}/friend/${friend.id}`, { headers: friendAuth, data: { items }, timeout: TIMEOUT })
    expect(put.status(), 'cart').toBe(200)
    const sub = await ctx.post(`/api/orders/cycle/${cycle.id}/friend/${friend.id}/submit`, { headers: friendAuth, data: {}, timeout: TIMEOUT })
    expect(sub.status(), 'submit').toBe(200)
  }
  const breakdown = async () => {
    const rows = await (await admin('/api/cycles')).json()
    return rows.find((r) => r.id === cycle.id).roastery_breakdown
  }

  // 26 kg at 28 EUR = 728 EUR of tier volume (+ 14 EUR of capsules, no margin), 1.5 kg of the other roastery.
  await save([
    { product_id: kilo.id, variant: '1kg', quantity: 26 },
    { product_id: caps.id, variant: '20pc5g', quantity: 2 },
    { product_id: robo.id, variant: '250g', quantity: 6 },
  ])
  let [main, other] = await breakdown()
  expect(main.total_kg).toBe(26)
  expect(main.total_value, 'capsules are in the value').toBe(742)
  expect(main.margins, 'but not in the margin basis; 35 % is the reached tier').toEqual([
    { label: '35%', amount: 52, reached: true },
    { label: '40%', amount: 104, reached: false },
  ])
  expect(other.name).toBe(`Robo ${uniq}`)
  expect(other.margins).toEqual([{ label: null, amount: 7.5, reached: true }])

  await page.addInitScript((t) => localStorage.setItem('adminToken', t), adminToken)
  await page.goto('/admin/dashboard')
  const card = page.locator('.cursor-pointer', { has: page.getByRole('heading', { name, exact: true }) })
  const margins = card.getByTestId('roastery-margin')
  await expect(margins).toHaveCount(2)
  await expect(margins.nth(0)).toHaveText(/marža\s*35%: 52\.00 €\s*\/\s*40%: 104\.00 €/)
  await expect(margins.nth(0).locator('.font-semibold')).toHaveText('35%: 52.00 €')
  await expect(margins.nth(1)).toHaveText(/marža\s*7\.50 €/)

  // More kilos move the figures: 50 kg reaches the 40 % tier, below 25 kg neither is reached.
  await save([{ product_id: kilo.id, variant: '1kg', quantity: 50 }])
  ;[main] = await breakdown()
  expect(main.margins).toEqual([
    { label: '35%', amount: 100, reached: false },
    { label: '40%', amount: 200, reached: true },
  ])
  await save([{ product_id: kilo.id, variant: '1kg', quantity: 7 }])
  ;[main] = await breakdown()
  expect(main.margins).toEqual([
    { label: '35%', amount: 14, reached: false },
    { label: '40%', amount: 28, reached: false },
  ])
})
