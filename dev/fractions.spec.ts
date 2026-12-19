import type { Payload } from 'payload'

import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import {
  calculateLineTotal,
  ECOMMERCE_CUSTOM_KEY,
  getEcommerce,
  getOrderRejection,
  isValidQuantity,
  payloadEcommerce,
  QUANTITY_DECIMALS,
} from '../src/index.js'
import config from './payload.fractions.config.js'

/**
 * Runs the plugin with `allowFractionalQuantities: true` (see payload.fractions.config.ts):
 * a shop that sells by weight or length. The same config sets `allowLinesWithoutVariant:
 * true`, so the product fixture, which has variants, is also ordered without one.
 */

let payload: Payload
let seq = 0

const address = {
  address1: '1 Main Street',
  city: 'Amsterdam',
  country: 'NL',
  firstName: 'Test',
  lastName: 'Customer',
}

/** Cheese by the kilo: 0.3 kg in stock, and a "Wheel" variant with 0.3 of its own. */
const createProduct = async (extra: Record<string, unknown> = {}) =>
  await payload.create({
    collection: 'products',
    data: {
      inventory: { quantity: 0.3, trackQuantity: true },
      price: 1999,
      status: 'active',
      title: `Fractions ${Date.now()} ${(seq += 1)}`,
      variants: [{ name: 'Wheel', inventory: 0.3 }, { name: 'Slice' }],
      ...extra,
    },
  })

const stockOf = async (product: { id: number | string }) => {
  const stored = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
  return {
    quantity: stored.inventory?.quantity,
    ...Object.fromEntries((stored.variants || []).map((variant: any) => [variant.name, variant.inventory ?? null])),
  }
}

const orderFor = (product: { id: number | string }, lines: Array<{ quantity: number; variant?: string }>) => ({
  items: lines.map((line) => ({ price: 10, product: product.id, total: 10, ...line })),
  shippingAddress: address,
  subtotal: 10 * lines.length,
})

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  // Payload 3.37 has no payload.destroy(); closing the database adapter is what releases
  // the SQLite file handle so the vitest worker can exit.
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

