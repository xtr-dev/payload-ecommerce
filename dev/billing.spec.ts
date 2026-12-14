import type { Payload, PayloadRequest } from 'payload'

import { createLocalReq, getPayload } from 'payload'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getRelationshipId } from '../src/lib/relationships.js'
import config, { buildBillingTestConfig } from './payload.billing.config.js'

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
      price: 20,
      slug: `billing-product-${sequence}`,
      status: 'active',
      title: `Billing Product ${sequence}`,
    },
  })
  const coupon = await payload.create({
    collection: 'coupons',
    data: { code: `BILLING${sequence}`, status: 'active', type: 'fixed', value: 5 },
  })
  const order = await payload.create({
    collection: 'orders',
    data: {
      coupon: coupon.id,
      customerEmail: 'customer@example.com',
      items: [{ price: 20, product: product.id, quantity: 2, total: 40 }],
      paymentStatus: 'pending',
      shippingAddress: address,
      status: 'pending',
      subtotal: 40,
      total: 35,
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
const callRefund = async (orderId: number | string, user?: Record<string, unknown>) => {
  const endpoint = (payload.collections.orders.config.endpoints || []).find(
    (candidate) => candidate.path === '/:id/refund' && candidate.method === 'post',
  )
  if (!endpoint) {
    throw new Error('The orders collection has no refund endpoint')
  }
  const req = (await createLocalReq({ user: user as never }, payload)) as PayloadRequest
  req.routeParams = { id: String(orderId) }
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
})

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

describe('POST /api/orders/:id/refund', () => {
  refundTest('an admin refunds a paid order in full; stock and coupon use come back once', async () => {
    const { coupon, order, payment, product } = await paidOrder()
    const { body, status } = await callRefund(order.id, admin)
    expect(status).toBe(200)
    expect(body.refund.status).toBe('succeeded')
    expect(body.order).toEqual({ paymentStatus: 'refunded', status: 'refunded' })
    expect((await payload.findByID({ collection: 'payments', id: payment.id })).status).toBe('refunded')
    expect(await stockOf(product.id)).toBe(10)
    expect(await usageOf(coupon.id)).toBe(0)

    // Clicked again after it finished: the same refund, nothing given back twice.
    const again = await callRefund(order.id, admin)
    expect(again.status).toBe(200)
    expect(again.body.refund.id).toBe(body.refund.id)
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
    expect(new Set(succeeded.map((result) => String(result.body.refund.id))).size).toBe(1)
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
    expect(body.order).toEqual({ paymentStatus: 'refunded', status: 'refunded' })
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
    expect(await readOrder(order.id)).toMatchObject({ paymentStatus: 'refunded', status: 'cancelled' })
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
