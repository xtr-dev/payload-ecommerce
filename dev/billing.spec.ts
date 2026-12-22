import type { Payload, PayloadRequest } from 'payload'

import { createLocalReq, getPayload, handleEndpoints } from 'payload'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getRelationshipId } from '../src/lib/relationships.js'
import { backfillOrderLedger } from '../src/lib/orderLedger.js'
import { refundOrder, SKIP_ORDER_SYNC } from '../src/billing/index.js'
import config, { buildBillingTestConfig, paidTransitions } from './payload.billing.config.js'

/**
 * The `@xtr-dev/payload-ecommerce/billing` entry (see payload.billing.config.ts): payments get an
 * `order`, a payment's status drives the order, a late payment for a cancelled order is refunded,
 * and admins refund an order through `POST /api/orders/:id/refund`.
 */

let payload: Payload
let admin: Record<string, unknown> & { id: number | string }
let customer: Record<string, unknown> & { id: number | string }

const address = { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'Test', lastName: 'Customer' }

let sequence = 0

const payloadMinor = Number(
  (JSON.parse(readFileSync(new URL('../node_modules/payload/package.json', import.meta.url), 'utf8')) as { version: string })
    .version.split('.')[1],
)

/**
 * Billing's `refundPayment` (0.16.0) fails on Postgres with a Payload older than 3.47: its row lock
 * on the payment (`payload.db.updateOne` with only `updatedAt`) is written as a whole row there and
 * fails with `null value in column "provider"`. That is a billing problem, not one of this entry,
 * so the tests that need a refund are skipped in that combination. The rest still run.
 */
const refundTest = (name: string, run: () => Promise<void>) =>
  test(name, async (context) => {
    if (payload.db.name === 'postgres' && payloadMinor < 47) {
      context.skip()
      return
    }
    await run()
  })

/** An order of 2 units of a new product with 10 in stock, with a new coupon applied. */
const placeOrder = async () => {
  sequence += 1
  const product = await payload.create({
    collection: 'products',
    data: {
      inventory: { quantity: 10, trackQuantity: true },
      price: 2000,
      slug: `billing-product-${sequence}`,
      status: 'active',
      title: `Billing Product ${sequence}`,
    },
  })
  const coupon = await payload.create({
    collection: 'coupons',
    data: { code: `BILLING${sequence}`, status: 'active', type: 'fixed', value: 500 },
  })
  const order = await payload.create({
    collection: 'orders',
    data: {
      coupon: coupon.id,
      customerEmail: 'customer@example.com',
      items: [{ price: 2000, product: product.id, quantity: 2, total: 4000 }],
      paymentStatus: 'pending',
      shippingAddress: address,
      status: 'pending',
      subtotal: 4000,
      total: 3500,
    },
  })
  return { coupon, order, product }
}

const stockOf = async (productId: number | string) =>
  (await payload.findByID({ collection: 'products', depth: 0, id: productId })).inventory.quantity

const usageOf = async (couponId: number | string) =>
  (await payload.findByID({ collection: 'coupons', depth: 0, id: couponId })).usageCount

const readOrder = (id: number | string) => payload.findByID({ collection: 'orders', depth: 0, id })

const createPayment = (orderId: number | string, amount = 3500) =>
  payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', order: orderId, provider: 'test', status: 'pending' },
  })

const setPaymentStatus = (id: number | string, status: string) =>
  payload.update({ collection: 'payments', data: { status }, id })

/** A paid order: placed, then its payment succeeded. */
const paidOrder = async () => {
  const placed = await placeOrder()
  const payment = await createPayment(placed.order.id)
  await setPaymentStatus(payment.id, 'succeeded')
  return { ...placed, payment }
}

/** Calls the refund endpoint of the orders collection as `user` (none for a visitor). */
const callRefund = async (orderId: number | string, user?: Record<string, unknown>, body?: Record<string, unknown>) => {
  const endpoint = (payload.collections.orders.config.endpoints || []).find(
    (candidate) => candidate.path === '/:id/refund' && candidate.method === 'post',
  )
  if (!endpoint) {
    throw new Error('The orders collection has no refund endpoint')
  }
  const req = (await createLocalReq({ user: user as never }, payload)) as PayloadRequest
  req.routeParams = { id: String(orderId) }
  if (body) {
    req.json = async () => body
  }
  const response = await endpoint.handler(req)
  return { body: (await response.json()) as Record<string, any>, status: response.status }
}

/** Waits for work that runs after a commit (the late-payment refund) to be stored. */
const waitFor = async (check: () => Promise<boolean>) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Condition not met in time')
}

beforeAll(async () => {
  payload = await getPayload({ config })
  admin = await payload.create({ collection: 'users', data: { email: 'admin@example.com', password: 'test', role: 'admin' } })
  customer = await payload.create({
    collection: 'users',
    data: { email: 'customer@example.com', password: 'test', role: 'customer' },
  })
  admin = { ...admin, collection: 'users' }
  customer = { ...customer, collection: 'users' }
  // Starting Payload on MongoDB while the other test files start theirs can take longer than the default 30 seconds.
}, 120_000)

afterAll(async () => {
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

describe('payment status drives the order', () => {
  test('a payment has an order relationship', async () => {
    const { order } = await placeOrder()
    const payment = await createPayment(order.id)
    expect(String(getRelationshipId(payment.order))).toBe(String(order.id))
  })

  test('a succeeded payment marks the order paid and processing', async () => {
    const { order, payment, product } = await paidOrder()
    const after = await readOrder(order.id)
    expect(after).toMatchObject({ paymentMethod: 'test', paymentStatus: 'paid', status: 'processing' })
    expect(String(after.paymentId)).toBe(String(payment.providerId))
    // Paying takes nothing more: the order took its stock when it was placed.
    expect(await stockOf(product.id)).toBe(8)
  })

  test('a failed payment cancels the order and releases stock and coupon use', async () => {
    const { coupon, order, product } = await placeOrder()
    expect(await stockOf(product.id)).toBe(8)
    expect(await usageOf(coupon.id)).toBe(1)
    const payment = await createPayment(order.id)
    await setPaymentStatus(payment.id, 'failed')
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'failed', status: 'cancelled' })
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)
  })

  test('a payment without an order changes no order', async () => {
    const payment = await payload.create({
      collection: 'payments',
      data: { amount: 100, currency: 'EUR', provider: 'test', status: 'pending' },
    })
    await expect(setPaymentStatus(payment.id, 'succeeded')).resolves.toMatchObject({ status: 'succeeded' })
  })
})

