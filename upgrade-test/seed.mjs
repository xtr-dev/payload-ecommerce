// Runs with the old version installed: stores a small shop (categories, products, coupons,
// carts, orders in several states) and records it as the old version reads it.
import * as ecommerce from '@xtr-dev/payload-ecommerce'

import { snapshotOf } from './shared.mjs'

// `getEcommerce` was called `useEcommerce` before 0.7.
const helpersOf = (payload) => (ecommerce.getEcommerce ?? ecommerce.useEcommerce)(payload)

/** A rich text value with one paragraph, as the Lexical editor stores it. */
const richText = (text) => ({
  root: {
    type: 'root',
    children: [{ type: 'paragraph', children: [{ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text, version: 1 }], direction: 'ltr', format: '', indent: 0, textFormat: 0, version: 1 }],
    direction: 'ltr',
    format: '',
    indent: 0,
    version: 1,
  },
})

export const address = { address1: '1 Example Street', city: 'Example City', country: 'NL', firstName: 'Jane', lastName: 'Doe', postalCode: '1234AB' }

export const COLLECTIONS = ['categories', 'products', 'coupons', 'carts', 'orders']

export default async ({ payload, state }) => {
  const helpers = helpersOf(payload)
  const customer = await payload.create({ collection: 'users', data: { email: 'customer@example.com', password: 'upgrade-test-password', role: 'customer' } })
  const image = await payload.create({ collection: 'media', data: { alt: 'A mug' } })

  const kitchen = await payload.create({ collection: 'categories', data: { name: 'Kitchen', slug: 'kitchen', description: 'For the kitchen' } })
  const mugs = await payload.create({ collection: 'categories', data: { name: 'Mugs', slug: 'mugs', parent: kitchen.id } })

  // A product with everything set and tracked stock, one with variants, a draft and an
  // archived one with only the required fields.
  const mug = await payload.create({
    collection: 'products',
    data: {
      barcode: '8712345678906', categories: [kitchen.id, mugs.id], compareAtPrice: 15, description: richText('A stoneware mug with a speckled glaze.'),
      images: [image.id], inventory: { lowStockThreshold: 2, quantity: 20, trackQuantity: true }, price: 12.5, sku: 'MUG-1', slug: 'stoneware-mug', status: 'active', title: 'Stoneware mug',
    },
  })
  const bowl = await payload.create({
    collection: 'products',
    data: {
      categories: [kitchen.id], description: richText('A deep bowl in two sizes.'), price: 18, slug: 'deep-bowl', status: 'active', title: 'Deep bowl',
      variants: [{ name: 'Small', inventory: 5, price: 18, sku: 'BOWL-S' }, { name: 'Large', inventory: 3, price: 24, sku: 'BOWL-L' }],
    },
  })
  await payload.create({ collection: 'products', data: { price: 30, slug: 'teapot', title: 'Teapot' } })
  await payload.create({ collection: 'products', data: { price: 9, slug: 'old-plate', status: 'archived', title: 'Old plate' } })

  // One coupon of each type, with and without limits, and one that is switched off.
  const tenPercent = await payload.create({
    collection: 'coupons',
    data: { appliesToCategories: [kitchen.id], code: 'TEN', customerLimit: 1, description: 'Ten percent off', maxDiscount: 20, minPurchase: 10, type: 'percentage', usageLimit: 100, validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2031-01-01T00:00:00.000Z', value: 10 },
  })
  await payload.create({ collection: 'coupons', data: { appliesToProducts: [mug.id], code: 'FIVEOFF', type: 'fixed', value: 5 } })
  await payload.create({ collection: 'coupons', data: { code: 'SHIPFREE', type: 'freeShipping', value: 0 } })
  await payload.create({ collection: 'coupons', data: { code: 'GONE', status: 'inactive', type: 'percentage', value: 50 } })

  // An order made from a cart, which takes stock and empties the cart; then paid and shipped.
  const cart = await helpers.cart.addToCart({ productId: mug.id, quantity: 2, userId: customer.id })
  const placed = await helpers.orders.createOrderFromCart({ cartId: cart.id, orderData: { shipping: 4.95, shippingAddress: address } })
  await payload.update({ id: placed.id, collection: 'orders', data: { paymentMethod: 'test', paymentStatus: 'paid', status: 'shipped', trackingNumber: 'TRACK-1', trackingUrl: 'https://example.com/track/TRACK-1' } })
  // Orders stored directly: one waiting for payment with a coupon and a variant line, a
  // guest order that was cancelled, and one that was refunded.
  await payload.create({
    collection: 'orders',
    data: {
      coupon: tenPercent.id, discount: 2.4, items: [{ price: 24, product: bowl.id, quantity: 1, total: 24, variant: 'Large' }], notes: 'Leave at the door',
      billingAddress: { ...address, address2: 'Floor 2', phone: '+31 20 000 0000', state: 'NH' }, shippingAddress: address, subtotal: 24, total: 21.6, user: customer.id,
    },
  })
  await payload.create({
    collection: 'orders',
    data: { customerEmail: 'guest@example.com', items: [{ price: 12.5, product: mug.id, quantity: 1, total: 12.5 }], shippingAddress: address, status: 'cancelled', subtotal: 12.5, total: 12.5 },
  })
  await payload.create({
    collection: 'orders',
    data: { items: [{ price: 12.5, product: mug.id, quantity: 2, total: 25 }], paymentStatus: 'refunded', shippingAddress: address, status: 'refunded', subtotal: 25, total: 25, user: customer.id },
  })

  // Carts that are still open: one of the customer with two lines, one of a guest.
  await helpers.cart.addToCart({ productId: mug.id, quantity: 1, userId: customer.id })
  await helpers.cart.addToCart({ productId: bowl.id, quantity: 2, userId: customer.id, variant: 'Small' })
  await helpers.cart.addToCart({ productId: mug.id, quantity: 3, sessionId: 'guest-session-1' })

  state.snapshot = await snapshotOf(payload, COLLECTIONS)
  state.ids = { bowl: bowl.id, customer: customer.id, mug: mug.id }
  console.log(`Seeded ${COLLECTIONS.map((collection) => `${state.snapshot[collection].length} ${collection}`).join(', ')}`)
}
