import type { Payload } from 'payload'

import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getEcommerce, getOrderRejection } from '../src/index.js'
import config from './payload.disabled.config.js'

/**
 * Runs the plugin with `disabled: true` (see payload.disabled.config.ts): the collections
 * are there, the plugin's collection hooks are not.
 */

let payload: Payload

const address = {
  address1: '1 Main Street',
  city: 'Amsterdam',
  country: 'NL',
  firstName: 'Test',
  lastName: 'Customer',
}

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

describe('the plugin with disabled: true', () => {
  test('createOrderFromCart stores an order with its total, and leaves stock, tax and order number alone', async () => {
    const product = await payload.create({
      collection: 'products',
      data: {
        inventory: { quantity: 5, trackQuantity: true },
        price: 1250,
        // No hook generates the slug here.
        slug: 'disabled-product',
        status: 'active',
        title: 'Disabled Product',
      },
    })
    const ecommerce = getEcommerce(payload)
    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId: 'disabled-session' })

    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { discount: 500, shipping: 400, shippingAddress: address, tax: 200 },
    })

    // 2 × 1250 − 500 + 200 + 400
    expect(order).toMatchObject({ discount: 500, shipping: 400, subtotal: 2500, tax: 200, total: 2600 })
    expect(order.items).toHaveLength(1)
    // What the hooks would have done did not happen.
    expect(order.orderNumber ?? null).toBeNull()
    expect((await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity).toBe(5)
    // The helper itself empties the cart.
    expect((await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).items).toEqual([])
  })
  // The carts collection has no hook to refuse the line, so the helper that makes the
  // order is the only check left.
  test('a line without a variant is stored by addToCart, shown as variant_required and refused at checkout', async () => {
    const product = await payload.create({
      collection: 'products',
      data: {
        price: 10,
        slug: 'disabled-variants',
        status: 'active',
        title: 'Disabled Variants',
        variants: [{ name: 'Large', price: 12 }],
      },
    })
    const ecommerce = getEcommerce(payload)
    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId: 'disabled-variants' })

    expect(cart.items[0]).toMatchObject({
      availability: 'variant_required',
      total: 0,
      variantChoices: [{ name: 'Large', available: true, maxQuantity: 10, price: 12 }],
    })

    const refused = await ecommerce.orders
      .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
      .catch((thrown) => thrown)
    expect(getOrderRejection(refused)).toMatchObject({ type: 'line', reason: 'variant_required', product: product.id })
    expect((await payload.count({ collection: 'orders' })).totalDocs).toBe(1)
  })
})