describe('an order stored in major units before the switch to cents', () => {
  /** An order as an older version stored it, written through the adapter: its amounts have decimals. */
  const storeLegacyOrder = async () => {
    sequence += 1
    const product = await payload.create({
      collection: 'products',
      data: { price: 2000, slug: `legacy-product-${sequence}`, status: 'active', title: `Legacy Product ${sequence}` },
    })
    const now = new Date().toISOString()
    return payload.db.create({
      collection: 'orders',
      data: {
        createdAt: now,
        items: [{ id: randomBytes(12).toString('hex'), price: 19.99, product: product.id, quantity: 2, total: 39.98 }],
        orderNumber: `LEGACY-${sequence}`,
        paymentStatus: 'pending',
        shippingAddress: address,
        status: 'pending',
        subtotal: 39.98,
        total: 39.98,
        updatedAt: now,
      },
    })
  }

  test('a succeeded payment still marks it paid: its unchanged amounts do not block the update', async () => {
    const order = await storeLegacyOrder()
    // The checkout created this payment before the upgrade, with the total times 100.
    const payment = await payload.create({
      collection: 'payments',
      context: { [SKIP_ORDER_SYNC]: true },
      data: { amount: 3998, currency: 'EUR', order: order.id, provider: 'test', status: 'pending' },
    })
    await setPaymentStatus(payment.id, 'succeeded')
    expect(await readOrder(order.id)).toMatchObject({ paymentMethod: 'test', paymentStatus: 'paid', status: 'processing', total: 39.98 })
  })

  test('UPGRADING.md: an order that stayed pending is repaired by writing what billing would have written', async () => {
    const order = await storeLegacyOrder()
    // What an earlier build left: the payment succeeded, its order update failed, the order stayed pending.
    const payment = await payload.create({
      collection: 'payments',
      context: { [SKIP_ORDER_SYNC]: true },
      data: { amount: 3998, currency: 'EUR', order: order.id, provider: 'test', status: 'succeeded' },
    })
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })

    // The recovery of UPGRADING.md, for every succeeded payment whose order is pending.
    const { docs: payments } = await payload.find({
      collection: 'payments',
      depth: 0,
      pagination: false,
      where: { and: [{ status: { equals: 'succeeded' } }, { order: { exists: true } }] },
    })
    for (const succeeded of payments) {
      const orderId = getRelationshipId(succeeded.order)
      const linked = orderId === undefined ? null : await payload.findByID({ collection: 'orders', depth: 0, disableErrors: true, id: orderId })
      if (linked?.status === 'pending') {
        await payload.update({
          collection: 'orders',
          data: { paymentId: String(succeeded.providerId), paymentMethod: succeeded.provider, paymentStatus: 'paid', status: 'processing' },
          id: linked.id,
        })
      }
    }
    expect(await readOrder(order.id)).toMatchObject({ paymentId: String(payment.providerId), paymentStatus: 'paid', status: 'processing' })
  })
})

describe('the payment amount', () => {
  test('a payment for an order may be for at most what is left to pay, in cents', async () => {
    const placed = await placeOrder()
    // The checkout of a shop in major units multiplied the total by 100.
    await expect(createPayment(placed.order.id, 350000)).rejects.toThrow(/payment amount \(350000\) is more than order .* has left to pay \(3500\)/)
    await expect(createPayment(placed.order.id, 0)).rejects.toThrow(/whole number of cents above 0/)
    await expect(createPayment(placed.order.id, 12.5)).rejects.toThrow(/whole number of cents above 0/)
    expect((await payload.count({ collection: 'payments', where: { order: { equals: placed.order.id } } })).totalDocs).toBe(0)
    await expect(createPayment(placed.order.id)).resolves.toMatchObject({ amount: 3500 })
  })

  test('an update that changes the amount or links another order is checked; a status change is not', async () => {
    const placed = await placeOrder()
    const payment = await createPayment(placed.order.id)
    await expect(payload.update({ collection: 'payments', data: { amount: 3501 }, id: payment.id })).rejects.toThrow(/has left to pay \(3500\)/)
    // Linking another payment to the order is checked too; an open payment holds nothing by default.
    const unlinked = await payload.create({ collection: 'payments', data: { amount: 3600, currency: 'EUR', provider: 'test', status: 'pending' } })
    await expect(payload.update({ collection: 'payments', data: { order: placed.order.id }, id: unlinked.id })).rejects.toThrow(/has left to pay \(3500\)/)
    await expect(payload.update({ collection: 'payments', data: { amount: 3500, order: placed.order.id }, id: unlinked.id })).resolves.toMatchObject({ amount: 3500 })
    await expect(payload.update({ collection: 'payments', data: { amount: 3400 }, id: payment.id })).resolves.toMatchObject({ amount: 3400 })
    await expect(setPaymentStatus(payment.id, 'succeeded')).resolves.toMatchObject({ status: 'succeeded' })
  })

  test('a write with SKIP_ORDER_SYNC is not checked', async () => {
    const placed = await placeOrder()
    const payment = await payload.create({
      collection: 'payments',
      context: { [SKIP_ORDER_SYNC]: true },
      data: { amount: 1000, currency: 'EUR', order: placed.order.id, provider: 'test', status: 'pending' },
    })
    expect(payment.amount).toBe(1000)
  })
})

describe('POST /api/orders/:id/refund', () => {
  refundTest('an admin refunds a paid order in full; stock and coupon use come back once', async () => {
    const { coupon, order, payment, product } = await paidOrder()
    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(200)
    expect(body.refunds[0].status).toBe('succeeded')
    expect(body.order).toMatchObject({ amountDue: 3500, amountPaid: 3500, amountRefunded: 3500, paymentStatus: 'refunded', status: 'refunded' })
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('refunded')
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)

    // Clicked again after it finished: the same refund, nothing given back twice.
    const again = await callRefund(order.id, admin)
    expect(again.status).toBe(200)
    expect(again.body.refunds[0].id).toBe(body.refunds[0].id)
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)
    const { totalDocs } = await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })
    expect(totalDocs).toBe(1)
  })

  refundTest('a double click returns the same refund', async () => {
    const { order, payment, product } = await paidOrder()
    const [first, second] = await Promise.all([callRefund(order.id, admin), callRefund(order.id, admin)])
    const succeeded = [first, second].filter((result) => result.status === 200)
    expect(succeeded.length).toBeGreaterThan(0)
    for (const result of [first, second]) {
      // A loser of the race is either given the winner's refund or told to try again; never a second refund.
      expect([200, 409]).toContain(result.status)
    }
    expect(new Set(succeeded.map((result) => String(result.body.refunds[0].id))).size).toBe(1)
    const { totalDocs } = await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })
    expect(totalDocs).toBe(1)
    expect(await stockOf(product.id)).toBe(10)
  })

  refundTest('a partial refund leaves the order paid; the order refund refunds the rest', async () => {
    const { order, payment, product } = await paidOrder()
    const { refundPayment } = await import('@xtr-dev/payload-billing')
    await refundPayment(payload, { amount: 1000, paymentId: payment.id, reason: 'other' })
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('partially_refunded')
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
    expect(await stockOf(product.id)).toBe(8)

    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(200)
    expect(body.order).toMatchObject({ amountDue: 3500, amountPaid: 3500, amountRefunded: 3500, paymentStatus: 'refunded', status: 'refunded' })
    const refunds = await payload.find({ collection: 'refunds', where: { payment: { equals: payment.id } } })
    expect(refunds.docs.map((refund) => refund.amount).sort((a, b) => a - b)).toEqual([1000, 2500])
    expect(await stockOf(product.id)).toBe(10)
  })

  test('an order without a paid payment answers 409', async () => {
    const { order } = await placeOrder()
    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(409)
    expect(body.error).toBeTruthy()
  })

  test('an unknown order answers 404', async () => {
    const { status } = await callRefund(payload.db.defaultIDType === 'number' ? 999999 : '0123456789abcdef01234567', admin)
    expect(status).toBe(404)
  })

  test('a customer, even the one who placed the order, and a visitor get 403', async () => {
    const { order } = await paidOrder()
    await payload.update({ collection: 'orders', data: { user: customer.id }, id: order.id })
    expect((await callRefund(order.id, customer)).status).toBe(403)
    expect((await callRefund(order.id)).status).toBe(403)
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
  })

  refundTest('an order whose payment was refunded elsewhere answers 409', async () => {
    const { order, payment } = await paidOrder()
    const { refundPayment } = await import('@xtr-dev/payload-billing')
    await refundPayment(payload, { paymentId: payment.id, reason: 'other' })
    // Refunded outside the endpoint, the order is still refunded by the payment sync.
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'refunded', status: 'refunded' })
    expect((await callRefund(order.id, admin)).status).toBe(409)
  })
})

