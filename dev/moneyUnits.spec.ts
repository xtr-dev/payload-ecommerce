import type { Payload } from 'payload'

import { randomBytes } from 'node:crypto'
import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { convertMoneyToCents } from '../src/index.js'
import config from './payload.moneyUnits.config.js'

/**
 * The upgrade of a shop that stored money in major units (19.99) to integer cents:
 * `convertMoneyToCents` and the warning at startup. The old documents are written through
 * the database adapter, as an older version of the plugin stored them, because the money
 * fields now refuse a fraction.
 */

let payload: Payload

const address = { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'Test', lastName: 'Customer' }

/** Stores a document without hooks or validation, the way an older version left it. */
const storeOld = (collection: string, data: Record<string, unknown>) =>
  payload.db.create({ collection, data: { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...data } })

/** An array row id, which a write through the adapter has to bring itself. */
const row = <T extends Record<string, unknown>>(data: T) => ({ id: randomBytes(12).toString('hex'), ...data })

const read = (collection: string, id: number | string) => payload.findByID({ collection, depth: 0, id })

let ids: Record<string, number | string>

beforeAll(async () => {
  payload = await getPayload({ config })

  const product = await storeOld('products', {
    compareAtPrice: 24.99,
    price: 19.99,
    slug: 'old-mug',
    status: 'active',
    title: 'Old mug',
    variants: [row({ name: 'Large', price: 22.5 }), row({ name: 'Small' })],
  })
  // Prices whose cents end in a half, where multiplying the binary number by 100 lands
  // just below the half (1.005 * 100 is 100.49999999999999).
  const halves = await storeOld('products', {
    price: 1.005,
    slug: 'halves',
    status: 'active',
    title: 'Halves',
    variants: [row({ name: 'a', price: 1.015 }), row({ name: 'b', price: 0.285 }), row({ name: 'c', price: 8.345 }), row({ name: 'd', price: 4.35 })],
  })
  const whole = await storeOld('products', { price: 18, slug: 'old-bowl', status: 'active', title: 'Old bowl' })
  const fixed = await storeOld('coupons', { code: 'FIVEOFF', minPurchase: 20, type: 'fixed', value: 5.5 })
  const percentage = await storeOld('coupons', { code: 'TEN', maxDiscount: 7.5, minPurchase: 10, type: 'percentage', value: 12.5 })
  const cart = await storeOld('carts', { items: [row({ product: product.id, quantity: 2 })], sessionId: 'old-cart', subtotal: 39.98 })
  const order = await storeOld('orders', {
    discount: 2.5,
    items: [row({ price: 19.99, product: product.id, quantity: 2, total: 39.98 })],
    orderNumber: 'OLD-1',
    paymentStatus: 'pending',
    shipping: 4.95,
    shippingAddress: address,
    status: 'pending',
    subtotal: 39.98,
    tax: 3.75,
    total: 46.18,
  })
  ids = { cart: cart.id, fixed: fixed.id, halves: halves.id, order: order.id, percentage: percentage.id, product: product.id, whole: whole.id }
})