describe('the plugin with allowFractionalQuantities: true', () => {
  test('a quantity is a number above 0 with at most six decimals', () => {
    expect(QUANTITY_DECIMALS).toBe(6)
    for (const quantity of [1, 2, 0.5, 0.25, 1.005, 0.000001, 12.345678]) {
      expect(isValidQuantity(quantity, true), String(quantity)).toBe(true)
    }
    for (const quantity of [0, -0.5, 0.0000001, 1 / 3, Number.NaN, Number.POSITIVE_INFINITY, '0.5', null, 2 ** 60]) {
      expect(isValidQuantity(quantity, true), String(quantity)).toBe(false)
    }
    // The default rule, for comparison.
    expect(isValidQuantity(0.5, false)).toBe(false)
    expect(isValidQuantity(2, false)).toBe(true)
  })

  test('a cart takes fractions, prices each line rounded, and the order made from it matches', async () => {
    const ecommerce = getEcommerce(payload)
    const product = await createProduct({ inventory: { quantity: 5, trackQuantity: true } })
    const sessionId = `fractions-cart-${Date.now()}`

    await ecommerce.cart.addToCart({ productId: product.id, quantity: 0.1, sessionId })
    // 0.1 + 0.2 is 0.30000000000000004 in floating point; the line holds 0.3.
    let cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 0.2, sessionId })
    expect(cart.items[0].quantity).toBe(0.3)
    // 1999 × 0.3 = 599.7 cents
    expect(cart.subtotal).toBe(600)

    cart = await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 1.255 })
    // 1999 × 1.255 = 2508.745 cents
    expect(cart.subtotal).toBe(2509)
    cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: '0.5' as any, sessionId, variant: 'Slice' })
    // 1999 × 0.5 = 999.5 cents, which is 1000 for this line.
    expect(cart.subtotal).toBe(3509)
    // 0.7 at 45 cents is 31.5, which binary floating point holds as 31.499999999999996 and
    // Math.round alone would make 31.
    expect(calculateLineTotal(45, 0.7, Math.round)).toBe(32)

    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { shippingAddress: address },
    })
    expect(order.items.map((item: any) => [item.quantity, item.price, item.total])).toEqual([
      [1.255, 1999, 2509],
      [0.5, 1999, 1000],
    ])
    expect(order).toMatchObject({ subtotal: 3509, total: 3509 })
    // Both lines draw from the product's 5: 5 − 1.755.
    expect((await stockOf(product)).quantity).toBe(3.245)
  })

  test('maxQuantity is a quantity of at most six decimals, and exactly what an order accepts', async () => {
    const ecommerce = getEcommerce(payload)
    // 0.3 kg of the product, shared by the plain line and "Slice"; "Wheel" has its own 0.3.
    const product = await createProduct()
    const sessionId = `fractions-max-${Date.now()}`

    await ecommerce.cart.addToCart({ productId: product.id, quantity: 0.1, sessionId })
    let cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 0.1, sessionId, variant: 'Slice' })
    // 0.3 − 0.1 is 0.19999999999999998 in floating point; the maximum is 0.2.
    expect(cart.items.map((line) => line.maxQuantity)).toEqual([0.2, 0.2])
    expect(cart.items[1]).toMatchObject({ product: { maxQuantity: 0.3 }, variant: { maxQuantity: 0.3 } })

    // A millionth more than the maximum is refused, the maximum itself is ordered.
    cart = await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 0.200001 })
    expect(cart.items.map((line) => line.maxQuantity)).toEqual([0.2, 0.099999])
    const refused = await ecommerce.orders
      .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
      .catch((thrown) => thrown)
    expect(getOrderRejection(refused)).toMatchObject({ type: 'stock', available: 0.3, requested: 0.300001 })

    cart = await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 0.2 })
    const order = await ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
    expect(order.items.map((item: any) => item.quantity)).toEqual([0.2, 0.1])
    expect((await stockOf(product)).quantity).toBe(0)
  })

  test('the cap can be a fraction, and stock with more than six decimals is rounded down', async () => {
    const ecommerce = getEcommerce(payload)
    const plenty = await createProduct({ inventory: { quantity: 40, trackQuantity: true } })
    const untracked = await createProduct({ inventory: { trackQuantity: false }, variants: [] })
    // Typed in by hand with seven decimals: 1.9999996 is nearest to 2, which is not in stock.
    const odd = await createProduct({ inventory: { quantity: 1.9999996, trackQuantity: true }, variants: [] })
    const sessionId = `fractions-cap-${Date.now()}`

    await ecommerce.cart.addToCart({ productId: plenty.id, quantity: 4, sessionId })
    await ecommerce.cart.addToCart({ productId: untracked.id, quantity: 1, sessionId })
    const cart = await ecommerce.cart.addToCart({ productId: odd.id, quantity: 1, sessionId })
    // The config of this file has maxQuantityCap: 2.5.
    expect(cart.items.map((line) => line.maxQuantity)).toEqual([2.5, 2.5, 1.999999])

    const exact = await ecommerce.cart.addToCart({
      productId: odd.id,
      quantity: 1.999999,
      sessionId: `${sessionId}-exact`,
    })
    const order = await ecommerce.orders.createOrderFromCart({ cartId: exact.id, orderData: { shippingAddress: address } })
    expect(order.items[0].quantity).toBe(1.999999)
  })

  test('quantities that are no amount at all are still refused, on every route', async () => {
    const ecommerce = getEcommerce(payload)
    const product = await createProduct()
    const sessionId = `fractions-refused-${Date.now()}`

    for (const quantity of [0, -0.5, 0.0000001, 1 / 3, Number.NaN, Number.POSITIVE_INFINITY, 'half']) {
      const added = await ecommerce.cart
        .addToCart({ productId: product.id, quantity: quantity as number, sessionId })
        .catch((thrown) => thrown)
      expect(getOrderRejection(added), String(quantity)).toMatchObject({ type: 'line', reason: 'invalid_quantity' })
      expect(added.message).toContain('a number above 0 with at most 6 decimals')
    }
    expect(await ecommerce.cart.getCart(undefined, sessionId)).toBeNull()

    for (const quantity of [0, 0.0000001, Number.NaN]) {
      const cart = await payload
        .create({ collection: 'carts', data: { items: [{ product: product.id, quantity }], sessionId } })
        .catch((thrown) => thrown)
      expect(cart.status, String(quantity)).toBe(400)

      const order = await payload
        .create({ collection: 'orders', data: orderFor(product, [{ quantity }]) as any })
        .catch((thrown) => thrown)
      expect(order.status, String(quantity)).toBe(400)
      expect(getOrderRejection(order), String(quantity)).toMatchObject({ reason: 'invalid_quantity' })
    }
    expect(await stockOf(product)).toEqual({ quantity: 0.3, Slice: null, Wheel: 0.3 })
  })

  // In binary floating point 0.3 − 0.1 − 0.1 − 0.1 is 5.5e-17 or −2.7e-17 and never 0.
  test('stock that is taken in fractions ends at exactly 0, and comes back exactly', async () => {
    const product = await createProduct()
    const orders = []

    for (const expected of [0.2, 0.1, 0]) {
      orders.push(await payload.create({ collection: 'orders', data: orderFor(product, [{ quantity: 0.1 }]) as any }))
      orders.push(
        await payload.create({
          collection: 'orders',
          data: orderFor(product, [{ quantity: 0.1, variant: 'Wheel' }]) as any,
        }),
      )
      expect(await stockOf(product)).toEqual({ quantity: expected, Slice: null, Wheel: expected })
    }

    // Nothing is left, of either.
    for (const variant of [undefined, 'Wheel']) {
      const refused = await payload
        .create({ collection: 'orders', data: orderFor(product, [{ quantity: 0.1, variant }]) as any })
        .catch((thrown) => thrown)
      expect(getOrderRejection(refused)).toMatchObject({ reason: 'out_of_stock', requested: 0.1, available: 0 })
    }

    // The product with stock 0 can still be saved: no negative remainder was stored.
    await payload.update({ id: product.id, collection: 'products', data: { title: `${product.title} saved` } })

    for (const order of orders) {
      await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
    }
    expect(await stockOf(product)).toEqual({ quantity: 0.3, Slice: null, Wheel: 0.3 })
  })

  test('lines that draw from one stock number are added up without floating point noise', async () => {
    const product = await createProduct()

    // No variant and "Slice" both draw from the product's 0.3: 0.1 + 0.2.
    const order = await payload.create({
      collection: 'orders',
      data: orderFor(product, [{ quantity: 0.1 }, { quantity: 0.2, variant: 'Slice' }]) as any,
    })
    expect(order.inventoryReduced).toBe(true)
    expect(await stockOf(product)).toEqual({ quantity: 0, Slice: null, Wheel: 0.3 })

    const refused = await payload
      .create({
        collection: 'orders',
        data: orderFor(product, [{ quantity: 0.1, variant: 'Wheel' }, { quantity: 0.2, variant: 'Wheel' }, { quantity: 0.1, variant: 'Wheel' }]) as any,
      })
      .catch((thrown) => thrown)
    expect(getOrderRejection(refused)).toMatchObject({ reason: 'out_of_stock', requested: 0.4, available: 0.3, variant: 'Wheel' })
  })

  test('the inventory helpers move fractions and keep the stock exact', async () => {
    const { products } = getEcommerce(payload)
    const product = await createProduct()

    await products.reduceInventory(product.id, 0.1)
    await products.reduceInventory(product.id, 0.1, 'Wheel')
    await products.reduceInventory(product.id, 0.2)
    expect(await stockOf(product)).toEqual({ quantity: 0, Slice: null, Wheel: 0.2 })
    await expect(products.reduceInventory(product.id, 0.000001)).rejects.toThrow(/Not enough stock/)
    await expect(products.reduceInventory(product.id, 0.0000001)).rejects.toThrow(/at most 6 decimals/)

    await products.restoreInventory(product.id, 0.7)
    await products.restoreInventory(product.id, 0.1, 'Wheel')
    expect(await stockOf(product)).toEqual({ quantity: 0.7, Slice: null, Wheel: 0.3 })
  })

  test('whole quantities work as before', async () => {
    const ecommerce = getEcommerce(payload)
    const product = await createProduct({ inventory: { quantity: 4, trackQuantity: true }, price: 10 })
    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 3, sessionId: `fractions-whole-${Date.now()}` })

    const order = await ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
    expect(order.items[0]).toMatchObject({ quantity: 3, total: 30 })
    expect((await stockOf(product)).quantity).toBe(1)
  })
})

