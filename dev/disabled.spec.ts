import type { Payload } from 'payload'

import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { getEcommerce } from '../src/index.js'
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
        price: 12.5,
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
      orderData: { discount: 5, shipping: 4, shippingAddress: address, tax: 2 },
    })

    // 2 × 12.5 − 5 + 2 + 4
    expect(order).toMatchObject({ discount: 5, shipping: 4, subtotal: 25, tax: 2, total: 26 })
    expect(order.items).toHaveLength(1)
    // What the hooks would have done did not happen.
    expect(order.orderNumber ?? null).toBeNull()
    expect((await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity).toBe(5)
    // The helper itself empties the cart.
    expect((await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).items).toEqual([])
  })
})
