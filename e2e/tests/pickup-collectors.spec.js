import { test, expect, request as playwrightRequest } from '@playwright/test'
import { ADMIN_PASSWORD } from '../fixtures.js'
import { makeAdmin } from '../helpers/admin.js'
import { gotoCycle as portalGotoCycle } from '../helpers/portal.js'

// PLACE vs PERSON (PO 2026-12-12, docs/learnings/06-pickup-point.md §collectors).
//
// A `pickup_locations` row is a PLACE („Neškôlka") or a PERSON who takes other
// friends' bags over („Janči"). Until this change both sat in one undistinguished
// list, so „MyG picks up from Janči, who collects at Domček" could only be stored as
// „MyG's pickup point is Janči" — and the place was nowhere.
//
// What this file pins:
//   §1  the list: `kind` + the friend link, their refusals, the PUBLIC feed never
//       publishing `friend_id`;
//   §2  the friend's submit with a collector, and INHERITANCE — the collector's own
//       choice of place lands on everyone who named them, in both orders of events;
//   §3  the admin PATCH grammar: bundle assignment, leaving a bundle, the refusals
//       (each one READS THE ROW BACK);
//   §4  the link store (a host with no own order) and the guest label;
//   §5  re-classifying a row moves the parties that point at it, and changes no group;
//   §6  the hand-over message: `{miesto}` names the PERSON, the segment is the PLACE's;
//   §7  the screens: the label, the friend's picker, the admin's second pill.
//
// ⚠ EVERY row this file creates in `pickup_locations` is deleted or deactivated in
// `afterAll` — the table is global, and a leftover active row lengthens every other
// file's picker (the fixture-leak rule of `distribution-handover.spec.js`).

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

const createdLocationIds = []
let locationSeq = 0
async function makeRow(label, extra = {}) {
  const res = await admin('/api/pickup-locations', {
    method: 'post',
    data: { name: `PC ${label} ${uniq}${++locationSeq}`, address: '', for_coffee: true, for_bakery: false, ...extra },
  })
  expect(res.status(), `pickup row create (${label})`).toBe(201)
  const row = await res.json()
  createdLocationIds.push(row.id)
  return row
}

