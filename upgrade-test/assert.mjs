// Runs with the build installed, on the database the old version filled: `beforeSteps`
// after the schema upgrade, the default export after the upgrade step. Both run twice; the
// second time (`run` is 2) they only read.
import assert from 'node:assert/strict'

import { getEcommerce } from '@xtr-dev/payload-ecommerce'

import { address, COLLECTIONS } from './seed.mjs'
import { assertSnapshotUnchanged } from './shared.mjs'

/** Whether the old version is one from before products had `descriptionText` (0.7.0). */
const beforeDescriptionText = (from) => from.scenario === 'before-description-text'

export const beforeSteps = async ({ from, payload, run, state }) => {
  if (run !== 1) {
    return
  }
  // Every document of the old version reads as that version read it.
  const count = await assertSnapshotUnchanged(payload, state.snapshot)
  console.log(`${count} documents of the old version read the same with the build`)

  const { docs: byDescription } = await getEcommerce(payload).products.getProducts({ search: 'speckled glaze' })
  if (beforeDescriptionText(from)) {
    // Until the step has run, such a product is found by its title and not by its description.
    assert.deepEqual(byDescription.map((product) => product.slug), [])
    assert.deepEqual((await getEcommerce(payload).products.getProducts({ search: 'stoneware' })).docs.map((product) => product.slug), ['stoneware-mug'])
  } else {
    assert.deepEqual(byDescription.map((product) => product.slug), ['stoneware-mug'])
  }
}

export default async ({ adapter, from, migration, mode, payload, run, state, steps }) => {
  const shop = getEcommerce(payload)
  if (run === 1 && adapter === 'postgres' && mode === 'migrations') {
    // The enum of the product status is renamed, as UPGRADING.md tells hosts to answer
    // Drizzle's question (promptAnswers in config.json), and not dropped and created.
    assert.match(migration.up, /ALTER TYPE "public"\."enum_products_status" RENAME TO "enum_products_product_status"/)
    assert.match(migration.down, /ALTER TYPE "public"\."enum_products_product_status" RENAME TO "enum_products_status"/)
  }
  // After the step every product with a description is found by it.
  assert.deepEqual((await shop.products.getProducts({ search: 'speckled glaze' })).docs.map((product) => product.slug), ['stoneware-mug'])
  assert.deepEqual((await shop.products.getProducts({ search: 'two sizes' })).docs.map((product) => product.slug), ['deep-bowl'])
  if (run !== 1) {
    assert.equal((await payload.findByID({ id: state.created.order, collection: 'orders', depth: 0 })).status, 'processing')
    // Categories and coupons were not written to since the seed.
    await assertSnapshotUnchanged(payload, { categories: state.snapshot.categories })
    return
  }
  // The step wrote the two products that have a description and were stored without the
  // copy. A database of a version that writes the copy itself gives it nothing to do.
  assert.deepEqual(steps.results, [{ id: 'backfill-product-description-text', count: beforeDescriptionText(from) ? 2 : 0 }])
  // It changes nothing else: everything still reads as the old version read it.
  assert.equal(await assertSnapshotUnchanged(payload, state.snapshot), COLLECTIONS.reduce((count, collection) => count + state.snapshot[collection].length, 0))

  // The shop works on the old data: the customer's open cart takes another line, becomes
  // an order with a coupon of the old version, and the stock and the coupon use are counted.
  const { bowl, customer, mug } = state.ids
  const stockBefore = (await payload.findByID({ id: mug, collection: 'products', depth: 0 })).inventory.quantity
  const cart = await shop.cart.addToCart({ productId: mug, quantity: 1, userId: customer })
  assert.deepEqual(cart.items.map((line) => line.quantity).sort(), [2, 2])
  const coupon = await shop.coupons.validateCoupon({ code: 'FIVEOFF', cartTotal: cart.subtotal, productIds: [mug, bowl], userId: customer })
  assert.equal(coupon.valid, true, coupon.message)
  const order = await shop.orders.createOrderFromCart({ cartId: cart.id, orderData: { coupon: coupon.coupon?.id ?? coupon.couponId, discount: coupon.discount, shippingAddress: address }, owner: { userId: customer } })
  assert.equal(order.subtotal, 2 * 12.5 + 2 * 18)
  assert.equal((await payload.findByID({ id: mug, collection: 'products', depth: 0 })).inventory.quantity, stockBefore - 2)
  const updated = await shop.orders.updateOrderStatus({ orderId: order.id, status: 'processing' })
  assert.equal(updated.status, 'processing')

  // A write to each of the other collections.
  const category = await payload.create({ collection: 'categories', data: { name: 'After the upgrade', slug: 'after-the-upgrade' } })
  const product = await payload.create({ collection: 'products', data: { categories: [category.id], price: 5, slug: 'new-spoon', status: 'active', title: 'New spoon' } })
  await payload.update({ id: mug, collection: 'products', data: { price: 13 } })
  const newCoupon = await payload.create({ collection: 'coupons', data: { code: 'NEWER', type: 'fixed', value: 1 } })
  await payload.delete({ id: newCoupon.id, collection: 'coupons' })
  await payload.delete({ id: product.id, collection: 'products' })
  // An order of the old version moves on.
  const waiting = state.snapshot.orders.find((candidate) => candidate.status === 'pending')
  assert.equal((await payload.update({ id: waiting.id, collection: 'orders', data: { paymentStatus: 'paid', status: 'processing' } })).paymentStatus, 'paid')
  state.created = { order: order.id }
}