afterAll(async () => {
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

describe('a shop that stored major units', () => {
  test('is warned at startup, and the start goes on', async () => {
    const warn = vi.spyOn(payload.logger, 'warn')
    try {
      await expect(payload.config.onInit?.(payload)).resolves.toBeUndefined()
      const messages = warn.mock.calls.map((call) => String(call[0]))
      expect(messages.filter((message) => message.includes('convertMoneyToCents'))).toEqual([
        expect.stringMatching(/3 stored products or orders have amounts with decimals.*UPGRADING\.md/),
      ])
    } finally {
      warn.mockRestore()
    }
  })

  test('an unchanged stored decimal does not block a save, such as the status update of a payment', async () => {
    // An order of its own, so the one the conversion test reads stays pending.
    const order = await storeOld('orders', {
      items: [row({ price: 19.99, product: ids.product, quantity: 1, total: 19.99 })],
      orderNumber: 'OLD-PAID',
      paymentStatus: 'pending',
      shippingAddress: address,
      status: 'pending',
      subtotal: 19.99,
      total: 19.99,
    })
    await expect(
      payload.update({ collection: 'orders', data: { notes: 'x', paymentStatus: 'paid', status: 'processing' }, id: order.id }),
    ).resolves.toMatchObject({ paymentStatus: 'paid', status: 'processing', total: 19.99 })
    await expect(payload.update({ collection: 'products', data: { title: 'Old mug, renamed' }, id: ids.product })).resolves.toMatchObject({
      price: 19.99,
      variants: [{ price: 22.5 }, {}],
    })
    await expect(payload.update({ collection: 'coupons', data: { minPurchase: 20 }, id: ids.fixed })).resolves.toMatchObject({ value: 5.5 })
  })

  test('a changed or new money value with a fraction is still refused, and so are the other checks', async () => {
    await expect(payload.update({ collection: 'orders', data: { shipping: 4.96 }, id: ids.order })).rejects.toThrow(/field is invalid: Shipping$/)
    await expect(payload.update({ collection: 'products', data: { price: 19.98 }, id: ids.product })).rejects.toThrow(/field is invalid: Price$/)
    await expect(payload.update({ collection: 'products', data: { price: -1 }, id: ids.product })).rejects.toThrow(/field is invalid: Price$/)
    await expect(payload.update({ collection: 'products', data: { price: null }, id: ids.product })).rejects.toThrow(/field is invalid: Price$/)
    await expect(
      payload.create({ collection: 'products', data: { price: 19.99, slug: 'new-decimal', status: 'active', title: 'New decimal' } }),
    ).rejects.toThrow(/field is invalid: Price$/)
    // A new variant row has no previous value, so its fraction is refused.
    const product = await read('products', ids.product)
    await expect(
      payload.update({ collection: 'products', data: { variants: [...product.variants, { name: 'Huge', price: 30.5 }] }, id: ids.product }),
    ).rejects.toThrow(/field is invalid: Variants 3 > Price$/)
  })

  test('a percentage coupon with a fractional value cannot become a fixed one without a value in cents', async () => {
    await expect(payload.update({ collection: 'coupons', data: { type: 'fixed' }, id: ids.percentage })).rejects.toThrow(/field is invalid: Value$/)
    await expect(payload.update({ collection: 'coupons', data: { minPurchase: 10 }, id: ids.percentage })).resolves.toMatchObject({ value: 12.5 })
  })

  test('convertMoneyToCents multiplies every amount by 100 and leaves percentages and quantities', async () => {
    const result = await convertMoneyToCents(payload)
    expect(result).toEqual({ checked: 8, converted: true, updated: 8, updatedVersions: 0 })

    expect(await read('products', ids.halves)).toMatchObject({
      price: 101,
      variants: [{ price: 102 }, { price: 29 }, { price: 835 }, { price: 435 }],
    })

    expect(await read('products', ids.product)).toMatchObject({
      compareAtPrice: 2499,
      price: 1999,
      variants: [{ name: 'Large', price: 2250 }, { name: 'Small' }],
    })
    expect((await read('products', ids.whole)).price).toBe(1800)
    expect(await read('coupons', ids.fixed)).toMatchObject({ minPurchase: 2000, value: 550 })
    expect(await read('coupons', ids.percentage)).toMatchObject({ maxDiscount: 750, minPurchase: 1000, value: 12.5 })
    expect(await read('carts', ids.cart)).toMatchObject({ items: [{ quantity: 2 }], subtotal: 3998 })
    expect(await read('orders', ids.order)).toMatchObject({
      discount: 250,
      items: [{ price: 1999, quantity: 2, total: 3998 }],
      orderNumber: 'OLD-1',
      shipping: 495,
      subtotal: 3998,
      tax: 375,
      total: 4618,
    })

    // The converted order can be saved again.
    await expect(payload.update({ collection: 'orders', data: { notes: 'converted' }, id: ids.order })).resolves.toMatchObject({ total: 4618 })
  })

  test('a second run changes nothing, and the startup warning is gone', async () => {
    const warn = vi.spyOn(payload.logger, 'warn')
    try {
      expect(await convertMoneyToCents(payload)).toEqual({ checked: 0, converted: false, updated: 0, updatedVersions: 0 })
      expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/changed nothing, because every stored amount is a whole number\. .*stored as 1999 is in cents.*How you rounded money before does not tell/)
      expect((await read('products', ids.product)).price).toBe(1999)

      warn.mockClear()
      await payload.config.onInit?.(payload)
      expect(warn.mock.calls.filter((call) => String(call[0]).includes('convertMoneyToCents'))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  test('force converts a database whose amounts are all whole numbers', async () => {
    const product = await storeOld('products', { price: 7, slug: 'forced', status: 'active', title: 'Forced' })
    const result = await convertMoneyToCents(payload, { force: true })
    expect(result.converted).toBe(true)
    expect((await read('products', product.id)).price).toBe(700)
    // `force` does what it says, so it belongs in a migration that Payload runs once.
    expect((await read('products', ids.product)).price).toBe(199900)
  })

  test('a batchSize that is not a whole number of at least 1 is refused', async () => {
    await expect(convertMoneyToCents(payload, { batchSize: 0 })).rejects.toThrow(/batchSize 0/)
  })
})