describe('a payment that succeeds for a cancelled order', () => {
  refundTest('is refunded once, and the stock and coupon use are not released twice', async () => {
    const { coupon, order, product } = await placeOrder()
    const payment = await createPayment(order.id)
    await payload.update({ collection: 'orders', data: { status: 'cancelled' }, id: order.id })
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)

    await setPaymentStatus(payment.id, 'succeeded')
    await waitFor(async () => (await payload.findByID({ collection: 'payments', id: payment.id })).status === 'refunded')

    const refunds = await payload.find({ collection: 'refunds', where: { payment: { equals: payment.id } } })
    expect(refunds.totalDocs).toBe(1)
    expect(refunds.docs[0].amount).toBe(3500)
    expect(await readOrder(order.id)).toMatchObject({ amountPaid: 3500, amountRefunded: 3500, paymentStatus: 'refunded', status: 'cancelled' })
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)

    // The provider reports the same status again: no second refund.
    await payload.update({ collection: 'payments', data: { status: 'refunded' }, id: payment.id })
    expect(await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).toMatchObject({
      totalDocs: 1,
    })
  })
})

describe('a host without the entry', () => {
  test('payments have no order field and orders keep their fields and endpoints', async () => {
    const without = await buildBillingTestConfig({ withEntry: false })
    const withEntry = await config
    const payments = without.collections.find((collection) => collection.slug === 'payments')!
    const orders = without.collections.find((collection) => collection.slug === 'orders')!
    expect(payments.fields.some((field) => 'name' in field && field.name === 'order')).toBe(false)
    expect((orders.endpoints || []).some((endpoint) => endpoint.path === '/:id/refund')).toBe(false)
    expect(orders.fields.some((field) => 'name' in field && field.name === 'refundOrder')).toBe(false)

    // The entry only adds: every field of orders without it is there with it, unchanged.
    const ordersWith = withEntry.collections.find((collection) => collection.slug === 'orders')!
    const names = (fields: typeof orders.fields) => fields.map((field) => ('name' in field ? field.name : field.type))
    expect(names(ordersWith.fields).filter((name) => name !== 'refundOrder')).toEqual(names(orders.fields))
  })
})

/** A paid order placed by `user`. */
const paidOrderOf = async (user: { id: number | string }) => {
  const placed = await placeOrder()
  await payload.update({ collection: 'orders', data: { user: user.id }, id: placed.order.id })
  const payment = await createPayment(placed.order.id)
  await setPaymentStatus(payment.id, 'succeeded')
  return { ...placed, payment }
}

/** The order, its payment, stock and coupon use, as one value to compare. */
const snapshot = async (placed: Awaited<ReturnType<typeof placeOrder>>, paymentId: number | string) => {
  const order = await readOrder(placed.order.id)
  const payment = await payload.findByID({ collection: 'payments', depth: 0, id: paymentId })
  const { totalDocs: refunds } = await payload.count({ collection: 'refunds', where: { payment: { equals: paymentId } } })
  return {
    order: `${order.status}/${order.paymentStatus}`,
    payment: payment.status,
    refunds,
    stock: await stockOf(placed.product.id),
    usage: await usageOf(placed.coupon.id),
  }
}

/** Runs a write again after a transient MongoDB write conflict, as a provider redelivers a webhook. */
const retryConflict = async <T>(write: () => Promise<T>): Promise<T | undefined> => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      return await write()
    } catch (error) {
      if (!/WriteConflict|write conflict|TransientTransactionError|Write conflict/i.test(String((error as Error)?.message) + JSON.stringify(error))) {
        throw error
      }
    }
  }
}

