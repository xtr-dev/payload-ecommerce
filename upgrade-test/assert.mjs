// Runs with the build installed, on the database the old version filled: `beforeSteps`
// after the schema upgrade, the default export after the upgrade step. Both run twice; the
// second time (`run` is 2) they only read.
import assert from 'node:assert/strict'

import { getEcommerce } from '@xtr-dev/payload-ecommerce'

import { address, COLLECTIONS } from './seed.mjs'
import { assertSnapshotUnchanged, countWithAmounts, inCents } from './shared.mjs'

/** Whether the old version is one from before products had `descriptionText` (0.7.0). */
const beforeDescriptionText = (from) => from.scenario === 'before-description-text'

/**
 * Whether the old version is one from before the product status enum was renamed from
 * `enum_products_status` to `enum_products_product_status` (0.14.0). `from.version` is the
 * version the runner installed, also when config.json names it by a dist-tag such as `latest`.
 */
const beforeStatusEnumRename = (from) => {
  const [major, minor] = from.version.split('.').map(Number)
  return major === 0 && minor < 14
}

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
    // Every released version stores the coupon status in `enum_coupons_status`. The
    // migration renames it, as UPGRADING.md tells hosts to answer Drizzle's question
    // (promptAnswers in config.json), and does not drop and create it.
    assert.match(migration?.up, /ALTER TYPE "public"\."enum_coupons_status" RENAME TO "enum_coupons_coupon_status"/)
    assert.match(migration?.down, /ALTER TYPE "public"\."enum_coupons_coupon_status" RENAME TO "enum_coupons_status"/)
    if (beforeStatusEnumRename(from)) {
      // The enum of the product status is renamed, as UPGRADING.md tells hosts to answer
      // Drizzle's question (promptAnswers in config.json), and not dropped and created.
      assert.match(migration?.up, /ALTER TYPE "public"\."enum_products_status" RENAME TO "enum_products_product_status"/)
      assert.match(migration?.down, /ALTER TYPE "public"\."enum_products_product_status" RENAME TO "enum_products_status"/)
    } else {
      // The old version already has the renamed enum, so the migration, if there is one for
      // other changes, leaves the product status enum alone.
      const statusEnum = /enum_products_(product_)?status/
      assert.doesNotMatch(migration?.up ?? '', statusEnum, `Unexpected change to the product status enum when upgrading from ${from.version}`)
      assert.doesNotMatch(migration?.down ?? '', statusEnum, `Unexpected change to the product status enum when upgrading from ${from.version}`)
    }
  }
  // After the step every product with a description is found by it.
  assert.deepEqual((await shop.products.getProducts({ search: 'speckled glaze' })).docs.map((product) => product.slug), ['stoneware-mug'])
  assert.deepEqual((await shop.products.getProducts({ search: 'two sizes' })).docs.map((product) => product.slug), ['deep-bowl'])
  if (run !== 1) {
    // The second run of the steps found nothing to convert: the amounts stay in cents.
    assert.equal((await payload.findByID({ id: state.ids.mug, collection: 'products', depth: 0 })).price, 1300)
    assert.equal((await payload.findByID({ id: state.created.order, collection: 'orders', depth: 0 })).status, 'processing')
    // Categories and coupons were not written to since the seed.
    await assertSnapshotUnchanged(payload, { categories: state.snapshot.categories })
    return
  }
  // `results` is null when a migration file ran the steps (migrations mode).
  if (steps.results !== null) {
    // The backfill wrote the two products that have a description and were stored without
    // the copy. A database of a version that writes the copy itself gives it nothing to do.
    // The seed stored major units (12.5), so the money step wrote every document that has
    // an amount.
    assert.deepEqual(steps.results, [
      { id: 'backfill-product-description-text', count: beforeDescriptionText(from) ? 2 : 0 },
      { id: 'convert-money-to-cents', count: countWithAmounts(state.snapshot) },
      // Every order of the old version: none had the ledger amounts it should have.
      { id: 'backfill-order-ledger', count: state.snapshot.orders.length },
    ])
  }
  // The ledger of each order of the old version follows its paymentStatus: a paid order paid
  // its total, a refunded one paid it and got it back, a pending or cancelled one paid nothing.
  for (const before of state.snapshot.orders) {
    const order = await payload.findByID({ id: before.id, collection: 'orders', depth: 0 })
    const total = Math.round(before.total * 100)
    const expected = {
      paid: { amountDue: 0, amountPaid: total, amountRefunded: 0 },
      pending: { amountDue: total, amountPaid: 0, amountRefunded: 0 },
      refunded: { amountDue: total, amountPaid: total, amountRefunded: total },
    }[before.paymentStatus]
    assert.deepEqual({ amountDue: order.amountDue, amountPaid: order.amountPaid, amountRefunded: order.amountRefunded }, expected, `order ${before.id} (${before.paymentStatus})`)
  }
  assert.deepEqual(state.snapshot.orders.map((order) => order.paymentStatus).sort(), ['paid', 'pending', 'pending', 'refunded'])
  // Every amount is the old one × 100, and nothing else changed: everything else still
  // reads as the old version read it.
  assert.equal(await assertSnapshotUnchanged(payload, inCents(state.snapshot)), COLLECTIONS.reduce((count, collection) => count + state.snapshot[collection].length, 0))
  const storedMug = await payload.findByID({ id: state.ids.mug, collection: 'products', depth: 0 })
  assert.deepEqual([storedMug.price, storedMug.compareAtPrice], [1250, 1500])
  const tenPercent = (await payload.find({ collection: 'coupons', depth: 0, where: { code: { equals: 'TEN' } } })).docs[0]
  assert.deepEqual([tenPercent.value, tenPercent.minPurchase, tenPercent.maxDiscount], [10, 1000, 2000])
  const fiveOff = (await payload.find({ collection: 'coupons', depth: 0, where: { code: { equals: 'FIVEOFF' } } })).docs[0]
  assert.equal(fiveOff.value, 500)
  const shipped = state.snapshot.orders.find((candidate) => candidate.status === 'shipped')
  const shippedNow = await payload.findByID({ id: shipped.id, collection: 'orders', depth: 0 })
  assert.equal(shippedNow.shipping, 495)
  assert.equal(shippedNow.total, Math.round(shipped.total * 100))
  assert.ok(shippedNow.items.every((line) => Number.isInteger(line.price) && Number.isInteger(line.total)))

  // The shop works on the old data: the customer's open cart takes another line, becomes
  // an order with a coupon of the old version, and the stock and the coupon use are counted.
  const { bowl, customer, mug } = state.ids
  const stockBefore = (await payload.findByID({ id: mug, collection: 'products', depth: 0 })).inventory.quantity
  const cart = await shop.cart.addToCart({ productId: mug, quantity: 1, userId: customer })
  assert.deepEqual(cart.items.map((line) => line.quantity).sort(), [2, 2])
  const coupon = await shop.coupons.validateCoupon({ code: 'FIVEOFF', cartTotal: cart.subtotal, productIds: [mug, bowl], userId: customer })
  assert.equal(coupon.valid, true, coupon.message)
  const order = await shop.orders.createOrderFromCart({ cartId: cart.id, orderData: { coupon: coupon.coupon?.id ?? coupon.couponId, discount: coupon.discount, shippingAddress: address }, owner: { userId: customer } })
  assert.equal(order.subtotal, 2 * 1250 + 2 * 1800)
  assert.equal((await payload.findByID({ id: mug, collection: 'products', depth: 0 })).inventory.quantity, stockBefore - 2)
  const updated = await shop.orders.updateOrderStatus({ orderId: order.id, status: 'processing' })
  assert.equal(updated.status, 'processing')

  // A write to each of the other collections.
  const category = await payload.create({ collection: 'categories', data: { name: 'After the upgrade', slug: 'after-the-upgrade' } })
  const product = await payload.create({ collection: 'products', data: { categories: [category.id], price: 500, slug: 'new-spoon', status: 'active', title: 'New spoon' } })
  await payload.update({ id: mug, collection: 'products', data: { price: 1300 } })
  const newCoupon = await payload.create({ collection: 'coupons', data: { code: 'NEWER', type: 'fixed', value: 100 } })
  await payload.delete({ id: newCoupon.id, collection: 'coupons' })
  await payload.delete({ id: product.id, collection: 'products' })
  // An order of the old version moves on.
  const waiting = state.snapshot.orders.find((candidate) => candidate.status === 'pending')
  assert.equal((await payload.update({ id: waiting.id, collection: 'orders', data: { paymentStatus: 'paid', status: 'processing' } })).paymentStatus, 'paid')
  state.created = { order: order.id }
}
