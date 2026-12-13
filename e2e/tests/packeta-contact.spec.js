import { test, expect, request as playwrightRequest } from '@playwright/test'
import { ADMIN_PASSWORD, FRIENDS_PASSWORD } from '../fixtures.js'
import { makeAdmin } from '../helpers/admin.js'
import { gotoCycle as portalGotoCycle } from '../helpers/portal.js'

// The Packeta parcel's CONTACT (PO 2026-12-13, docs/learnings/01-early-features.md
// §Packeta contact).
//
// Packeta needs a phone and an e-mail on every parcel. The friend's order form asked
// for the pickup point only, and the admin's board read the contact from the PROFILE —
// so a friend with an empty profile produced a parcel nobody could send. The submit now
// carries `packeta_phone` / `packeta_email`, stored on the ORDER.
//
// What this file pins:
//   §1  the submit stores the contact; bad shapes are 400 and write nothing; absent
//       keys leave a stored contact alone (an older client);
//   §2  the board and the label read the ORDER's contact first, the profile's second,
//       and the board says what is missing;
//   §3  the contact is published to the OWNER's Bearer session only — never to a
//       shared-password reader;
//   §4  the form: both fields required, pre-filled, and „uložiť do profilu".

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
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

let friendSeq = 0
/** `profile` = the friend's profile contact; omit a key to leave it EMPTY. */
async function makeFriend(label, profile = {}) {
  const suffix = `_${uniq}${++friendSeq}`
  const username = `pk_${String(label).toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 30 - suffix.length) + suffix
  const name = `PK ${label} ${uniq}`
  const created = await admin('/api/friends', { method: 'post', data: { name, ...profile } })
  expect(created.status(), 'friend create').toBe(201)
  const row = await created.json()
  expect((await admin(`/api/friends/${row.id}/admin-username`, { method: 'put', data: { username } })).status()).toBe(200)
  expect((await admin(`/api/friends/${row.id}/reset-password`, { method: 'put', data: { password: 'initPass1' } })).status()).toBe(200)
  const auth = await ctx.post('/api/friends/auth', { data: { username, password: 'initPass1' }, timeout: TIMEOUT })
  expect(auth.status(), 'friend login').toBe(200)
  const body = await auth.json()
  const changed = await ctx.put(`/api/friends/${row.id}/change-password`, {
    headers: { Authorization: `Bearer ${body.token}` },
    data: { currentPassword: 'initPass1', newPassword: 'ownPass12' },
    timeout: TIMEOUT,
  })
  expect(changed.status(), 'forced change').toBe(200)
  const token = (await changed.json()).token || body.token
  return { id: row.id, name, token, auth: { Authorization: `Bearer ${token}` } }
}

async function seedCart(friend) {
  const put = await ctx.put(`/api/orders/cycle/${fx.cycle.id}/friend/${friend.id}`, {
    headers: friend.auth, data: { items: [{ product_id: fx.product.id, variant: '250g', quantity: 1 }] }, timeout: TIMEOUT,
  })
  expect(put.status(), 'cart PUT').toBe(200)
}

const POINT = 'Z-BOX Hlavná 15, Bratislava'
async function submitParcel(friend, extra = {}) {
  await seedCart(friend)
  return ctx.post(`/api/orders/cycle/${fx.cycle.id}/friend/${friend.id}/submit`, {
    headers: friend.auth, data: { use_parcel_delivery: true, packeta_address: POINT, ...extra }, timeout: TIMEOUT,
  })
}

async function ownOrder(friend, headers = friend.auth) {
  const res = await ctx.get(`/api/orders/cycle/${fx.cycle.id}/friend/${friend.id}`, { headers, timeout: TIMEOUT })
  expect(res.status(), 'order GET').toBe(200)
  return res.json()
}

async function partyOf(friendId) {
  const res = await admin(`/api/cycles/${fx.cycle.id}/distribution`)
  expect(res.status(), 'distribution').toBe(200)
  const party = (await res.json()).distribution.find((p) => p.kind === 'friend' && p.id === friendId)
  expect(party, `non-vacuity: friend ${friendId} is on the board`).toBeTruthy()
  return party
}

const fx = {}

test.beforeAll(async () => {
  ctx = await playwrightRequest.newContext({ baseURL: BASE_URL })
  const login = await ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD }, timeout: TIMEOUT })
  expect(login.status(), 'admin login').toBe(200)
  adminToken = (await login.json()).token

  const cycle = await admin('/api/cycles', { method: 'post', data: { name: `E2E PK ${uniq}`, type: 'coffee', status: 'open' } })
  expect(cycle.status(), 'cycle create').toBe(201)
  fx.cycle = await cycle.json()
  expect((await admin(`/api/cycles/${fx.cycle.id}`, { method: 'patch', data: { parcel_enabled: true, parcel_fee: 3 } })).status()).toBe(200)
  const product = await admin('/api/products', {
    method: 'post',
    data: { cycle_id: fx.cycle.id, name: `PK Kava ${uniq}`, purpose: 'Espresso', roast_type: 'Svetlé', price_250g: 10, price_1kg: 30 },
  })
  expect(product.status(), 'product create').toBe(201)
  fx.product = await product.json()

  fx.bare = await makeFriend('Bare')                                    // an EMPTY profile
  fx.full = await makeFriend('Full', { phone: '0905 111 111', email: `full.${uniq}@example.sk` })
  fx.silent = await makeFriend('Silent')                                 // empty profile, submits no contact
})

test.afterAll(async () => { await ctx?.dispose() })
test.describe.configure({ mode: 'serial' })

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§1 the submit', () => {
  test('bad shapes are 400 and the order stays a draft', async () => {
    const bad = [
      { packeta_phone: 5 }, { packeta_phone: ['0905'] }, { packeta_phone: 'x'.repeat(33) },
      { packeta_email: 5 }, { packeta_email: {} }, { packeta_email: 'not-an-email' },
      { packeta_email: `${'a'.repeat(160)}@example.sk` },
    ]
    for (const extra of bad) {
      const res = await submitParcel(fx.bare, extra)
      expect(res.status(), JSON.stringify(extra).slice(0, 50)).toBe(400)
      expect((await res.json()).field).toMatch(/^packeta_(phone|email)$/)
    }
    const { order } = await ownOrder(fx.bare)
    expect(order.status).toBe('draft')
    expect(order.packeta_address ?? null).toBeNull()
  })

  test('the contact is stored on the ORDER, trimmed', async () => {
    const res = await submitParcel(fx.bare, { packeta_phone: '  0911 222 333 ', packeta_email: ` bare.${uniq}@example.sk ` })
    expect(res.status()).toBe(200)
    const { order } = await ownOrder(fx.bare)
    expect(order).toMatchObject({
      status: 'submitted', packeta_address: POINT, packeta_phone: '0911 222 333', packeta_email: `bare.${uniq}@example.sk`,
    })
  })

  test('a re-submit WITHOUT the keys (an older client) leaves the stored contact alone', async () => {
    expect((await submitParcel(fx.bare)).status()).toBe(200)
    expect((await submitParcel(fx.bare, { packeta_phone: null, packeta_email: '' })).status()).toBe(200)
    const { order } = await ownOrder(fx.bare)
    expect(order).toMatchObject({ packeta_phone: '0911 222 333', packeta_email: `bare.${uniq}@example.sk` })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§2 the board and the label', () => {
  test('the ORDER\'s contact shows for a friend whose profile is empty', async () => {
    const party = await partyOf(fx.bare.id)
    expect(party).toMatchObject({ phone: '0911 222 333', email: `bare.${uniq}@example.sk` })
    expect(party.delivery).toMatchObject({ type: 'packeta', phone: '0911 222 333' })

    const labels = (await (await admin(`/api/cycles/${fx.cycle.id}/labels`)).json()).labels
    expect(labels.find((l) => l.name === fx.bare.name)).toMatchObject({
      kind: 'packeta', phone: '0911 222 333', email: `bare.${uniq}@example.sk`, address: POINT,
    })
  })

  test('no contact on the order ⇒ the PROFILE\'s; neither ⇒ nothing, and the board says so', async ({ page }) => {
    expect((await submitParcel(fx.full)).status()).toBe(200)
    expect((await submitParcel(fx.silent)).status()).toBe(200)
    expect(await partyOf(fx.full.id)).toMatchObject({ phone: '0905 111 111', email: `full.${uniq}@example.sk` })
    const silent = await partyOf(fx.silent.id)
    expect(silent.phone ?? null).toBeNull()
    expect(silent.email ?? null).toBeNull()

    await page.addInitScript((token) => { localStorage.setItem('adminToken', token) }, adminToken)
    await page.goto(`/admin/cycle/${fx.cycle.id}/distribution`)
    await expect(page.getByTestId(`bag-contact-missing-${fx.silent.id}`)).toContainText('chýba telefón a e-mail')
    await expect(page.getByTestId(`bag-phone-${fx.bare.id}`)).toHaveText('0911 222 333')
    await expect(page.getByTestId(`bag-email-${fx.bare.id}`)).toHaveText(`bare.${uniq}@example.sk`)
    await expect(page.getByTestId(`bag-contact-missing-${fx.bare.id}`)).toHaveCount(0)
    await expect(page.getByTestId(`bag-contact-missing-${fx.full.id}`)).toHaveCount(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§3 who may read it', () => {
  test('the owner\'s Bearer session gets the contact and the profile pre-fill; the shared password gets neither', async () => {
    const mine = await ownOrder(fx.bare)
    expect(mine.order.packeta_phone).toBe('0911 222 333')
    expect(mine.friend).toMatchObject({ phone: null, email: null })
    expect((await ownOrder(fx.full)).friend).toMatchObject({ phone: '0905 111 111', email: `full.${uniq}@example.sk` })

    const shared = await ownOrder(fx.bare, { 'X-Friends-Password': FRIENDS_PASSWORD })
    expect(shared.order.packeta_address, 'non-vacuity: the same order').toBe(POINT)
    expect(Object.keys(shared.order)).not.toContain('packeta_phone')
    expect(Object.keys(shared.order)).not.toContain('packeta_email')
    expect(Object.keys(shared.friend).sort()).toEqual(['id', 'name', 'packeta_address'])
    expect(JSON.stringify(shared)).not.toContain('0911 222 333')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§4 the form', () => {
  test('both fields are required; ticked „uložiť do profilu" writes the profile', async ({ page }) => {
    const zita = await makeFriend('Zita')
    await seedCart(zita)
    await page.setViewportSize({ width: 378, height: 900 })
    await page.addInitScript((value) => {
      localStorage.clear()
      localStorage.setItem('gorifi_friend_auth', value)
    }, JSON.stringify({ friendId: zita.id, friendName: zita.name, token: zita.token, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }))

    await portalGotoCycle(page, fx.cycle.id)
    await page.locator('.app .cartbar').getByRole('button', { name: 'Odoslať' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByTestId('delivery-method-packeta').click()
    const section = dialog.getByTestId('packeta-section')
    await expect(section).toBeVisible()
    const confirm = dialog.getByRole('button', { name: 'Potvrdiť a odoslať' })

    await section.locator('#fo-packeta-address').fill(POINT)
    await expect(confirm, 'address alone is not enough').toBeDisabled()
    await section.getByTestId('packeta-phone').fill('0944 555 666')
    await expect(confirm).toBeDisabled()
    await section.getByTestId('packeta-email').fill('zita@')
    await expect(confirm, 'a malformed e-mail').toBeDisabled()
    await section.getByTestId('packeta-email').fill(`zita.${uniq}@example.sk`)
    await expect(confirm).toBeEnabled()
    // the profile is empty ⇒ the question is asked, ticked
    await expect(section.getByTestId('save-packeta-contact')).toHaveAttribute('aria-checked', 'true')

    await confirm.click()
    await expect(page.getByRole('dialog')).toContainText('Hotovo!')

    const data = await ownOrder(zita)
    expect(data.order).toMatchObject({ packeta_phone: '0944 555 666', packeta_email: `zita.${uniq}@example.sk` })
    expect(data.friend, 'saved to the profile').toMatchObject({ phone: '0944 555 666', email: `zita.${uniq}@example.sk` })
  })

  test('a filled profile pre-fills both; UNTICKED, a one-off contact stays on the order only', async ({ page }) => {
    const yana = await makeFriend('Yana', { phone: '0905 222 222', email: `yana.${uniq}@example.sk` })
    await seedCart(yana)
    await page.setViewportSize({ width: 378, height: 900 })
    await page.addInitScript((value) => {
      localStorage.clear()
      localStorage.setItem('gorifi_friend_auth', value)
    }, JSON.stringify({ friendId: yana.id, friendName: yana.name, token: yana.token, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }))

    await portalGotoCycle(page, fx.cycle.id)
    await page.locator('.app .cartbar').getByRole('button', { name: 'Odoslať' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByTestId('delivery-method-packeta').click()
    const section = dialog.getByTestId('packeta-section')
    await expect(section.getByTestId('packeta-phone')).toHaveValue('0905 222 222')
    await expect(section.getByTestId('packeta-email')).toHaveValue(`yana.${uniq}@example.sk`)
    // nothing differs from the profile ⇒ nothing to ask
    await expect(section.getByTestId('save-packeta-contact')).toHaveCount(0)

    await section.locator('#fo-packeta-address').fill(POINT)
    await section.getByTestId('packeta-phone').fill('0999 000 111')
    await section.getByTestId('save-packeta-contact').click()
    await expect(section.getByTestId('save-packeta-contact')).toHaveAttribute('aria-checked', 'false')
    await dialog.getByRole('button', { name: 'Potvrdiť a odoslať' }).click()
    await expect(page.getByRole('dialog')).toContainText('Hotovo!')

    const data = await ownOrder(yana)
    expect(data.order.packeta_phone).toBe('0999 000 111')
    expect(data.friend.phone, 'the profile keeps its own number').toBe('0905 222 222')
  })
})