describe('review of PR #93', () => {
  // Blocking 1: on Postgres the sync wrote `processing` over a cancel that committed in between.
  refundTest('a payment that succeeds while an admin cancels ends consistent, in both orders', async () => {
    for (const cancelFirst of [false, true, false, true]) {
      const placed = await placeOrder()
      const payment = await createPayment(placed.order.id)
      const pay = () => retryConflict(() => setPaymentStatus(payment.id, 'succeeded'))
      const cancel = () =>
        retryConflict(() =>
          payload.update({ collection: 'orders', data: { status: 'cancelled' }, id: placed.order.id, overrideAccess: false, user: admin }),
        )
      await Promise.allSettled(cancelFirst ? [cancel(), pay()] : [pay(), cancel()])
      let state = await snapshot(placed, payment.id)
      // A late-payment refund runs after the commit; give it the time it needs.
      for (let wait = 0; wait < 50 && state.order.startsWith('cancelled') && state.payment !== 'refunded'; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        state = await snapshot(placed, payment.id)
      }
      const kept = { order: 'processing/paid', payment: 'succeeded', refunds: 0, stock: 8, usage: 1 }
      const refunded = { order: 'cancelled/refunded', payment: 'refunded', refunds: 1, stock: 10, usage: 0 }
      // When the payment's sync commits before the cancel starts, the admin cancels a paid order:
      // stock and coupon go back, the money stays until an admin refunds the order.
      const cancelledPaid = { order: 'cancelled/paid', payment: 'succeeded', refunds: 0, stock: 10, usage: 0 }
      expect([kept, refunded, cancelledPaid]).toContainEqual(state)
    }
  })

  // Blocking 2: a customer attached a failed payment to someone else's order and cancelled it.
  test("a customer cannot cancel another customer's order with a payment of their own", async () => {
    const victim = await placeOrder()
    await payload.update({ collection: 'orders', data: { user: customer.id }, id: victim.order.id })
    const intruder = await payload.create({ collection: 'users', data: { email: `intruder-${sequence}@example.com`, password: 'test', role: 'customer' } })
    const created = await payload
      .create({
        collection: 'payments',
        data: { amount: 3500, currency: 'EUR', order: victim.order.id, provider: 'test', status: 'failed' },
        overrideAccess: false,
        user: { ...intruder, collection: 'users' },
      })
      .catch(() => null)
    if (created) {
      expect(created.order ?? null).toBeNull()
    }
    expect(await readOrder(victim.order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })
    expect(await stockOf(victim.product.id)).toBe(8)
  })

  // Blocking 3: with billing 0.16's default access a customer marked their own payment succeeded.
  test('a customer who marks their own payment succeeded does not make the order paid', async () => {
    const placed = await placeOrder()
    await payload.update({ collection: 'orders', data: { user: customer.id }, id: placed.order.id })
    const payment = await createPayment(placed.order.id)
    await payload
      .update({ collection: 'payments', data: { status: 'succeeded' }, id: payment.id, overrideAccess: false, user: customer })
      .catch(() => null)
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })
  })

  test('an admin who marks a payment succeeded through the API does make the order paid', async () => {
    const placed = await placeOrder()
    const payment = await createPayment(placed.order.id)
    await payload.update({ collection: 'payments', data: { status: 'succeeded' }, id: payment.id, overrideAccess: false, user: admin })
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
  })

  // Blocking 4: on a host where customers may update their own orders, the default let them refund.
  test('a customer who may update their own order still cannot refund it', async () => {
    const { order } = await paidOrderOf(customer)
    expect((await callRefund(order.id, customer)).status).toBe(403)
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
  })

  // Blocking 5: with two succeeded payments a second click refunded the other one.
  refundTest('one call refunds every paid payment of the order; a second call refunds nothing more', async () => {
    const placed = await placeOrder()
    const first = await createPayment(placed.order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    const second = await createPayment(placed.order.id, 1500)
    await setPaymentStatus(second.id, 'succeeded')

    const one = await callRefund(placed.order.id, admin)
    expect(one.status).toBe(200)
    expect(one.body.refunds).toHaveLength(2)
    const two = await callRefund(placed.order.id, admin)
    expect(two.status).toBe(200)
    expect(two.body.refunds.map((refund: { id: unknown }) => String(refund.id)).sort()).toEqual(
      one.body.refunds.map((refund: { id: unknown }) => String(refund.id)).sort(),
    )
    for (const payment of [first, second]) {
      expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(1)
      expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('refunded')
    }
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'refunded', status: 'refunded' })
    expect(await stockOf(placed.product.id)).toBe(10)
  })

  refundTest('a refund that failed does not block a new attempt', async () => {
    const { order, payment } = await paidOrder()
    const { refundPayment } = await import('@xtr-dev/payload-billing')
    const failed = await refundPayment(payload, {
      idempotencyKey: `order-${order.id}-payment-${payment.id}`,
      metadata: { testScenario: 'refund-failed' },
      paymentId: payment.id,
      reason: 'other',
    })
    expect(failed.status).toBe('failed')
    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(200)
    expect(body.refunds[0].status).toBe('succeeded')
    expect(String(body.refunds[0].id)).not.toBe(String(failed.id))
    expect(await readOrder(order.id)).toMatchObject({ status: 'refunded' })
  })

  test('the button asks the endpoint whether the user may refund', async () => {
    const { order } = await paidOrderOf(customer)
    const endpoint = (payload.collections.orders.config.endpoints || []).find(
      (candidate) => candidate.path === '/:id/refund' && candidate.method === 'get',
    )!
    const ask = async (user?: Record<string, unknown>) => {
      const req = (await createLocalReq({ user: user as never }, payload)) as PayloadRequest
      req.routeParams = { id: String(order.id) }
      return (await (await endpoint.handler(req)).json()) as { allowed: boolean }
    }
    expect(await ask(admin)).toEqual({ allowed: true })
    expect(await ask(customer)).toEqual({ allowed: false })
    expect(await ask()).toEqual({ allowed: false })
  })
})