describe('the plugin with allowLinesWithoutVariant: true', () => {
  test('the option is recorded in the config, and only the boolean true switches it on', async () => {
    expect((payload.config.custom[ECOMMERCE_CUSTOM_KEY] as any).allowLinesWithoutVariant).toBe(true)

    for (const value of [undefined, false, 'true', 1]) {
      const built = payloadEcommerce({ allowLinesWithoutVariant: value as boolean })({ collections: [] } as never)
      expect((built.custom?.[ECOMMERCE_CUSTOM_KEY] as any).allowLinesWithoutVariant, String(value)).toBe(false)
    }
  })

  test('a line without a variant is accepted everywhere, as the product itself', async () => {
    const ecommerce = getEcommerce(payload)
    const product = await createProduct({ inventory: { quantity: 4, trackQuantity: true }, price: 10 })
    const sessionId = `without-variant-${Date.now()}`

    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
    expect(cart.items[0]).toMatchObject({ availability: 'available', maxQuantity: 2.5, total: 10, unitPrice: 10 })
    expect(cart.items[0]).not.toHaveProperty('variantChoices')

    const saved = await payload.update({
      id: cart.id,
      collection: 'carts',
      data: { items: [{ product: product.id, quantity: 2 }] },
    })
    expect(saved.subtotal).toBe(20)

    const order = await ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
    expect(order.items[0]).toMatchObject({ quantity: 2, total: 20 })
    expect(order.items[0].variant ?? null).toBeNull()

    await payload.create({ collection: 'orders', data: orderFor(product, [{ quantity: 1 }]) as any })
    // Both orders took from the product's own number; the variants' numbers are untouched.
    expect(await stockOf(product)).toEqual({ quantity: 1, Slice: null, Wheel: 0.3 })
  })
})
