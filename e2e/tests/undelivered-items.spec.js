import { test, expect, request as playwrightRequest } from '@playwright/test'
import { ADMIN_PASSWORD } from '../fixtures.js'
import { makeAdmin } from '../helpers/admin.js'

// Undelivered order lines (PO 2026-12-13, docs/learnings/18-undelivered-items.md).
//
// The roastery did not send a coffee. The admin takes the line — or part of its
// quantity — OUT of the order, packs the rest, and sends the money back to whoever
// had already paid. `helpers/undelivered.js` is the one home.
//
// What this file pins:
//   §1  the refusals (each one READS THE ORDER BACK): an open round, bad bodies,
//       more pieces than ordered;
//   §2  an UNPAID friend: the line leaves, the total drops, nothing is owed and no
//       ledger row is written;
//   §3  a PAID friend: a partial quantity, the refund owed, the settle's ONE ledger
//       row + the lowered `paid_amount` (balance back to zero after packing), the
//       second settle's 409, and the undo refused once the money went;
//   §4  a line taken from an already PACKED order re-prices its posted charge;
//   §5  the undo puts the quantity, the total and the charge back;
//   §6  an order with NOTHING left leaves the board and the label sheet;
//   §7  a guest sub-order: total drops, the refund is a record stamp — never a
//       ledger row;
//   §8  the two admin screens;
//   §9  „Dodám neskôr": the line stays (and so does the total), ticked + flagged, so
//       the bag packs without it; the split of a partial quantity; the refused tap;
//       „Dodané"; taking a late line as undelivered and the undo returning it LATE;
//   §10 the ORIGINAL amount paid after the line was taken: the claim's `payment` row,
//       the refund, the zero balance;
//   §11 what the PARTY is told: the `issues` block of the friend's order GET and of
//       the guest's status payload, with the money's three fates;
//   §12 …and that both screens say it.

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
async function makeFriend(label) {
  const suffix = `_${uniq}${++friendSeq}`
  const username = `ud_${String(label).toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 30 - suffix.length) + suffix
  const name = `UD ${label} ${uniq}`
  const phone = `0906 ${String(100 + friendSeq)} ${String(100 + friendSeq)}`
  const created = await admin('/api/friends', { method: 'post', data: { name, phone } })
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

async function addProduct(cycleId, label, price250) {
  const res = await admin('/api/products', {
    method: 'post',
    data: { cycle_id: cycleId, name: `UD ${label} ${uniq}`, purpose: 'Espresso', roast_type: 'Svetlé', price_250g: price250, price_1kg: price250 * 3 },
  })
  expect(res.status(), 'product create').toBe(201)
  return res.json()
}

/** Submit `lines` ([productId, quantity]) as the friend's order in an OPEN round. */
async function order(friend, cycleId, lines) {
  const put = await ctx.put(`/api/orders/cycle/${cycleId}/friend/${friend.id}`, {
    headers: friend.auth,
    data: { items: lines.map(([product_id, quantity]) => ({ product_id, variant: '250g', quantity })) },
    timeout: TIMEOUT,
  })
  expect(put.status(), 'cart PUT').toBe(200)
  const res = await ctx.post(`/api/orders/cycle/${cycleId}/friend/${friend.id}/submit`, {
    headers: friend.auth, data: { pickup_location_note: 'osobne' }, timeout: TIMEOUT,
  })
  expect(res.status(), 'submit').toBe(200)
  return (await res.json()).order
}

async function orderRow(cycleId, friendId) {
  const res = await admin(`/api/orders/cycle/${cycleId}`)
  expect(res.status(), 'admin orders').toBe(200)
  const row = (await res.json()).find((o) => o.friend_id === friendId)
  expect(row, `non-vacuity: friend ${friendId} is listed`).toBeTruthy()
  return row
}

async function board(cycleId) {
  const res = await admin(`/api/cycles/${cycleId}/distribution`)
  expect(res.status(), 'distribution').toBe(200)
  return res.json()
}

async function partyOf(cycleId, friendId) {
  const data = await board(cycleId)
  return (data.distribution || []).find((p) => p.kind === 'friend' && p.id === friendId) || null
}

/** The friend's item row for one product, off the board (null once it is gone). */
async function itemOf(cycleId, friendId, product) {
  const party = await partyOf(cycleId, friendId)
  return party ? (party.items.find((i) => i.product_name === product.name) || null) : null
}

async function overview(cycleId) {
  const res = await admin(`/api/undelivered/cycle/${cycleId}`)
  expect(res.status(), 'undelivered overview').toBe(200)
  return res.json()
}

const mark = (data) => admin('/api/undelivered', { method: 'post', data })

async function ledger(friend) {
  const res = await ctx.get(`/api/transactions/friend/${friend.id}`, { headers: friend.auth, timeout: TIMEOUT })
  expect(res.status(), 'transactions').toBe(200)
  const rows = await res.json()
  return { rows, balance: Math.round(rows.reduce((sum, r) => sum + r.amount, 0) * 100) / 100 }
}

async function packWhole(cycleId, friendId, orderId) {
  const party = await partyOf(cycleId, friendId)
  for (const item of party.items.filter((i) => !i.packed)) {
    expect((await admin(`/api/order-items/${item.id}/packed`, { method: 'patch' })).status()).toBe(200)
  }
  expect((await admin(`/api/orders/${orderId}/packed`, { method: 'patch' })).status(), 'order packed').toBe(200)
}

const money = (n) => Math.round(n * 100) / 100

const fx = {}

test.beforeAll(async () => {
  ctx = await playwrightRequest.newContext({ baseURL: BASE_URL })
  const login = await ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD }, timeout: TIMEOUT })
  expect(login.status(), 'admin login').toBe(200)
  adminToken = (await login.json()).token

  const cycle = await admin('/api/cycles', {
    method: 'post', data: { name: `E2E UD ${uniq}`, type: 'coffee', status: 'open' },
  })
  expect(cycle.status(), 'cycle create').toBe(201)
  fx.cycle = await cycle.json()
  fx.kenya = await addProduct(fx.cycle.id, 'Kenya', 10)
  fx.peru = await addProduct(fx.cycle.id, 'Peru', 12)

  fx.unpaid = await makeFriend('Unpaid')
  fx.paid = await makeFriend('Paid')
  fx.packed = await makeFriend('Packed')
  fx.solo = await makeFriend('Solo')
  fx.host = await makeFriend('Host')

  fx.unpaidOrder = await order(fx.unpaid, fx.cycle.id, [[fx.kenya.id, 1], [fx.peru.id, 1]])
  fx.paidOrder = await order(fx.paid, fx.cycle.id, [[fx.kenya.id, 2], [fx.peru.id, 1]])
  fx.packedOrder = await order(fx.packed, fx.cycle.id, [[fx.kenya.id, 1], [fx.peru.id, 1]])
  fx.soloOrder = await order(fx.solo, fx.cycle.id, [[fx.kenya.id, 1]])
  fx.hostOrder = await order(fx.host, fx.cycle.id, [[fx.peru.id, 1]])
  fx.late = await makeFriend('Late')
  fx.over = await makeFriend('Over')
  fx.lateOrder = await order(fx.late, fx.cycle.id, [[fx.kenya.id, 2], [fx.peru.id, 1]])
  fx.overOrder = await order(fx.over, fx.cycle.id, [[fx.kenya.id, 1], [fx.peru.id, 1]])

  const link = await ctx.post(`/api/guest-links/cycle/${fx.cycle.id}`, { headers: fx.host.auth, timeout: TIMEOUT })
  expect([200, 201]).toContain(link.status())
  fx.guestName = `UD Host ${uniq}`
  fx.linkToken = (await link.json()).link.token
  const guest = await ctx.post(`/api/guest/${fx.linkToken}/orders`, {
    data: {
      guest_name: fx.guestName, guest_phone: '0911 222 333',
      items: [{ product_id: fx.kenya.id, variant: '250g', quantity: 1 }, { product_id: fx.peru.id, variant: '250g', quantity: 1 }],
    },
    timeout: TIMEOUT,
  })
  expect(guest.status(), 'guest submit').toBe(201)

  // A second colleague on the same link — §11/§12 read ITS status page.
  fx.guest2Name = `UD Kolega ${uniq}`
  const guest2 = await ctx.post(`/api/guest/${fx.linkToken}/orders`, {
    data: {
      guest_name: fx.guest2Name, guest_phone: '0911 222 444',
      items: [{ product_id: fx.kenya.id, variant: '250g', quantity: 1 }, { product_id: fx.peru.id, variant: '250g', quantity: 2 }],
    },
    timeout: TIMEOUT,
  })
  expect(guest2.status(), 'guest2 submit').toBe(201)
  fx.guest2 = (await guest2.json()).order
  expect(fx.guest2.order_token, 'non-vacuity: the status token').toBeTruthy()
})

test.afterAll(async () => {
  await ctx?.dispose()
})

test.describe.configure({ mode: 'serial' })

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§1 refusals', () => {
  test('an OPEN round refuses (the friend still edits the order) — and the order is untouched', async () => {
    const item = await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)
    expect(item, 'non-vacuity: the line exists').toBeTruthy()
    const before = await orderRow(fx.cycle.id, fx.unpaid.id)

    const res = await mark({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(res.status()).toBe(409)
    expect(await res.json()).toMatchObject({ reason: 'cycle_open' })

    const after = await orderRow(fx.cycle.id, fx.unpaid.id)
    expect(after.total).toBe(before.total)
    expect(await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)).toMatchObject({ id: item.id, quantity: 1 })
    expect((await overview(fx.cycle.id)).records).toEqual([])
  })

  test('the round locks; bad bodies are 400, never 500, and write nothing', async () => {
    const locked = await admin(`/api/cycles/${fx.cycle.id}`, { method: 'patch', data: { status: 'locked' } })
    expect(locked.status(), 'lock').toBe(200)

    const item = await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)
    const bad = [
      {},
      [item.id],
      { kind: 'friend' },
      { kind: 'friend', item_id: item.id },
      { kind: 'friend', item_id: item.id, quantity: 0 },
      { kind: 'friend', item_id: item.id, quantity: -1 },
      { kind: 'friend', item_id: item.id, quantity: 1.5 },
      { kind: 'friend', item_id: item.id, quantity: '1' },
      { kind: 'friend', item_id: [item.id], quantity: 1 },
      { kind: 'friend', item_id: String(item.id), quantity: 1 },
      { kind: 'nobody', item_id: item.id, quantity: 1 },
      { kind: 'friend', item_id: item.id, quantity: 1, note: { a: 1 } },
      { kind: 'friend', item_id: item.id, quantity: 1, note: 'x'.repeat(161) },
      // more pieces than the line holds
      { kind: 'friend', item_id: item.id, quantity: 2 },
    ]
    for (const data of bad) {
      const res = await mark(data)
      expect(res.status(), `body ${JSON.stringify(data).slice(0, 80)}`).toBe(400)
    }
    expect((await mark({ kind: 'friend', item_id: 987654321, quantity: 1 })).status()).toBe(404)
    expect((await mark({ kind: 'guest', item_id: 987654321, quantity: 1 })).status()).toBe(404)
    expect((await admin('/api/undelivered/987654321', { method: 'delete' })).status()).toBe(404)
    expect((await admin('/api/undelivered/abc', { method: 'delete' })).status()).toBe(404)
    for (const data of [{}, { kind: 'friend' }, { kind: 'friend', id: 'x' }, { kind: 'x', id: 1 }]) {
      expect((await admin('/api/undelivered/refund', { method: 'post', data })).status()).toBe(400)
    }

    expect(await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)).toMatchObject({ id: item.id, quantity: 1 })
    expect((await overview(fx.cycle.id)).records).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§2 an unpaid friend', () => {
  test('the line leaves the order, the total drops by its price, nothing is owed, no ledger row', async () => {
    const item = await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)
    const before = await orderRow(fx.cycle.id, fx.unpaid.id)
    const ledgerBefore = await ledger(fx.unpaid)

    const res = await mark({ kind: 'friend', item_id: item.id, quantity: 1, note: 'pražiareň nedodala' })
    expect(res.status()).toBe(201)
    const body = await res.json()
    expect(body.record).toMatchObject({
      kind: 'friend', order_id: before.id, quantity: 1, amount: item.price, refund_due: 0,
      party: fx.unpaid.name, product_name: fx.kenya.name, note: 'pražiareň nedodala',
    })

    const after = await orderRow(fx.cycle.id, fx.unpaid.id)
    expect(after.total).toBe(money(before.total - item.price))
    expect(await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)).toBeNull()

    const view = await overview(fx.cycle.id)
    expect(view.records.map((r) => r.id)).toContain(body.record.id)
    expect(view.refunds, 'an unpaid order is owed nothing').toEqual([])
    expect((await ledger(fx.unpaid)).rows.length).toBe(ledgerBefore.rows.length)

    // the board says so on the party's row
    const party = await partyOf(fx.cycle.id, fx.unpaid.id)
    expect(party.undelivered.map((r) => r.id)).toEqual([body.record.id])
    fx.unpaidRecord = body.record
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§3 a paid friend', () => {
  test('ONE of two pieces: the row keeps the other, and the price of one is owed back', async () => {
    const paid = await admin(`/api/orders/${fx.paidOrder.id}/paid`, { method: 'patch', data: { paid: true } })
    expect(paid.status(), 'paid tick').toBe(200)
    const before = await orderRow(fx.cycle.id, fx.paid.id)
    const item = await itemOf(fx.cycle.id, fx.paid.id, fx.kenya)
    expect(item.quantity).toBe(2)

    const res = await mark({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(res.status()).toBe(201)
    fx.paidRecord = (await res.json()).record
    expect(fx.paidRecord).toMatchObject({ quantity: 1, amount: item.price, refund_due: 1, refunded_at: null })

    expect(await itemOf(fx.cycle.id, fx.paid.id, fx.kenya)).toMatchObject({ id: item.id, quantity: 1 })
    expect((await orderRow(fx.cycle.id, fx.paid.id)).total).toBe(money(before.total - item.price))

    const refunds = (await overview(fx.cycle.id)).refunds
    expect(refunds).toEqual([
      { kind: 'friend', id: fx.paidOrder.id, friend_id: fx.paid.id, party: fx.paid.name, via: null, amount: item.price },
    ])
    fx.paidPrice = item.price
  })

  test('packed at the NEW total, the friend is over-paid by exactly the taken line', async () => {
    await packWhole(fx.cycle.id, fx.paid.id, fx.paidOrder.id)
    expect((await ledger(fx.paid)).balance).toBe(fx.paidPrice)
  })

  test('the settle posts ONE adjustment row and the balance is zero; a second settle is 409', async () => {
    const before = await ledger(fx.paid)
    const res = await admin('/api/undelivered/refund', { method: 'post', data: { kind: 'friend', id: fx.paidOrder.id } })
    expect(res.status()).toBe(200)
    expect(await res.json()).toEqual({ amount: fx.paidPrice })

    const after = await ledger(fx.paid)
    expect(after.rows.length).toBe(before.rows.length + 1)
    const row = after.rows.find((r) => !before.rows.some((b) => b.id === r.id))
    expect(row).toMatchObject({ type: 'adjustment', amount: -fx.paidPrice, order_id: fx.paidOrder.id })
    expect(row.note).toContain('Vrátené na účet')
    expect(after.balance).toBe(0)

    const view = await overview(fx.cycle.id)
    expect(view.refunds).toEqual([])
    expect(view.records.find((r) => r.id === fx.paidRecord.id).refunded_at).toBeTruthy()

    const again = await admin('/api/undelivered/refund', { method: 'post', data: { kind: 'friend', id: fx.paidOrder.id } })
    expect(again.status()).toBe(409)
    expect(await again.json()).toMatchObject({ reason: 'nothing_owed' })
    expect((await ledger(fx.paid)).rows.length).toBe(after.rows.length)
  })

  test('un-ticking „Zaplatené" after the refund reverses what the friend\'s money now is', async () => {
    // paid P, refunded X ⇒ the order holds P − X of the friend's money; the reversal
    // must take exactly that, or the balance drifts by the refund.
    const off = await admin(`/api/orders/${fx.paidOrder.id}/paid`, { method: 'patch', data: { paid: false } })
    expect(off.status()).toBe(200)
    const row = await orderRow(fx.cycle.id, fx.paid.id)
    expect((await ledger(fx.paid)).balance).toBe(money(-row.total))
    const on = await admin(`/api/orders/${fx.paidOrder.id}/paid`, { method: 'patch', data: { paid: true } })
    expect(on.status()).toBe(200)
    expect((await ledger(fx.paid)).balance).toBe(0)
  })

  test('the undo is refused once the money went back — and the order is untouched', async () => {
    const before = await orderRow(fx.cycle.id, fx.paid.id)
    const res = await admin(`/api/undelivered/${fx.paidRecord.id}`, { method: 'delete' })
    expect(res.status()).toBe(409)
    expect(await res.json()).toMatchObject({ reason: 'refunded' })
    expect((await orderRow(fx.cycle.id, fx.paid.id)).total).toBe(before.total)
    expect(await itemOf(fx.cycle.id, fx.paid.id, fx.kenya)).toMatchObject({ quantity: 1 })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§4 a line taken from a PACKED order', () => {
  test('the posted charge is re-priced: the debt is the new total', async () => {
    await packWhole(fx.cycle.id, fx.packed.id, fx.packedOrder.id)
    const before = await orderRow(fx.cycle.id, fx.packed.id)
    expect((await ledger(fx.packed)).balance).toBe(money(-before.total))

    const item = await itemOf(fx.cycle.id, fx.packed.id, fx.peru)
    const res = await mark({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(res.status()).toBe(201)
    fx.packedRecord = (await res.json()).record
    fx.packedPrice = item.price

    const after = await orderRow(fx.cycle.id, fx.packed.id)
    expect(after.total).toBe(money(before.total - item.price))
    expect(after.packed, 'still packed').toBeTruthy()
    const book = await ledger(fx.packed)
    expect(book.balance).toBe(money(-after.total))
    expect(book.rows.some((r) => r.type === 'charge' && r.note === 'Nedodané' && r.amount === item.price)).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§5 the undo', () => {
  test('quantity, total and the charge are all back; the record is gone', async () => {
    const before = await orderRow(fx.cycle.id, fx.packed.id)
    const res = await admin(`/api/undelivered/${fx.packedRecord.id}`, { method: 'delete' })
    expect(res.status()).toBe(200)

    const after = await orderRow(fx.cycle.id, fx.packed.id)
    expect(after.total).toBe(money(before.total + fx.packedPrice))
    // a line returning to a PACKED bag comes back ticked — the bag stays consistent
    expect(await itemOf(fx.cycle.id, fx.packed.id, fx.peru)).toMatchObject({ quantity: 1, packed: 1 })
    expect((await ledger(fx.packed)).balance).toBe(money(-after.total))
    expect((await overview(fx.cycle.id)).records.some((r) => r.id === fx.packedRecord.id)).toBe(false)
  })

  test('an unpaid, unpacked line returns as it was taken', async () => {
    const res = await admin(`/api/undelivered/${fx.unpaidRecord.id}`, { method: 'delete' })
    expect(res.status()).toBe(200)
    expect(await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)).toMatchObject({ quantity: 1, packed: 0 })
    expect((await orderRow(fx.cycle.id, fx.unpaid.id)).total).toBe(fx.unpaidOrder.total)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§6 an order with nothing left', () => {
  test('it leaves the board and the label sheet; the undo brings it back', async () => {
    const labelsBefore = await (await admin(`/api/cycles/${fx.cycle.id}/labels`)).json()
    expect(labelsBefore.labels.some((l) => l.name === fx.solo.name), 'non-vacuity: labelled before').toBe(true)
    const countBefore = (await board(fx.cycle.id)).totals.count

    const item = await itemOf(fx.cycle.id, fx.solo.id, fx.kenya)
    const res = await mark({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(res.status()).toBe(201)
    const record = (await res.json()).record

    expect((await orderRow(fx.cycle.id, fx.solo.id)).total).toBe(0)
    expect(await partyOf(fx.cycle.id, fx.solo.id), 'no bag ⇒ no row on the board').toBeNull()
    expect((await board(fx.cycle.id)).totals.count).toBe(countBefore - 1)
    const labels = await (await admin(`/api/cycles/${fx.cycle.id}/labels`)).json()
    expect(labels.labels.some((l) => l.name === fx.solo.name)).toBe(false)
    // …but the „Nedodané" page still knows about it
    expect((await overview(fx.cycle.id)).records.some((r) => r.id === record.id)).toBe(true)

    expect((await admin(`/api/undelivered/${record.id}`, { method: 'delete' })).status()).toBe(200)
    expect(await partyOf(fx.cycle.id, fx.solo.id)).toBeTruthy()
    expect((await orderRow(fx.cycle.id, fx.solo.id)).total).toBe(fx.soloOrder.total)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§7 a guest sub-order', () => {
  test('the total drops; a PAID guest is owed the line, and the settle writes no ledger row', async () => {
    const hostParty = await partyOf(fx.cycle.id, fx.host.id)
    const sub = hostParty.guest_orders.find((g) => g.guest_name === fx.guestName)
    expect(sub, 'non-vacuity: the guest bag is nested').toBeTruthy()
    expect((await admin(`/api/guest-orders/${sub.id}/paid`, { method: 'patch', data: { paid: true } })).status()).toBe(200)
    const line = sub.items.find((i) => i.product_name === fx.kenya.name)
    const hostLedger = await ledger(fx.host)

    const res = await mark({ kind: 'guest', item_id: line.id, quantity: 1 })
    expect(res.status()).toBe(201)
    const record = (await res.json()).record
    expect(record).toMatchObject({
      kind: 'guest', guest_order_id: sub.id, party: fx.guestName, via: fx.host.name, refund_due: 1, amount: line.price,
    })

    const after = (await partyOf(fx.cycle.id, fx.host.id)).guest_orders.find((g) => g.id === sub.id)
    expect(after.total).toBe(money(sub.total - line.price))
    expect(after.items.map((i) => i.product_name)).toEqual([fx.peru.name])
    expect(after.undelivered.map((r) => r.id)).toEqual([record.id])

    expect((await overview(fx.cycle.id)).refunds).toContainEqual(
      { kind: 'guest', id: sub.id, friend_id: null, party: fx.guestName, via: fx.host.name, amount: line.price }
    )
    const settle = await admin('/api/undelivered/refund', { method: 'post', data: { kind: 'guest', id: sub.id } })
    expect(settle.status()).toBe(200)
    expect(await settle.json()).toEqual({ amount: line.price })
    expect((await overview(fx.cycle.id)).refunds.some((r) => r.kind === 'guest' && r.id === sub.id)).toBe(false)
    expect((await ledger(fx.host)).rows.length, 'a guest has no ledger').toBe(hostLedger.rows.length)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§8 the screens', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript((token) => { localStorage.setItem('adminToken', token) }, adminToken)
  })

  test('the „Nedodané" page: pick a coffee, give one person a number, the line is taken', async ({ page }) => {
    const item = await itemOf(fx.cycle.id, fx.unpaid.id, fx.peru)
    expect(item, 'non-vacuity').toBeTruthy()
    page.on('dialog', (dialog) => dialog.accept())

    await page.goto(`/admin/cycle/${fx.cycle.id}/undelivered`)
    await expect(page.getByTestId('undelivered-page')).toBeVisible()
    const key = `${fx.peru.id}|250g`
    await page.getByTestId(`product-toggle-${key}`).click()
    await page.getByTestId(`line-count-friend-${item.id}`).fill('1')
    await page.getByTestId(`product-mark-${key}`).click()

    const records = page.getByTestId('undelivered-records')
    await expect(records).toContainText(fx.unpaid.name)
    await expect(records).toContainText(fx.peru.name)
    expect(await itemOf(fx.cycle.id, fx.unpaid.id, fx.peru)).toBeNull()
  })

  test('the board: the row lists what was taken, and its per-line button takes another', async ({ page }) => {
    page.on('dialog', (dialog) => dialog.accept())
    await page.goto(`/admin/cycle/${fx.cycle.id}/distribution`)
    const list = page.getByTestId(`undelivered-list-${fx.unpaid.id}`)
    await expect(list).toContainText(fx.peru.name)

    const item = await itemOf(fx.cycle.id, fx.unpaid.id, fx.kenya)
    expect(item, 'non-vacuity').toBeTruthy()
    await page.getByTestId(`item-undelivered-friend-${item.id}`).click()
    // nothing is left ⇒ the row leaves the board
    await expect(page.getByTestId(`undelivered-list-${fx.unpaid.id}`)).toHaveCount(0)
    expect(await partyOf(fx.cycle.id, fx.unpaid.id)).toBeNull()
    expect((await orderRow(fx.cycle.id, fx.unpaid.id)).total).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
const later = (data) => admin('/api/undelivered/later', { method: 'post', data })

async function friendOrderGet(friend) {
  const res = await ctx.get(`/api/orders/cycle/${fx.cycle.id}/friend/${friend.id}`, { headers: friend.auth, timeout: TIMEOUT })
  expect(res.status(), 'friend order GET').toBe(200)
  return res.json()
}

async function guestStatus(token) {
  const res = await ctx.get(`/api/guest/o/${token}`, { timeout: TIMEOUT })
  expect(res.status(), 'guest status').toBe(200)
  return res.json()
}

test.describe('§9 „dodám neskôr"', () => {
  test('bad bodies are 400; an unknown item is 404', async () => {
    const item = await itemOf(fx.cycle.id, fx.late.id, fx.kenya)
    for (const data of [
      {}, [item.id], { kind: 'friend' }, { kind: 'friend', item_id: item.id },
      { kind: 'friend', item_id: item.id, quantity: 0 }, { kind: 'friend', item_id: item.id, quantity: '1' },
      { kind: 'x', item_id: item.id, quantity: 1 }, { kind: 'friend', item_id: item.id, quantity: 3 },
    ]) {
      expect((await later(data)).status(), JSON.stringify(data).slice(0, 60)).toBe(400)
    }
    expect((await later({ kind: 'friend', item_id: 987654321, quantity: 1 })).status()).toBe(404)
    expect(await itemOf(fx.cycle.id, fx.late.id, fx.kenya)).toMatchObject({ id: item.id, quantity: 2, packed: 0, deferred: 0 })
  })

  test('ONE of two pieces is late: the row splits, the total does not move', async () => {
    const before = await orderRow(fx.cycle.id, fx.late.id)
    const item = await itemOf(fx.cycle.id, fx.late.id, fx.kenya)
    const res = await later({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(res.status()).toBe(201)
    fx.lateItemId = (await res.json()).item_id
    expect(fx.lateItemId).not.toBe(item.id)

    const party = await partyOf(fx.cycle.id, fx.late.id)
    const kenya = party.items.filter((i) => i.product_name === fx.kenya.name)
    expect(kenya.map((i) => [i.quantity, i.packed, i.deferred]).sort()).toEqual([[1, 0, 0], [1, 1, 1]])
    expect((await orderRow(fx.cycle.id, fx.late.id)).total).toBe(before.total)
    expect((await overview(fx.cycle.id)).later).toContainEqual(expect.objectContaining({
      kind: 'friend', item_id: fx.lateItemId, party: fx.late.name, quantity: 1, product_name: fx.kenya.name,
    }))
  })

  test('the late line refuses the packing tap (409 `deferred`) and a second „neskôr"', async () => {
    const tap = await admin(`/api/order-items/${fx.lateItemId}/packed`, { method: 'patch' })
    expect(tap.status()).toBe(409)
    expect(await tap.json()).toMatchObject({ reason: 'deferred' })
    const again = await later({ kind: 'friend', item_id: fx.lateItemId, quantity: 1 })
    expect(again.status()).toBe(409)
    expect(await again.json()).toMatchObject({ reason: 'already_later' })
    const party = await partyOf(fx.cycle.id, fx.late.id)
    expect(party.items.find((i) => i.id === fx.lateItemId)).toMatchObject({ packed: 1, deferred: 1 })
  })

  test('the bag packs WITHOUT the late coffee, at the full total', async () => {
    await packWhole(fx.cycle.id, fx.late.id, fx.lateOrder.id)
    const row = await orderRow(fx.cycle.id, fx.late.id)
    expect(row.packed).toBeTruthy()
    expect((await ledger(fx.late)).balance).toBe(money(-fx.lateOrder.total))
  })

  test('taking the late line as undelivered, and the undo returning it LATE', async () => {
    const res = await mark({ kind: 'friend', item_id: fx.lateItemId, quantity: 1 })
    expect(res.status()).toBe(201)
    const record = (await res.json()).record
    expect((await overview(fx.cycle.id)).later.some((l) => l.item_id === fx.lateItemId)).toBe(false)

    expect((await admin(`/api/undelivered/${record.id}`, { method: 'delete' })).status()).toBe(200)
    const back = (await partyOf(fx.cycle.id, fx.late.id)).items
      .filter((i) => i.product_name === fx.kenya.name && i.deferred)
    expect(back.map((i) => [i.quantity, i.packed, i.deferred])).toEqual([[1, 1, 1]])
    fx.lateItemId = back[0].id
    expect((await orderRow(fx.cycle.id, fx.late.id)).total).toBe(fx.lateOrder.total)
  })

  test('„Dodané" folds the line back into its ticked sibling', async () => {
    const res = await admin('/api/undelivered/later/delivered', { method: 'post', data: { kind: 'friend', item_id: fx.lateItemId } })
    expect(res.status()).toBe(200)
    const kenya = (await partyOf(fx.cycle.id, fx.late.id)).items.filter((i) => i.product_name === fx.kenya.name)
    expect(kenya.map((i) => [i.quantity, i.packed, i.deferred])).toEqual([[2, 1, 0]])
    expect((await overview(fx.cycle.id)).later.some((l) => l.party === fx.late.name)).toBe(false)

    const again = await admin('/api/undelivered/later/delivered', { method: 'post', data: { kind: 'friend', item_id: kenya[0].id } })
    expect(again.status()).toBe(409)
    expect(await again.json()).toMatchObject({ reason: 'not_later' })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§10 the ORIGINAL amount paid after the line was taken', () => {
  test('unpaid ⇒ the claim is refused; paid ⇒ one `payment` row, the refund, a zero balance', async () => {
    const item = await itemOf(fx.cycle.id, fx.over.id, fx.kenya)
    const taken = await mark({ kind: 'friend', item_id: item.id, quantity: 1 })
    expect(taken.status()).toBe(201)
    const record = (await taken.json()).record
    expect(record).toMatchObject({ refund_due: 0, paid: 0 })

    const early = await admin(`/api/undelivered/${record.id}/overpaid`, { method: 'post' })
    expect(early.status()).toBe(409)
    expect(await early.json()).toMatchObject({ reason: 'not_paid' })
    expect((await ledger(fx.over)).rows.length).toBe(0)

    // The „Zaplatené" tick posts the NEW total — the app cannot know more arrived.
    expect((await admin(`/api/orders/${fx.overOrder.id}/paid`, { method: 'patch', data: { paid: true } })).status()).toBe(200)
    const row = await orderRow(fx.cycle.id, fx.over.id)
    expect((await ledger(fx.over)).balance).toBe(row.total)
    expect((await overview(fx.cycle.id)).refunds.some((r) => r.id === fx.overOrder.id)).toBe(false)

    const claim = await admin(`/api/undelivered/${record.id}/overpaid`, { method: 'post' })
    expect(claim.status()).toBe(200)
    expect((await claim.json()).record).toMatchObject({ refund_due: 1, paid: 1 })
    const book = await ledger(fx.over)
    expect(book.balance).toBe(money(row.total + item.price))
    expect(book.rows.filter((r) => r.type === 'payment').length).toBe(2)
    expect((await overview(fx.cycle.id)).refunds).toContainEqual(
      { kind: 'friend', id: fx.overOrder.id, friend_id: fx.over.id, party: fx.over.name, via: null, amount: item.price }
    )
    const twice = await admin(`/api/undelivered/${record.id}/overpaid`, { method: 'post' })
    expect(twice.status()).toBe(409)
    expect(await twice.json()).toMatchObject({ reason: 'already_due' })

    await packWhole(fx.cycle.id, fx.over.id, fx.overOrder.id)
    expect((await admin('/api/undelivered/refund', { method: 'post', data: { kind: 'friend', id: fx.overOrder.id } })).status()).toBe(200)
    expect((await ledger(fx.over)).balance).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§11 what the party is told', () => {
  test('the friend\'s order GET: a late line, and the three fates of the money', async () => {
    // fx.paid: taken while PAID and refunded (§3) ⇒ 'done'.
    expect((await friendOrderGet(fx.paid)).issues).toEqual({
      later: [],
      undelivered: [expect.objectContaining({ product_name: fx.kenya.name, quantity: 1, amount: fx.paidPrice, refund: 'done' })],
    })
    // fx.over: refunded in §10 ⇒ 'done'; take its other line while PAID ⇒ 'due'.
    const peru = await itemOf(fx.cycle.id, fx.over.id, fx.peru)
    expect((await mark({ kind: 'friend', item_id: peru.id, quantity: 1 })).status()).toBe(201)
    expect((await friendOrderGet(fx.over)).issues.undelivered.map((u) => u.refund)).toEqual(['done', 'due'])

    // fx.late: one piece late again, and its Peru taken while UNPAID ⇒ 'none'.
    const kenya = await itemOf(fx.cycle.id, fx.late.id, fx.kenya)
    expect((await later({ kind: 'friend', item_id: kenya.id, quantity: 1 })).status()).toBe(201)
    const latePeru = await itemOf(fx.cycle.id, fx.late.id, fx.peru)
    expect((await mark({ kind: 'friend', item_id: latePeru.id, quantity: 1 })).status()).toBe(201)
    const issues = (await friendOrderGet(fx.late)).issues
    expect(issues.later).toEqual([expect.objectContaining({ product_name: fx.kenya.name, quantity: 1, variant: '250g' })])
    expect(issues.undelivered).toEqual([expect.objectContaining({ product_name: fx.peru.name, quantity: 1, refund: 'none' })])
    // nothing of the admin's leaks: no note, no ids, no other party
    for (const row of [...issues.later, ...issues.undelivered]) {
      expect(Object.keys(row).sort()).toEqual(
        row.refund ? ['amount', 'product_name', 'purpose', 'quantity', 'refund', 'variant', 'variant_label']
          : ['product_name', 'purpose', 'quantity', 'variant', 'variant_label'])
    }
    // an order with no order row at all answers an empty block
    const nobody = await makeFriend('Nobody')
    const empty = await ctx.get(`/api/orders/cycle/${fx.cycle.id}/friend/${nobody.id}`, { headers: nobody.auth, timeout: TIMEOUT })
    expect((await empty.json()).issues).toEqual({ later: [], undelivered: [] })
  })

  test('the guest\'s status payload: the same block for the sub-order', async () => {
    const before = await guestStatus(fx.guest2.order_token)
    expect(before.issues).toEqual({ later: [], undelivered: [] })
    const sub = (await partyOf(fx.cycle.id, fx.host.id)).guest_orders.find((g) => g.guest_name === fx.guest2Name)
    const kenya = sub.items.find((i) => i.product_name === fx.kenya.name)
    const peru = sub.items.find((i) => i.product_name === fx.peru.name)
    expect((await mark({ kind: 'guest', item_id: kenya.id, quantity: 1 })).status()).toBe(201)
    expect((await later({ kind: 'guest', item_id: peru.id, quantity: 1 })).status()).toBe(201)

    const after = await guestStatus(fx.guest2.order_token)
    expect(after.issues.undelivered).toEqual([expect.objectContaining({ product_name: fx.kenya.name, quantity: 1, refund: 'none' })])
    expect(after.issues.later).toEqual([expect.objectContaining({ product_name: fx.peru.name, quantity: 1 })])
    expect(after.order.total).toBe(money(before.order.total - kenya.price))
    // the late piece is still an ordered line of the guest's
    expect(after.items.filter((i) => i.product_name === fx.peru.name).reduce((n, i) => n + i.quantity, 0)).toBe(2)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§12 both screens say it', () => {
  test('the guest status page (TY-form)', async ({ page }) => {
    await page.goto(`/g/o/${fx.guest2.order_token}`)
    const box = page.getByTestId('order-issues')
    await expect(box).toBeVisible()
    await expect(box.getByTestId('order-issues-later')).toContainText(fx.peru.name)
    await expect(box.getByTestId('order-issues-later')).toContainText('dostaneš')
    await expect(box.getByTestId('order-issues-undelivered')).toContainText(fx.kenya.name)
    await expect(box.getByTestId('order-issues-undelivered')).toContainText('suma na úhradu je o')
  })

  test('the friend\'s „Moje objednávky" (vy-form)', async ({ page }) => {
    await page.addInitScript((value) => {
      localStorage.clear()
      localStorage.setItem('gorifi_friend_auth', value)
    }, JSON.stringify({ friendId: fx.over.id, friendName: fx.over.name, token: fx.over.token, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }))
    await page.goto('/moje-objednavky')
    const round = page.getByTestId('history-round').filter({ hasText: fx.cycle.name })
    await expect(round).toBeVisible()
    await round.click()
    const box = page.getByTestId('order-issues-undelivered')
    await expect(box).toBeVisible()
    await expect(box.getByTestId('order-issue-undelivered')).toHaveCount(2)
    await expect(box).toContainText('na účet vrátené')
    await expect(box).toContainText('na účet sa vráti')
    // the friend portal is vy-form: none of the guest's ty-form sentences
    await expect(box).not.toContainText('vrátime')
    await expect(box).not.toContainText('sme ti')
  })
})