/** Sends a request through Payload's REST handler, as a browser or a script does. */
const rest = async (method: string, path: string, body?: unknown, token?: string) => {
  const response = await handleEndpoints({
    config,
    request: new Request(`http://localhost:3000/api${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...(token ? { Authorization: `JWT ${token}` } : {}) },
      method,
    }),
  })
  return { body: (await response.json().catch(() => null)) as Record<string, any> | null, status: response.status }
}

/** Sends a GraphQL request through Payload's GraphQL route. */
const graphql = async (query: string, token: string) => {
  const { GRAPHQL_POST } = await import('@payloadcms/next/routes')
  const response = await GRAPHQL_POST(config)(
    new Request('http://localhost:3000/api/graphql', {
      body: JSON.stringify({ query }),
      headers: { Authorization: `JWT ${token}`, 'content-type': 'application/json' },
      method: 'POST',
    }),
  )
  return (await response.json().catch(() => null)) as Record<string, any> | null
}

const loginToken = async (email: string) => (await rest('POST', '/users/login', { email, password: 'test' })).body?.token as string

describe('second review of PR #93: writes over REST and GraphQL', () => {
  test('a customer cannot mark their own payment succeeded over REST', async () => {
    const placed = await placeOrder()
    await payload.update({ collection: 'orders', data: { user: customer.id }, id: placed.order.id })
    const payment = await createPayment(placed.order.id)
    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded' }, await loginToken('customer@example.com'))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('pending')
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })

    // Cancelling the order later does not refund anything either.
    await payload.update({ collection: 'orders', data: { status: 'cancelled' }, id: placed.order.id })
    expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(0)
  })

  test("a customer cannot fail another customer's payment over REST", async () => {
    const victim = await placeOrder()
    const payment = await createPayment(victim.order.id)
    const intruder = await payload.create({ collection: 'users', data: { email: 'intruder-rest@example.com', password: 'test', role: 'customer' } })
    const token = await loginToken(intruder.email)
    const created = await rest('POST', '/payments', { amount: 3500, currency: 'EUR', order: victim.order.id, provider: 'test', status: 'failed' }, token)
    expect(created.body?.doc?.order ?? null).toBeNull()
    const patched = await rest('PATCH', `/payments/${payment.id}`, { status: 'failed' }, token)
    expect(patched.status).toBeGreaterThanOrEqual(400)
    expect(await readOrder(victim.order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })
    expect(await stockOf(victim.product.id)).toBe(8)
  })

  test('a customer cannot mark their payment succeeded over GraphQL', async () => {
    const placed = await placeOrder()
    const payment = await createPayment(placed.order.id)
    const id = typeof payment.id === 'number' ? payment.id : JSON.stringify(payment.id)
    const result = await graphql(`mutation { updatePayment(id: ${id}, data: { status: succeeded }) { id status } }`, await loginToken('customer@example.com'))
    expect(result?.errors?.length ?? 0).toBeGreaterThan(0)
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('pending')
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })
  })

  test('an admin marks a payment succeeded over REST, and the order is paid', async () => {
    const placed = await placeOrder()
    const payment = await createPayment(placed.order.id)
    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded' }, await loginToken('admin@example.com'))
    expect(response.status).toBe(200)
    expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
  })
})

describe('third review of PR #93: invoice links', () => {
  test("a customer's invoice that links another customer's payment does not stop that order being paid", async () => {
    const victim = await placeOrder()
    await payload.update({ collection: 'orders', data: { user: admin.id }, id: victim.order.id })
    const payment = await createPayment(victim.order.id)
    await rest(
      'POST',
      '/invoices',
      {
        billingAddress: { city: 'A', country: 'NL', line1: '1', postalCode: '1' },
        currency: 'EUR',
        customer: customer.id,
        customerInfo: { email: 'customer@example.com', name: 'Customer' },
        items: [{ description: 'x', quantity: 1, unitAmount: 1 }],
        payment: payment.id,
        status: 'open',
      },
      await loginToken('customer@example.com'),
    )
    await setPaymentStatus(payment.id, 'succeeded')
    expect(await readOrder(victim.order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
  })

  test('a payment status change by a customer is refused with 403', async () => {
    const placed = await placeOrder()
    const payment = await createPayment(placed.order.id)
    const response = await rest('PATCH', `/payments/${payment.id}`, { status: 'succeeded' }, await loginToken('customer@example.com'))
    // Refused by the access rule the entry adds; the hook's own message is the second line of defence.
    expect(response.status).toBe(403)
  })
})

describe('fourth review of PR #93: refunds', () => {
  for (const owner of ['another customer', 'the customer'] as const) {
    test(`a customer cannot record a refund of ${owner}'s paid payment over REST`, async () => {
      const placed = await placeOrder()
      await payload.update({ collection: 'orders', data: { user: owner === 'the customer' ? customer.id : admin.id }, id: placed.order.id })
      const payment = await createPayment(placed.order.id)
      await setPaymentStatus(payment.id, 'succeeded')
      const token = await loginToken('customer@example.com')

      const recorded = await rest('POST', '/refunds', { amount: 3500, currency: 'EUR', payment: payment.id, reason: 'other', status: 'succeeded' }, token)
      expect(recorded.status).toBe(403)

      const pending = await rest('POST', '/refunds', { amount: 3500, currency: 'EUR', payment: payment.id, reason: 'other' }, token)
      expect(pending.status).toBe(403)
      const { processPendingRefunds } = await import('@xtr-dev/payload-billing')
      // Billing 0.16's sweep fails on MongoDB with Payload 3.37 (CastError on its `manual` field,
      // xtr-dev/payload-billing#211). The refund count below shows there is nothing to sweep anyway.
      await processPendingRefunds(payload).catch((error: unknown) => {
        if (!/Cast to Boolean failed .*manual/.test(String(error))) {
          throw error
        }
      })

      expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('succeeded')
      expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(0)
      expect(await readOrder(placed.order.id)).toMatchObject({ paymentStatus: 'paid', status: 'processing' })
      expect(await stockOf(placed.product.id)).toBe(8)
    })
  }

  refundTest('an admin may still record a refund over REST', async () => {
    const { order, payment } = await paidOrder()
    const response = await rest('POST', '/refunds', { amount: 3500, currency: 'EUR', payment: payment.id, reason: 'other' }, await loginToken('admin@example.com'))
    expect(response.status).toBe(201)
    const { processRefund } = await import('@xtr-dev/payload-billing')
    await processRefund(payload, response.body!.doc.id)
    expect(await readOrder(order.id)).toMatchObject({ status: 'refunded' })
  })
})

