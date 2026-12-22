import type { Payload } from 'payload'

import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { buildBillingTestConfig } from './payload.billing.config.js'

/**
 * The `@xtr-dev/payload-ecommerce/billing` entry with `reservePendingPayments: true`: an open
 * payment holds its amount, so the payments of an order, open or paid, never add up to more than
 * its total. The default (open payments hold nothing) is tested in dev/billing.spec.ts.
 */

let payload: Payload
let sequence = 0

const address = { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'Test', lastName: 'Customer' }

/** An order of 2 units of a new product, with a total of 4000 cents. */
const placeOrder = async () => {
  sequence += 1
  const product = await payload.create({
    collection: 'products',
    data: {
      inventory: { quantity: 10, trackQuantity: true },
      price: 2000,
      slug: `reserve-product-${sequence}`,
      status: 'active',
      title: `Reserve Product ${sequence}`,
    },
  })
  return payload.create({
    collection: 'orders',
    data: {
      customerEmail: 'customer@example.com',
      items: [{ price: 2000, product: product.id, quantity: 2, total: 4000 }],
      paymentStatus: 'pending',
      shippingAddress: address,
      status: 'pending',
      subtotal: 4000,
      total: 4000,
    },
  })
}

const createPayment = (orderId: number | string, amount = 4000) =>
  payload.create({
    collection: 'payments',
    data: { amount, currency: 'EUR', order: orderId, provider: 'test', status: 'pending' },
  })

const setPaymentStatus = (id: number | string, status: string) =>
  payload.update({ collection: 'payments', data: { status }, id })

const countPayments = async (orderId: number | string) =>
  (await payload.count({ collection: 'payments', where: { order: { equals: orderId } } })).totalDocs

beforeAll(async () => {
  payload = await getPayload({ config: buildBillingTestConfig({ reservePendingPayments: true, withEntry: true }) })
  // Starting Payload on MongoDB while the other test files start theirs can take longer than the default 30 seconds.
}, 120_000)

afterAll(async () => {
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

describe('reservePendingPayments: true', () => {
  test('an open payment holds its amount until it fails', async () => {
    const order = await placeOrder()
    const abandoned = await createPayment(order.id)
    await expect(createPayment(order.id)).rejects.toThrow(/has left to pay \(0\).*4000 held by open payments/)
    await setPaymentStatus(abandoned.id, 'canceled')
    // The cancelled payment cancelled the order; a new order is needed for a retry.
    expect((await payload.findByID({ collection: 'orders', depth: 0, id: order.id })).status).toBe('cancelled')
  })

  test('the rest of a partly paid order can be paid again after the open payment fails', async () => {
    const order = await placeOrder()
    const first = await createPayment(order.id, 2000)
    await setPaymentStatus(first.id, 'succeeded')
    const abandoned = await createPayment(order.id, 2000)
    await expect(createPayment(order.id, 2000)).rejects.toThrow(/has left to pay \(0\).*2000 held by open payments/)
    await setPaymentStatus(abandoned.id, 'failed')
    const retry = await createPayment(order.id, 2000)
    await setPaymentStatus(retry.id, 'succeeded')
    expect(await payload.findByID({ collection: 'orders', depth: 0, id: order.id })).toMatchObject({
      amountDue: 0,
      paymentStatus: 'paid',
      status: 'processing',
    })
  })

  test('overpaying is refused, also with two open checkouts', async () => {
    const order = await placeOrder()
    const first = await createPayment(order.id, 2000)
    await expect(createPayment(order.id, 2500)).rejects.toThrow(/has left to pay \(2000\).*2000 held by open payments/)
    const second = await createPayment(order.id, 2000)
    await expect(createPayment(order.id, 1)).rejects.toThrow(/has left to pay \(0\)/)
    await setPaymentStatus(first.id, 'succeeded')
    await setPaymentStatus(second.id, 'succeeded')
    await expect(createPayment(order.id, 1)).rejects.toThrow(/has left to pay \(0\)/)
    expect(await countPayments(order.id)).toBe(2)
  })

  test('linking an open payment to an order that is already held is refused', async () => {
    const order = await placeOrder()
    await createPayment(order.id)
    const unlinked = await payload.create({ collection: 'payments', data: { amount: 100, currency: 'EUR', provider: 'test', status: 'pending' } })
    await expect(payload.update({ collection: 'payments', data: { order: order.id }, id: unlinked.id })).rejects.toThrow(/has left to pay \(0\)/)
  })

  test('two checkouts opened at the same moment cannot both hold the total', async (context) => {
    if (payload.db.name === 'sqlite') {
      // Without transactions (the SQLite adapter's default) the check is not serialized; see docs/billing.md.
      context.skip()
      return
    }
    for (let round = 0; round < 3; round += 1) {
      const order = await placeOrder()
      const results = await Promise.allSettled([createPayment(order.id), createPayment(order.id)])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(await countPayments(order.id)).toBe(1)
    }
  })
})