let friendSeq = 0
async function makeFriend(label) {
  const suffix = `_${uniq}${++friendSeq}`
  const username = `pc_${String(label).toLowerCase().replace(/[^a-z0-9]/g, '')}`.slice(0, 30 - suffix.length) + suffix
  const name = `PC ${label} ${uniq}`
  const phone = `0905 ${String(100 + friendSeq)} ${String(100 + friendSeq)}`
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

async function makeCycle(label) {
  const res = await admin('/api/cycles', {
    method: 'post',
    data: { name: `E2E PC ${label} ${uniq}`, type: 'coffee', status: 'open' },
  })
  expect(res.status(), 'cycle create').toBe(201)
  return res.json()
}

async function addProduct(cycleId) {
  const res = await admin('/api/products', {
    method: 'post',
    data: { cycle_id: cycleId, name: `PC Kava ${uniq}`, purpose: 'Espresso', roast_type: 'Svetlé', price_250g: 10, price_1kg: 30 },
  })
  expect(res.status(), 'product create').toBe(201)
  return res.json()
}

async function seedCart(friend, cycleId, productId) {
  const put = await ctx.put(`/api/orders/cycle/${cycleId}/friend/${friend.id}`, {
    headers: friend.auth, data: { items: [{ product_id: productId, variant: '250g', quantity: 1 }] }, timeout: TIMEOUT,
  })
  expect(put.status(), 'cart PUT').toBe(200)
}

/** The raw submit response — the caller asserts the status. */
async function submit(friend, cycleId, productId, body) {
  await seedCart(friend, cycleId, productId)
  return ctx.post(`/api/orders/cycle/${cycleId}/friend/${friend.id}/submit`, {
    headers: friend.auth, data: body, timeout: TIMEOUT,
  })
}

async function submitOk(friend, cycleId, productId, body) {
  const res = await submit(friend, cycleId, productId, body)
  expect(res.status(), 'submit').toBe(200)
  return (await res.json()).order
}

/** One party's row on the admin orders tab — the read-back every refusal uses. */
async function orderRow(cycleId, friendId) {
  const res = await admin(`/api/orders/cycle/${cycleId}`)
  expect(res.status(), 'admin orders').toBe(200)
  const row = (await res.json()).find((o) => o.friend_id === friendId)
  expect(row, `non-vacuity: friend ${friendId} is listed`).toBeTruthy()
  return row
}

const pickupOf = (row) => ({
  collector: row.pickup_collector_id ?? null,
  location: row.pickup_location_id ?? null,
  note: row.pickup_location_note ?? null,
})

async function patchPickup(cycleId, friendId, data) {
  return admin(`/api/orders/cycle/${cycleId}/friend/${friendId}/pickup`, { method: 'patch', data })
}

async function distributionParty(cycleId, friendId) {
  const res = await admin(`/api/cycles/${cycleId}/distribution`)
  expect(res.status(), 'distribution').toBe(200)
  const body = await res.json()
  const party = body.distribution.find((p) => p.id === friendId)
  expect(party, `non-vacuity: friend ${friendId} is on the board`).toBeTruthy()
  return { party, plan: body.plan }
}

async function labelsOf(cycleId) {
  const res = await admin(`/api/cycles/${cycleId}/labels`)
  expect(res.status(), 'labels').toBe(200)
  return (await res.json()).labels
}

async function allRows() {
  const res = await admin('/api/pickup-locations/all')
  expect(res.status(), 'all rows').toBe(200)
  return res.json()
}

// ── shared fixture ───────────────────────────────────────────────────────────
// Jan is the collector (a friend, linked to the person row `janRow`); Maja and Lena
// name him; Olga collects for herself. `domcek` / `skolka` are places.
const fx = {}

test.beforeAll(async () => {
  ctx = await playwrightRequest.newContext({ baseURL: BASE_URL })
  const login = await ctx.post('/api/admin/login', { data: { password: ADMIN_PASSWORD }, timeout: TIMEOUT })
  expect(login.status(), 'admin login').toBe(200)
  adminToken = (await login.json()).token

  fx.cycle = await makeCycle('main')
  fx.product = await addProduct(fx.cycle.id)
  fx.jan = await makeFriend('Jan')
  fx.maja = await makeFriend('Maja')
  fx.lena = await makeFriend('Lena')
  fx.olga = await makeFriend('Olga')
  fx.domcek = await makeRow('Domcek')
  fx.skolka = await makeRow('Skolka')
  fx.janRow = await makeRow('Jan osoba', { kind: 'person', friend_id: fx.jan.id })
  fx.freeRow = await makeRow('Volna osoba', { kind: 'person' })
})

test.afterAll(async () => {
  // DELETE soft-deletes a referenced row and hard-deletes an unreferenced one —
  // either way it leaves every picker's ACTIVE list.
  for (const id of createdLocationIds) {
    await admin(`/api/pickup-locations/${id}`, { method: 'delete' }).catch(() => {})
  }
  await ctx?.dispose()
})

test.describe.configure({ mode: 'serial' })

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§1 the list — kind and the friend link', () => {
  test('a person row is stored as one; the PUBLIC feed says `kind` and never `friend_id`', async () => {
    const rows = await allRows()
    const jan = rows.find((r) => r.id === fx.janRow.id)
    expect(jan).toMatchObject({ kind: 'person', friend_id: fx.jan.id })
    expect(rows.find((r) => r.id === fx.domcek.id)).toMatchObject({ kind: 'place', friend_id: null })

    const res = await ctx.get('/api/pickup-locations?type=coffee', { timeout: TIMEOUT })
    expect(res.status()).toBe(200)
    const feed = await res.json()
    const publicJan = feed.find((r) => r.id === fx.janRow.id)
    expect(publicJan, 'non-vacuity: the person is in the public feed').toBeTruthy()
    expect(publicJan.kind).toBe('person')
    expect(feed.find((r) => r.id === fx.domcek.id).kind).toBe('place')
    // The link (WHICH friend „Jan" is) is admin data; this route has no auth at all.
    for (const row of feed) expect(Object.keys(row), `row ${row.id}`).not.toContain('friend_id')
  })

  test('refusals: an unknown kind, an unbindable or unknown friend, a friend on a PLACE — and nothing is written', async () => {
    const before = (await allRows()).find((r) => r.id === fx.freeRow.id)

    for (const kind of ['osoba', '', 1, true, ['person'], {}]) {
      const res = await admin(`/api/pickup-locations/${fx.freeRow.id}`, { method: 'patch', data: { kind, name: 'PREMENOVANE' } })
      expect(res.status(), `kind ${JSON.stringify(kind)}`).toBe(400)
      expect((await res.json()).field).toBe('kind')
    }
    for (const friend_id of ['abc', String(fx.jan.id), 1.5, 0, -3, true, [fx.jan.id], {}, 987654321]) {
      const res = await admin(`/api/pickup-locations/${fx.freeRow.id}`, { method: 'patch', data: { friend_id, name: 'PREMENOVANE' } })
      expect(res.status(), `friend_id ${JSON.stringify(friend_id)}`).toBe(400)
      expect((await res.json()).field).toBe('friend_id')
    }
    // A body the NAME rule refuses must not have re-classified the row on its way out.
    const badName = await admin(`/api/pickup-locations/${fx.freeRow.id}`, { method: 'patch', data: { kind: 'place', name: '   ' } })
    expect(badName.status()).toBe(400)
    // A friend link is meaningless on a place.
    const onPlace = await admin(`/api/pickup-locations/${fx.domcek.id}`, { method: 'patch', data: { friend_id: fx.jan.id } })
    expect(onPlace.status()).toBe(400)
    const create = await admin('/api/pickup-locations', { method: 'post', data: { name: `PC zle ${uniq}`, kind: 'nieco' } })
    expect(create.status()).toBe(400)

    // ⚠ READ BACK: the refused bodies carried a rename too — a validator that ran
    // after the first write would have renamed the row and then answered 400.
    const after = await allRows()
    expect(after.find((r) => r.id === fx.freeRow.id)).toEqual(before)
    expect(after.find((r) => r.id === fx.domcek.id)).toMatchObject({ kind: 'place', friend_id: null })
    expect(after.some((r) => r.name === `PC zle ${uniq}`)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§2 the friend names a PERSON; the place is inherited', () => {
  test('a submit with a collector whose place nobody knows yet: collector stored, no place, filed under the person', async () => {
    const order = await submitOk(fx.maja, fx.cycle.id, fx.product.id, { pickup_collector_id: fx.janRow.id })
    expect(pickupOf(order)).toEqual({ collector: fx.janRow.id, location: null, note: null })

    const row = await orderRow(fx.cycle.id, fx.maja.id)
    expect(row.pickup_collector_name).toBe(fx.janRow.name)
    expect(row.pickup_location_name).toBeNull()

    // The board: no place yet ⇒ the bag sits in the PERSON's own group, exactly where
    // it sat while the person was still a row of the places list.
    const { party, plan } = await distributionParty(fx.cycle.id, fx.maja.id)
    expect(party.delivery).toEqual({
      type: 'pickup', target_key: `loc${fx.janRow.id}`, target_label: fx.janRow.name, target_detail: null, phone: null,
    })
    expect(plan.find((e) => e.target_key === `loc${fx.janRow.id}`)?.count).toBe(1)
    // ⚠ A PERSON nobody is filed under gets NO empty plan card — a place does.
    expect(plan.find((e) => e.target_key === `loc${fx.freeRow.id}`)).toBeUndefined()
    expect(plan.find((e) => e.target_key === `loc${fx.domcek.id}`)?.count).toBe(0)

    // The friend's own GET: the `pickup` block names the collector.
    const own = await ctx.get(`/api/orders/cycle/${fx.cycle.id}/friend/${fx.maja.id}`, { headers: fx.maja.auth, timeout: TIMEOUT })
    expect((await own.json()).pickup).toMatchObject({ pickup_collector_id: fx.janRow.id, pickup_collector_name: fx.janRow.name })
  })

  test('refused: a PLACE id as collector, a PERSON id as place, unbindable shapes — the order stays as it was', async () => {
    const before = pickupOf(await orderRow(fx.cycle.id, fx.maja.id))

    const cases = [
      { pickup_collector_id: fx.domcek.id },            // a place is not a person
      { pickup_location_id: fx.janRow.id },             // a person is not a place
      { pickup_collector_id: 'abc' },
      { pickup_collector_id: [fx.janRow.id] },
      { pickup_collector_id: {} },
      { pickup_collector_id: true },
      { pickup_collector_id: 987654321 },
    ]
    for (const body of cases) {
      const res = await submit(fx.maja, fx.cycle.id, fx.product.id, body)
      expect(res.status(), JSON.stringify(body)).toBe(400)
    }
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)), 'read back').toEqual(before)
  })

  test('⚠ INHERITANCE: the collector submits with a place ⇒ everyone who named them is there too', async () => {
    const own = await submitOk(fx.jan, fx.cycle.id, fx.product.id, { pickup_location_id: fx.domcek.id })
    // Jan collects for HIMSELF: a place, no collector.
    expect(pickupOf(own)).toEqual({ collector: null, location: fx.domcek.id, note: null })

    const maja = await orderRow(fx.cycle.id, fx.maja.id)
    expect(pickupOf(maja)).toEqual({ collector: fx.janRow.id, location: fx.domcek.id, note: null })
    expect(maja.pickup_location_name).toBe(fx.domcek.name)

    // The board: Maja's bag is now in the PLACE's group, beside Jan's.
    const { party, plan } = await distributionParty(fx.cycle.id, fx.maja.id)
    expect(party.delivery.target_key).toBe(`loc${fx.domcek.id}`)
    expect(party.pickup_collector_name).toBe(fx.janRow.name)
    expect(plan.find((e) => e.target_key === `loc${fx.domcek.id}`)?.count).toBe(2)
    expect(plan.find((e) => e.target_key === `loc${fx.janRow.id}`), 'the person group emptied and is gone').toBeUndefined()

    // The label: who ordered (name), whom to hand it to, where.
    const label = (await labelsOf(fx.cycle.id)).find((l) => l.name === fx.maja.name)
    expect(label).toMatchObject({ kind: 'pickup', collector: fx.janRow.name, place: fx.domcek.name })
    expect((await labelsOf(fx.cycle.id)).find((l) => l.name === fx.jan.name)).toMatchObject({ collector: null, place: fx.domcek.name })
  })

  test('a friend who joins the bundle LATER lands where the bundle already is', async () => {
    const order = await submitOk(fx.lena, fx.cycle.id, fx.product.id, { pickup_collector_id: fx.janRow.id })
    expect(pickupOf(order)).toEqual({ collector: fx.janRow.id, location: fx.domcek.id, note: null })
  })

  test('the collector moves ⇒ the bundle moves; a note or Packeta of theirs moves nobody', async () => {
    await submitOk(fx.jan, fx.cycle.id, fx.product.id, { pickup_location_id: fx.skolka.id })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)).location).toBe(fx.skolka.id)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id)).location).toBe(fx.skolka.id)

    await submitOk(fx.jan, fx.cycle.id, fx.product.id, { pickup_location_note: 'niekde v meste' })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)).location, 'a note names no place to follow').toBe(fx.skolka.id)

    // Back to a place for the rest of the file.
    await submitOk(fx.jan, fx.cycle.id, fx.product.id, { pickup_location_id: fx.domcek.id })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id)).location).toBe(fx.domcek.id)
  })

  test('a re-submit to a place or to „Iné" drops the collector', async () => {
    await submitOk(fx.olga, fx.cycle.id, fx.product.id, { pickup_collector_id: fx.janRow.id })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.olga.id)).collector).toBe(fx.janRow.id)

    const place = await submitOk(fx.olga, fx.cycle.id, fx.product.id, { pickup_location_id: fx.skolka.id })
    expect(pickupOf(place)).toEqual({ collector: null, location: fx.skolka.id, note: null })
    // ⚠ Olga LEFT the bundle with her own place — the bundle did not follow her.
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)).location).toBe(fx.domcek.id)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§3 the admin — bundle assignment, leaving a bundle, refusals', () => {
  test('`{ pickup_location_id }` on a party WITH a collector places the WHOLE bundle and keeps the collector', async () => {
    const res = await patchPickup(fx.cycle.id, fx.maja.id, { pickup_location_id: fx.skolka.id })
    expect(res.status()).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({
      pickup_collector_id: fx.janRow.id, pickup_collector_name: fx.janRow.name,
      pickup_location_id: fx.skolka.id, pickup_location_note: null,
    })
    expect(body.bundle_updated, 'the OTHER rows that followed — Lena, not Maja herself').toBe(1)

    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id))).toEqual({ collector: fx.janRow.id, location: fx.skolka.id, note: null })
    // The collector's own order is not a member of the bundle — it is its source.
    expect(pickupOf(await orderRow(fx.cycle.id, fx.jan.id))).toEqual({ collector: null, location: fx.domcek.id, note: null })
  })

  test('the collector\'s OWN place changed by the admin ⇒ the bundle follows', async () => {
    const res = await patchPickup(fx.cycle.id, fx.jan.id, { pickup_location_id: fx.domcek.id })
    expect(res.status()).toBe(200)
    expect((await res.json()).bundle_updated).toBe(2)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)).location).toBe(fx.domcek.id)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id)).location).toBe(fx.domcek.id)
  })

  test('`{ pickup_collector_id: null, pickup_location_id }` takes ONE party out; the rest stay', async () => {
    const res = await patchPickup(fx.cycle.id, fx.lena.id, { pickup_collector_id: null, pickup_location_id: fx.skolka.id })
    expect(res.status()).toBe(200)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id))).toEqual({ collector: null, location: fx.skolka.id, note: null })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id))).toEqual({ collector: fx.janRow.id, location: fx.domcek.id, note: null })
  })

  test('`{ pickup_collector_id }` puts a party INTO a bundle — with its place when known, without when not', async () => {
    const known = await patchPickup(fx.cycle.id, fx.lena.id, { pickup_collector_id: fx.janRow.id })
    expect(known.status()).toBe(200)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id))).toEqual({ collector: fx.janRow.id, location: fx.domcek.id, note: null })

    // `freeRow` is linked to nobody and nobody is in its bundle ⇒ no place to inherit.
    const unknown = await patchPickup(fx.cycle.id, fx.olga.id, { pickup_collector_id: fx.freeRow.id })
    expect(unknown.status()).toBe(200)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.olga.id))).toEqual({ collector: fx.freeRow.id, location: null, note: null })
  })

  test('a note replaces collector and place on that one party', async () => {
    const res = await patchPickup(fx.cycle.id, fx.olga.id, { pickup_location_note: 'u Olgy doma' })
    expect(res.status()).toBe(200)
    expect(pickupOf(await orderRow(fx.cycle.id, fx.olga.id))).toEqual({ collector: null, location: null, note: 'u Olgy doma' })
  })

  test('refusals, each READ BACK: person beside a place or a note, a place id as person, a bare null, unbindable shapes', async () => {
    const before = pickupOf(await orderRow(fx.cycle.id, fx.maja.id))

    const cases = [
      [{ pickup_collector_id: fx.janRow.id, pickup_location_id: fx.skolka.id }, 'pickup_collector_id'],
      [{ pickup_collector_id: fx.janRow.id, pickup_location_note: 'x' }, 'pickup_collector_id'],
      [{ pickup_collector_id: fx.domcek.id }, 'pickup_collector_id'],
      [{ pickup_collector_id: 'abc' }, 'pickup_collector_id'],
      [{ pickup_collector_id: [fx.freeRow.id] }, 'pickup_collector_id'],
      [{ pickup_collector_id: {} }, 'pickup_collector_id'],
      [{ pickup_collector_id: true }, 'pickup_collector_id'],
      [{ pickup_collector_id: null }, 'pickup_location_id'],
      [{ pickup_location_id: fx.janRow.id }, 'pickup_location_id'],
    ]
    for (const [body, field] of cases) {
      const res = await patchPickup(fx.cycle.id, fx.maja.id, body)
      expect(res.status(), JSON.stringify(body)).toBe(400)
      expect((await res.json()).field, JSON.stringify(body)).toBe(field)
    }
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id)), 'read back').toEqual(before)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§4 the link store and the guest label', () => {
  test('a host with NO own order: the collector is stored on the share link, and the guest\'s label carries it', async () => {
    const host = await makeFriend('Hostitel')
    const link = await ctx.post(`/api/guest-links/cycle/${fx.cycle.id}`, { headers: host.auth, timeout: TIMEOUT })
    expect([200, 201]).toContain(link.status())
    const token = (await link.json()).link.token
    const guestName = `PC Host ${uniq}`
    const guest = await ctx.post(`/api/guest/${token}/orders`, {
      data: { guest_name: guestName, guest_phone: '0911 222 333', items: [{ product_id: fx.product.id, variant: '250g', quantity: 1 }] },
      timeout: TIMEOUT,
    })
    expect(guest.status(), 'guest submit').toBe(201)

    const res = await patchPickup(fx.cycle.id, host.id, { pickup_collector_id: fx.janRow.id })
    expect(res.status()).toBe(200)
    expect(await res.json()).toMatchObject({
      stored_on: 'guest_link', pickup_collector_id: fx.janRow.id, pickup_location_id: fx.domcek.id,
    })

    const label = (await labelsOf(fx.cycle.id)).find((l) => l.name === guestName)
    expect(label).toMatchObject({ kind: 'guest', via: host.name, collector: fx.janRow.name, place: fx.domcek.name })

    // The bundle write reaches the link store as well.
    expect((await patchPickup(fx.cycle.id, fx.jan.id, { pickup_location_id: fx.skolka.id })).status()).toBe(200)
    expect((await distributionParty(fx.cycle.id, host.id)).party).toMatchObject({
      pickup_collector_id: fx.janRow.id, pickup_location_id: fx.skolka.id,
    })
    expect((await patchPickup(fx.cycle.id, fx.jan.id, { pickup_location_id: fx.domcek.id })).status()).toBe(200)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§5 re-classifying a row', () => {
  test('place → person moves the parties into the collector column and changes NO group; person → place is its inverse', async () => {
    const cycle = await makeCycle('convert')
    const product = await addProduct(cycle.id)
    const row = await makeRow('Premenlivy')
    const anna = await makeFriend('Anna')
    await submitOk(anna, cycle.id, product.id, { pickup_location_id: row.id })

    const groupBefore = (await distributionParty(cycle.id, anna.id)).party.delivery

    const toPerson = await admin(`/api/pickup-locations/${row.id}`, { method: 'patch', data: { kind: 'person' } })
    expect(toPerson.status()).toBe(200)
    expect((await toPerson.json()).kind).toBe('person')
    expect(pickupOf(await orderRow(cycle.id, anna.id))).toEqual({ collector: row.id, location: null, note: null })
    // ⚠ The board cannot tell the difference: same key, same label.
    expect((await distributionParty(cycle.id, anna.id)).party.delivery).toEqual(groupBefore)

    // A link added now is an inheritance source: the bundle with no place takes the
    // linked friend's (open round).
    const boss = await makeFriend('Boss')
    await submitOk(boss, cycle.id, product.id, { pickup_location_id: fx.domcek.id })
    const linked = await admin(`/api/pickup-locations/${row.id}`, { method: 'patch', data: { friend_id: boss.id } })
    expect(linked.status()).toBe(200)
    expect(pickupOf(await orderRow(cycle.id, anna.id))).toEqual({ collector: row.id, location: fx.domcek.id, note: null })

    const toPlace = await admin(`/api/pickup-locations/${row.id}`, { method: 'patch', data: { kind: 'place' } })
    expect(toPlace.status()).toBe(200)
    expect(await toPlace.json()).toMatchObject({ kind: 'place', friend_id: null })
    expect(pickupOf(await orderRow(cycle.id, anna.id))).toEqual({ collector: null, location: row.id, note: null })
    expect((await distributionParty(cycle.id, anna.id)).party.delivery).toEqual(groupBefore)
  })

  test('DELETE of a person somebody named DEACTIVATES it — a collector reference counts', async () => {
    const res = await admin(`/api/pickup-locations/${fx.janRow.id}`, { method: 'delete' })
    expect(res.status()).toBe(204)
    const row = (await allRows()).find((r) => r.id === fx.janRow.id)
    expect(row, 'the row survives: Maja still points at it').toBeTruthy()
    expect(row.active).toBe(0)
    // …and it still names itself on the party that chose it.
    expect((await orderRow(fx.cycle.id, fx.maja.id)).pickup_collector_name).toBe(fx.janRow.name)

    // Re-activate for §6.
    expect((await admin(`/api/pickup-locations/${fx.janRow.id}`, { method: 'patch', data: { active: true } })).status()).toBe(200)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§6 the hand-over message', () => {
  test('the bag is filed under the PLACE\'s segment, and the friend is told the PERSON — never sent to the drop-off place', async () => {
    // Maja: collector Jan, bundle at Domček (§3 left it there).
    const before = await orderRow(fx.cycle.id, fx.maja.id)
    expect(pickupOf(before)).toEqual({ collector: fx.janRow.id, location: fx.domcek.id, note: null })

    const board = await distributionParty(fx.cycle.id, fx.maja.id)
    for (const item of board.party.items) {
      expect((await admin(`/api/order-items/${item.id}/packed`, { method: 'patch' })).status()).toBe(200)
    }
    expect((await admin(`/api/orders/${before.id}/packed`, { method: 'patch' })).status(), 'order packed').toBe(200)
    const handed = await admin(`/api/orders/${before.id}/handed-over`, { method: 'patch', data: { handed_over: true } })
    expect(handed.status(), 'hand-over').toBe(200)
    const body = await handed.json()
    expect(body.queued_notifications).toBe(1)

    const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bratislava', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(`${String(body.order.handed_over_at).replace(' ', 'T')}Z`))
    const res = await admin('/api/notifications', {
      params: { cycle_id: String(fx.cycle.id), segment_key: `handed_over:pickup:${fx.domcek.id}:${day}` },
    })
    expect(res.status()).toBe(200)
    const rows = (await res.json()).rows.filter((r) => r.recipient_kind === 'friend' && r.recipient_id === fx.maja.id)
    expect(rows, 'one row, in the PLACE\'s segment').toHaveLength(1)
    expect(rows[0].body).toContain(fx.janRow.name)
    expect(rows[0].body, 'Maja does not go to the place the bundle was dropped at').not.toContain(fx.domcek.name)
    expect(rows[0].body, 'no literal placeholder left').not.toMatch(/\{[a-zá-ž]+\}/i)

    // Un-hand it again so §7 reads the fixture as §3 left it.
    expect((await admin(`/api/orders/${before.id}/handed-over`, { method: 'patch', data: { handed_over: false } })).status()).toBe(200)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
test.describe('§7 the screens', () => {
  async function adminUi(page) {
    await page.goto('/admin/login')
    await page.fill('input[type="password"]', ADMIN_PASSWORD)
    await page.click('button[type="submit"]')
    await page.waitForURL(/\/admin\/dashboard/, { timeout: 15_000 })
  }

  test('the label prints who ordered, whom to hand it to, and where', async ({ page }) => {
    await adminUi(page)
    await page.goto(`/admin/cycle/${fx.cycle.id}/labels`)
    const label = page.locator('[data-testid="label"]').filter({ hasText: fx.maja.name })
    await expect(label).toBeVisible({ timeout: 15_000 })
    await expect(label.getByTestId('label-collector')).toHaveText(`Odovzdať: ${fx.janRow.name}`)
    await expect(label).toContainText(`Odber: ${fx.domcek.name}`)
    // Jan collects for himself ⇒ no „Odovzdať" line on his own sticker.
    const own = page.locator('[data-testid="label"]').filter({ hasText: fx.jan.name }).filter({ hasNotText: 'Odovzdať' })
    await expect(own).toHaveCount(1)
  })

  test('Settings: two sections; „Je to osoba" moves a row (behind a confirm) and the friend link is saved', async ({ page }) => {
    const row = await makeRow('UI premenlivy')
    await adminUi(page)
    await page.goto('/admin/settings')
    const places = page.getByTestId('pickup-section-place')
    const people = page.getByTestId('pickup-section-person')
    await expect(places.getByTestId(`pickup-row-${row.id}`)).toBeVisible({ timeout: 15_000 })
    await expect(people.getByTestId(`pickup-row-${fx.janRow.id}`)).toBeVisible()
    // A place has no friend link control.
    await expect(page.getByTestId(`pickup-friend-${row.id}`)).toHaveCount(0)

    // Dismissed confirm ⇒ nothing moves.
    page.once('dialog', (d) => d.dismiss())
    await places.getByTestId(`pickup-row-${row.id}`).locator('button').first().click()
    await page.getByTestId(`pickup-kind-${row.id}`).click()
    await expect(places.getByTestId(`pickup-row-${row.id}`)).toBeVisible()
    expect((await allRows()).find((r) => r.id === row.id).kind, 'read back: still a place').toBe('place')

    page.once('dialog', (d) => d.accept())
    await places.getByTestId(`pickup-row-${row.id}`).locator('button').first().click()
    await page.getByTestId(`pickup-kind-${row.id}`).click()
    await expect(people.getByTestId(`pickup-row-${row.id}`)).toBeVisible()
    await expect(places.getByTestId(`pickup-row-${row.id}`)).toHaveCount(0)

    await page.getByTestId(`pickup-friend-${row.id}`).selectOption(String(fx.olga.id))
    await expect.poll(async () => (await allRows()).find((r) => r.id === row.id))
      .toMatchObject({ kind: 'person', friend_id: fx.olga.id })
    await expect(page.getByTestId(`pickup-friend-${row.id}`)).toHaveValue(String(fx.olga.id))
  })

  test('the admin\'s second pill places the whole bundle from one row', async ({ page }) => {
    await adminUi(page)
    await page.goto(`/admin/cycle/${fx.cycle.id}`)
    await page.getByRole('tab', { name: 'Objednávky' }).click()
    const first = page.getByTestId(`pickup-select-${fx.maja.id}`)
    await expect(first).toBeVisible({ timeout: 15_000 })
    await expect(first).toHaveValue(String(fx.janRow.id))
    const place = page.getByTestId(`pickup-place-select-${fx.maja.id}`)
    await expect(place).toHaveValue(String(fx.domcek.id))
    // A party without a collector has no second pill.
    await expect(page.getByTestId(`pickup-place-select-${fx.jan.id}`)).toHaveCount(0)

    await place.selectOption(String(fx.skolka.id))
    await expect(page.getByTestId(`pickup-place-select-${fx.lena.id}`)).toHaveValue(String(fx.skolka.id))
    expect(pickupOf(await orderRow(fx.cycle.id, fx.lena.id))).toEqual({ collector: fx.janRow.id, location: fx.skolka.id, note: null })
    expect(pickupOf(await orderRow(fx.cycle.id, fx.maja.id))).toEqual({ collector: fx.janRow.id, location: fx.skolka.id, note: null })
  })

  test('the friend\'s picker lists places and people under two headings, and picking a person submits a collector', async ({ page }) => {
    const cycle = await makeCycle('ui')
    const product = await addProduct(cycle.id)
    const zita = await makeFriend('Zita')
    await seedCart(zita, cycle.id, product.id)

    await page.setViewportSize({ width: 378, height: 900 })
    await page.addInitScript((value) => {
      localStorage.clear()
      localStorage.setItem('gorifi_friend_auth', value)
    }, JSON.stringify({ friendId: zita.id, friendName: zita.name, token: zita.token, expiresAt: Date.now() + 24 * 60 * 60 * 1000 }))
    // The feed is stubbed to this file's own rows: the table is global, and the test
    // is about the two groups, not about whatever other files left active.
    const feed = [fx.domcek, fx.skolka, fx.janRow].map((r) => ({ ...r, friend_id: undefined }))
    await page.route('**/api/pickup-locations*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feed) }))

    await portalGotoCycle(page, cycle.id)
    await page.locator('.app .cartbar').getByRole('button', { name: 'Odoslať' }).click()
    const section = page.getByRole('dialog').getByTestId('pickup-section')
    await expect(section).toBeVisible()
    await expect(section.getByTestId('pickup-group-heading')).toHaveText(['Odberné miesto', 'Prevzatie od priateľa'])
    // Places, then people, then „Iné" — the radio rows in DOM order.
    await expect(section.locator('label')).toHaveText([
      new RegExp(fx.domcek.name), new RegExp(fx.skolka.name), new RegExp(fx.janRow.name), /Iné/,
    ])

    await section.locator('label').filter({ hasText: fx.janRow.name }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Potvrdiť a odoslať' }).click()
    await expect(page.getByRole('dialog')).toContainText('Hotovo!')

    const row = await orderRow(cycle.id, zita.id)
    expect(pickupOf(row).collector).toBe(fx.janRow.id)
    expect(row.status).toBe('submitted')
  })
})