describe('fifth review of PR #93: every write on order-linked payments and refunds', () => {
  /** An id as a GraphQL literal: a number on SQL databases, a quoted string on MongoDB. */
  const gqlId = (id: number | string) => (typeof id === 'number' ? String(id) : JSON.stringify(id))
  const customerToken = () => loginToken('customer@example.com')

  /** A paid order of the customer, with its order-linked payment. */
  const linkedPayment = async () => {
    const placed = await paidOrderOf(customer)
    return { ...placed, before: await snapshot(placed, placed.payment.id) }
  }

  const unchanged = async (placed: Awaited<ReturnType<typeof linkedPayment>>) =>
    expect(await snapshot(placed, placed.payment.id)).toEqual(placed.before)

  /** A partial refund of an order-linked payment, made by the shop. */
  const linkedRefund = async () => {
    const placed = await paidOrderOf(customer)
    const { refundPayment } = await import('@xtr-dev/payload-billing')
    const refund = await refundPayment(payload, { amount: 100, paymentId: placed.payment.id, reason: 'other' })
    const read = () => payload.findByID({ collection: 'refunds', depth: 0, disableErrors: true, id: refund.id })
    return { ...placed, before: await read(), read, refund }
  }

  describe('payments', () => {
    /** The order is paid by its one payment only. */
    const onlyPayment = async (placed: Awaited<ReturnType<typeof linkedPayment>>) =>
      expect((await payload.count({ collection: 'payments', where: { order: { equals: placed.order.id } } })).totalDocs).toBe(1)

    test('REST POST with an order is refused', async () => {
      const placed = await linkedPayment()
      const created = await rest('POST', '/payments', { amount: 3500, currency: 'EUR', order: placed.order.id, provider: 'test', status: 'pending' }, await customerToken())
      expect(created.status).toBe(403)
      await onlyPayment(placed)
    })
    test('REST POST /:id/duplicate creates no second payment for the order', async () => {
      const placed = await linkedPayment()
      const copy = await rest('POST', `/payments/${placed.payment.id}/duplicate`, {}, await customerToken())
      expect(copy.body?.doc?.order ?? null).toBeNull()
      await onlyPayment(placed)
      await unchanged(placed)
    })
    test('REST PATCH /:id is refused', async () => {
      const placed = await linkedPayment()
      expect((await rest('PATCH', `/payments/${placed.payment.id}`, { status: 'failed' }, await customerToken())).status).toBe(403)
      await unchanged(placed)
    })
    test('REST PATCH with a where (bulk) changes nothing', async () => {
      const placed = await linkedPayment()
      await rest('PATCH', `/payments?where[id][equals]=${placed.payment.id}`, { status: 'failed' }, await customerToken())
      await unchanged(placed)
    })
    test('REST DELETE /:id is refused', async () => {
      const placed = await linkedPayment()
      expect((await rest('DELETE', `/payments/${placed.payment.id}`, undefined, await customerToken())).status).toBe(403)
      await unchanged(placed)
    })
    test('REST DELETE with a where (bulk) deletes nothing', async () => {
      const placed = await linkedPayment()
      await rest('DELETE', `/payments?where[id][equals]=${placed.payment.id}`, undefined, await customerToken())
      await unchanged(placed)
    })
    test('GraphQL updatePayment, deletePayment and duplicatePayment change nothing', async () => {
      const placed = await linkedPayment()
      const token = await customerToken()
      const id = gqlId(placed.payment.id)
      expect((await graphql(`mutation { updatePayment(id: ${id}, data: { status: failed }) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect((await graphql(`mutation { deletePayment(id: ${id}) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect((await graphql(`mutation { createPayment(data: { amount: 3500, currency: "EUR", provider: "test", order: ${gqlId(placed.order.id)} }) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      const copy = await graphql(`mutation { duplicatePayment(id: ${id}, data: {}) { id order { id } } }`, token)
      expect(copy?.data?.duplicatePayment?.order ?? null).toBeNull()
      expect((await payload.count({ collection: 'payments', where: { order: { equals: placed.order.id } } })).totalDocs).toBe(1)
      await unchanged(placed)
    })
  })

  describe('refunds', () => {
    refundTest('REST POST for an order-linked payment is refused', async () => {
      const placed = await linkedPayment()
      expect((await rest('POST', '/refunds', { amount: 100, currency: 'EUR', payment: placed.payment.id, reason: 'other' }, await customerToken())).status).toBe(403)
      await unchanged(placed)
    })
    refundTest('REST POST /:id/duplicate is refused', async () => {
      const { payment, read, before, refund } = await linkedRefund()
      // The copy carries the refund's `succeeded` status, which billing 0.17 refuses from an API
      // caller with a 400 while it validates the data. That comes before the entry's own check
      // (403), which `REST POST for an order-linked payment is refused` covers.
      expect((await rest('POST', `/refunds/${refund.id}/duplicate`, {}, await customerToken())).status).toBe(400)
      expect(await read()).toEqual(before)
      expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(1)
    })
    refundTest('REST PATCH /:id is refused', async () => {
      const { read, before, refund } = await linkedRefund()
      expect((await rest('PATCH', `/refunds/${refund.id}`, { status: 'failed' }, await customerToken())).status).toBe(403)
      expect(await read()).toEqual(before)
    })
    refundTest('REST PATCH with a where (bulk) changes nothing', async () => {
      const { read, before, refund } = await linkedRefund()
      await rest('PATCH', `/refunds?where[id][equals]=${refund.id}`, { status: 'failed' }, await customerToken())
      expect(await read()).toEqual(before)
    })
    refundTest('REST DELETE /:id is refused', async () => {
      const { read, before, refund } = await linkedRefund()
      expect((await rest('DELETE', `/refunds/${refund.id}`, undefined, await customerToken())).status).toBe(403)
      expect(await read()).toEqual(before)
    })
    refundTest('REST DELETE with a where (bulk) deletes nothing', async () => {
      const { read, before, refund } = await linkedRefund()
      await rest('DELETE', `/refunds?where[id][equals]=${refund.id}`, undefined, await customerToken())
      expect(await read()).toEqual(before)
    })
    refundTest('GraphQL createRefund, updateRefund, deleteRefund and duplicateRefund change nothing', async () => {
      const { payment, read, before, refund } = await linkedRefund()
      const token = await customerToken()
      const id = gqlId(refund.id)
      expect((await graphql(`mutation { createRefund(data: { payment: ${gqlId(payment.id)}, amount: 100, currency: "EUR" }) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect((await graphql(`mutation { updateRefund(id: ${id}, data: { status: failed }) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect((await graphql(`mutation { deleteRefund(id: ${id}) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect((await graphql(`mutation { duplicateRefund(id: ${id}, data: {}) { id } }`, token))?.errors?.length).toBeGreaterThan(0)
      expect(await read()).toEqual(before)
      expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(1)
    })
  })

  test('a customer may still create and delete a payment that has no order', async () => {
    const token = await customerToken()
    const created = await rest('POST', '/payments', { amount: 1, currency: 'EUR', provider: 'test', status: 'pending' }, token)
    expect(created.status).toBe(201)
    expect((await rest('DELETE', `/payments/${created.body!.doc.id}`, undefined, token)).status).toBe(200)
  })
})

describe('a paid order that an admin cancels', () => {
  refundTest('keeps its money until the order is refunded, and then can be refunded', async () => {
    const { order, payment } = await paidOrder()
    await payload.update({ collection: 'orders', data: { status: 'cancelled' }, id: order.id, overrideAccess: false, user: admin })
    // Cancelling alone refunds nothing.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'paid', status: 'cancelled' })
    expect((await payload.count({ collection: 'refunds', where: { payment: { equals: payment.id } } })).totalDocs).toBe(0)

    const refunded = await callRefund(order.id, admin)
    expect(refunded.status).toBe(200)
    expect(refunded.body.refunds).toHaveLength(1)
    const after = await payload.findByID({ collection: 'payments', depth: 0, id: payment.id })
    expect(after.status).toBe('refunded')
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'refunded', status: 'refunded' })
  })
})

describe('the payment ledger of an order', () => {
  const ledgerOf = async (orderId: number | string) => {
    const order = await readOrder(orderId)
    return {
      amountDue: order.amountDue,
      amountPaid: order.amountPaid,
      amountRefunded: order.amountRefunded,
      paymentStatus: order.paymentStatus,
      status: order.status,
    }
  }

  test('two partial payments make the order paid once; the first makes it partially paid', async () => {
    const { coupon, order, product } = await placeOrder()
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 3500, amountPaid: 0, amountRefunded: 0, paymentStatus: 'pending', status: 'pending' })

    const first = await createPayment(order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 1500, amountPaid: 2000, amountRefunded: 0, paymentStatus: 'partially_paid', status: 'pending' })

    const second = await createPayment(order.id, 1500)
    await setPaymentStatus(second.id, 'succeeded')
    const after = await readOrder(order.id)
    expect(after).toMatchObject({ amountDue: 0, amountPaid: 3500, amountRefunded: 0, paymentMethod: 'test', paymentStatus: 'paid', status: 'processing' })
    expect(String(after.paymentId)).toBe(String(second.providerId))
    expect(paidTransitions.get(String(order.id))).toBe(1)
    // Stock and coupon use were taken when the order was placed, and paying takes nothing more.
    expect(await stockOf(product.id)).toBe(8)
    expect(await usageOf(coupon.id)).toBe(1)
  })

  test('a failed payment of a partly paid order leaves it pending; a failed only payment cancels it', async () => {
    const { order } = await placeOrder()
    const first = await createPayment(order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    const second = await createPayment(order.id, 1500)
    await setPaymentStatus(second.id, 'failed')
    expect(await ledgerOf(order.id)).toMatchObject({ amountDue: 1500, paymentStatus: 'partially_paid', status: 'pending' })
    // The failed payment no longer holds its amount: the rest can be paid.
    const third = await createPayment(order.id, 1500)
    await setPaymentStatus(third.id, 'succeeded')
    expect(await ledgerOf(order.id)).toMatchObject({ amountDue: 0, paymentStatus: 'paid', status: 'processing' })
  })

  test('a failed payment does not cancel an order with another open payment', async () => {
    const { order } = await placeOrder()
    const first = await createPayment(order.id, 2000)
    const second = await createPayment(order.id, 1500)
    await setPaymentStatus(first.id, 'failed')
    expect(await ledgerOf(order.id)).toMatchObject({ paymentStatus: 'pending', status: 'pending' })
    await setPaymentStatus(second.id, 'canceled')
    expect(await ledgerOf(order.id)).toMatchObject({ paymentStatus: 'failed', status: 'cancelled' })
  })

  test('an open payment holds nothing: a retry for the whole total is allowed', async () => {
    const { order } = await placeOrder()
    const abandoned = await createPayment(order.id)
    // The customer left the first payment page and starts again for the whole total.
    const retry = await createPayment(order.id)
    await setPaymentStatus(retry.id, 'succeeded')
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 0, amountPaid: 3500, amountRefunded: 0, paymentStatus: 'paid', status: 'processing' })
    // Once paid, nothing more may be started.
    await expect(createPayment(order.id, 1)).rejects.toThrow(/has left to pay \(0\): total 3500, paid 3500 net of refunds\. All amounts/)
    // The abandoned payment can still succeed: the order is overpaid and amountDue goes below 0.
    await setPaymentStatus(abandoned.id, 'succeeded')
    expect(await ledgerOf(order.id)).toEqual({ amountDue: -3500, amountPaid: 7000, amountRefunded: 0, paymentStatus: 'paid', status: 'processing' })
    expect(paidTransitions.get(String(order.id))).toBe(1)
    const overpaid = await payload.find({ collection: 'orders', depth: 0, where: { amountDue: { less_than: 0 }, id: { equals: order.id } } })
    expect(overpaid.totalDocs).toBe(1)
  })

  test('two checkouts opened at the same moment can both be created', async () => {
    const { order } = await placeOrder()
    const results = await Promise.allSettled([createPayment(order.id), createPayment(order.id)])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(2)
  })

  test('a redelivered webhook changes nothing', async () => {
    const { order } = await placeOrder()
    const first = await createPayment(order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    await setPaymentStatus(first.id, 'succeeded')
    expect(await ledgerOf(order.id)).toMatchObject({ amountPaid: 2000, paymentStatus: 'partially_paid' })
    const second = await createPayment(order.id, 1500)
    await setPaymentStatus(second.id, 'succeeded')
    await setPaymentStatus(second.id, 'succeeded')
    await setPaymentStatus(first.id, 'succeeded')
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 0, amountPaid: 3500, amountRefunded: 0, paymentStatus: 'paid', status: 'processing' })
    expect(paidTransitions.get(String(order.id))).toBe(1)
  })

  test('the webhooks of two payments of one order at the same moment lose no amount', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { order } = await placeOrder()
      const first = await createPayment(order.id, 2000)
      const second = await createPayment(order.id, 1500)
      await Promise.all([
        retryConflict(() => setPaymentStatus(first.id, 'succeeded')),
        retryConflict(() => setPaymentStatus(second.id, 'succeeded')),
      ])
      expect(await ledgerOf(order.id)).toEqual({ amountDue: 0, amountPaid: 3500, amountRefunded: 0, paymentStatus: 'paid', status: 'processing' })
      expect(paidTransitions.get(String(order.id))).toBe(1)
    }
  })

  /**
   * Changes fields of a stored document through the adapter, without hooks. The whole document
   * is written back, because the SQLite adapter of Payload 3.37 cannot write some fields of a row.
   */
  const writeStored = async (collection: string, id: number | string, fields: Record<string, unknown>) => {
    const stored = await payload.db.findOne<Record<string, unknown> & { id: number | string }>({ collection, where: { id: { equals: id } } })
    const { id: _id, ...data } = stored!
    await payload.db.updateOne({ collection, data: { ...data, ...fields }, where: { id: { equals: id } } })
  }

  /** An order paid with 2000 and then 1500, in that order. */
  const paidInTwo = async () => {
    const placed = await placeOrder()
    const older = await createPayment(placed.order.id, 2000)
    await setPaymentStatus(older.id, 'succeeded')
    const newer = await createPayment(placed.order.id, 1500)
    await setPaymentStatus(newer.id, 'succeeded')
    return { ...placed, newer, older }
  }

  const refundedOf = async (paymentId: number | string) =>
    (await payload.find({ collection: 'refunds', depth: 0, where: { payment: { equals: paymentId } } })).docs.map((refund) => refund.amount)

  refundTest('a partial refund across two payments refunds the newest first and leaves the order paid', async () => {
    const { newer, order, older, product } = await paidInTwo()
    const { body, status } = await callRefund(order.id, admin, { amount: 2500 })
    expect(status).toBe(200)
    expect(body.refunds.map((refund: { amount: number; payment: unknown }) => [String(refund.payment), refund.amount])).toEqual([
      [String(newer.id), 1500],
      [String(older.id), 1000],
    ])
    expect(body.order).toEqual({ amountDue: 2500, amountPaid: 3500, amountRefunded: 2500, paymentStatus: 'paid', status: 'processing' })
    expect(await refundedOf(newer.id)).toEqual([1500])
    expect(await refundedOf(older.id)).toEqual([1000])
    expect(await stockOf(product.id)).toBe(8)

    // A second partial refund of the older payment, which stays partially refunded.
    const again = await callRefund(order.id, admin, { amount: 500 })
    expect(again.status).toBe(200)
    expect(again.body.order).toMatchObject({ amountRefunded: 3000, paymentStatus: 'paid' })
    // More than is left is refused, and nothing is refunded.
    const tooMuch = await callRefund(order.id, admin, { amount: 501 })
    expect(tooMuch.status).toBe(400)
    expect(tooMuch.body.error).toMatch(/has left to refund \(500\)/)

    // The rest, without an amount: the order is refunded and gives its stock back.
    const rest = await callRefund(order.id, admin)
    expect(rest.status).toBe(200)
    expect(rest.body.order).toEqual({ amountDue: 3500, amountPaid: 3500, amountRefunded: 3500, paymentStatus: 'refunded', status: 'refunded' })
    expect(await stockOf(product.id)).toBe(10)
  })

  refundTest('a double click on a partial refund refunds once', async () => {
    const { order } = await paidInTwo()
    const [one, two] = await Promise.all([callRefund(order.id, admin, { amount: 1000 }), callRefund(order.id, admin, { amount: 1000 })])
    for (const result of [one, two]) {
      expect([200, 409]).toContain(result.status)
    }
    expect((await readOrder(order.id)).amountRefunded).toBe(1000)
  })

  refundTest('an idempotency key makes a repeated partial refund return the first one', async () => {
    const { order } = await paidInTwo()
    const one = await refundOrder(payload, { amount: 700, idempotencyKey: `support-ticket-${order.id}`, orderId: order.id })
    const two = await refundOrder(payload, { amount: 700, idempotencyKey: `support-ticket-${order.id}`, orderId: order.id })
    expect(one.status).toBe(200)
    expect(two.refunds.map((refund) => String(refund.id))).toEqual(one.refunds.map((refund) => String(refund.id)))
    expect((await readOrder(order.id)).amountRefunded).toBe(700)
  })

  // Review of PR #131: the payments of an earlier call with the key are part of the replay.
  refundTest('a repeated partial refund with an idempotency key that refunded a payment in full refunds nothing more', async () => {
    const { newer, order } = await paidInTwo()
    const one = await refundOrder(payload, { amount: 1500, idempotencyKey: `full-newer-${order.id}`, orderId: order.id })
    expect(one.status).toBe(200)
    expect(one.refunds.map((refund) => String(refund.payment))).toEqual([String(newer.id)])
    const two = await refundOrder(payload, { amount: 1500, idempotencyKey: `full-newer-${order.id}`, orderId: order.id })
    expect(two.status).toBe(200)
    expect(two.refunds.map((refund) => String(refund.id))).toEqual(one.refunds.map((refund) => String(refund.id)))
    expect((await readOrder(order.id)).amountRefunded).toBe(1500)
  })

  // Review of PR #131: a failed partial refund blocked every retry without a key of its own.
  refundTest('a partial refund whose earlier attempt failed is tried again under the next key', async () => {
    const { newer, order } = await paidInTwo()
    const { refundPayment } = await import('@xtr-dev/payload-billing')
    const failed = await refundPayment(payload, {
      amount: 1000,
      idempotencyKey: `order-${order.id}-payment-${newer.id}-from-0-of-1000`,
      metadata: { testScenario: 'refund-failed' },
      paymentId: newer.id,
      reason: 'other',
    })
    expect(failed.status).toBe('failed')
    const result = await refundOrder(payload, { amount: 1000, orderId: order.id })
    expect(result.status).toBe(200)
    expect(result.refunds.map((refund) => refund.status)).toEqual(['succeeded'])
    expect(String(result.refunds[0].id)).not.toBe(String(failed.id))
    expect((await readOrder(order.id)).amountRefunded).toBe(1000)
  })

  // Review of PR #131: moving a payment to another order left both ledgers as they were.
  test('a paid payment moved to another order moves in the ledgers of both', async () => {
    const from = await placeOrder()
    const to = await placeOrder()
    const payment = await createPayment(from.order.id, 1000)
    await setPaymentStatus(payment.id, 'succeeded')
    expect(await ledgerOf(from.order.id)).toMatchObject({ amountPaid: 1000, paymentStatus: 'partially_paid' })
    await payload.update({ collection: 'payments', data: { order: to.order.id }, id: payment.id })
    expect(await ledgerOf(from.order.id)).toMatchObject({ amountDue: 3500, amountPaid: 0, paymentStatus: 'pending' })
    expect(await ledgerOf(to.order.id)).toMatchObject({ amountDue: 2500, amountPaid: 1000, paymentStatus: 'partially_paid' })
  })

  refundTest('a full refund of an order paid in two refunds both payments', async () => {
    const { coupon, newer, order, older, product } = await paidInTwo()
    const result = await refundOrder(payload, { orderId: order.id })
    expect(result.status).toBe(200)
    expect(result.refunds.map((refund) => String(refund.payment))).toEqual([String(newer.id), String(older.id)])
    expect(result.order).toEqual({ amountDue: 3500, amountPaid: 3500, amountRefunded: 3500, paymentStatus: 'refunded', status: 'refunded' })
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)
  })

  refundTest('a payment billing cannot refund (Stripe) stops the refund and is reported; the ledger stays right', async () => {
    const { newer, order, older } = await paidInTwo()
    // Billing cannot refund through Stripe. The older payment is made a Stripe payment in place.
    await writeStored('payments', older.id, { provider: 'stripe' })
    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(400)
    expect(body.error).toMatch(new RegExp(`Payment ${String(older.id)} \\(stripe\\) could not be refunded through billing`))
    expect(body.error).toMatch(/1500 of 3500 cents were refunded; 2000 cents were not/)
    expect(body.refunds.map((refund: { payment: unknown }) => String(refund.payment))).toEqual([String(newer.id)])
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 1500, amountPaid: 3500, amountRefunded: 1500, paymentStatus: 'paid', status: 'processing' })
    expect(await refundedOf(older.id)).toEqual([])
  })

  refundTest('a part payment of an order that is then cancelled is refunded', async () => {
    const { order, product } = await placeOrder()
    const first = await createPayment(order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    await payload.update({ collection: 'orders', data: { status: 'cancelled' }, id: order.id })
    await waitFor(async () => (await payload.findByID({ collection: 'payments', id: first.id })).status === 'refunded')
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 3500, amountPaid: 2000, amountRefunded: 2000, paymentStatus: 'refunded', status: 'cancelled' })
    expect(await stockOf(product.id)).toBe(10)
  })

  test('the ledger cannot be written through the API', async () => {
    const { order } = await placeOrder()
    await payload.update({ collection: 'orders', data: { amountPaid: 3500, notes: 'tried' }, id: order.id, overrideAccess: false, user: admin })
    expect(await readOrder(order.id)).toMatchObject({ amountDue: 3500, amountPaid: 0, notes: 'tried' })
  })

  test('the ledger can be queried for orders with a balance due', async () => {
    const { order } = await placeOrder()
    const first = await createPayment(order.id, 1000)
    await setPaymentStatus(first.id, 'succeeded')
    const { docs } = await payload.find({
      collection: 'orders',
      depth: 0,
      pagination: false,
      where: { and: [{ amountDue: { greater_than: 0 } }, { paymentStatus: { equals: 'partially_paid' } }] },
    })
    expect(docs.map((candidate) => String(candidate.id))).toContain(String(order.id))
    expect(docs.find((candidate) => String(candidate.id) === String(order.id))?.amountDue).toBe(2500)
  })

  test('backfillOrderLedger writes the ledger from the payments, once', async () => {
    const { order } = await paidInTwo()
    // As an order paid before the ledger existed stores it: nothing paid.
    await writeStored('orders', order.id, { amountDue: null, amountPaid: null, amountRefunded: null })
    const first = await backfillOrderLedger(payload)
    expect(first.updated).toBeGreaterThan(0)
    expect(await ledgerOf(order.id)).toEqual({ amountDue: 0, amountPaid: 3500, amountRefunded: 0, paymentStatus: 'paid', status: 'processing' })
    expect(await backfillOrderLedger(payload)).toMatchObject({ updated: 0 })
  })
})
