import type { CollectionConfig, Field, Payload } from 'payload'

import { randomInt } from 'node:crypto'

import { getPayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import {
  DELETE_EXPIRED_CARTS_TASK_SLUG,
  deleteExpiredCarts,
  getEcommerceSlugs,
  getRelationshipId,
  payloadEcommerce,
  getEcommerce,
} from '../src/index.js'
import { adjustCouponUsage, adjustStock, claimOrderRelease } from '../src/lib/atomic.js'
import config from './payload.renamed.config.js'
import { allowLinesWithoutVariant } from './helpers/linesWithoutVariant.js'
import { partialConfig } from './helpers/partialConfig.js'
import { createPlaceholderImage } from './seed-data/placeholderImage.js'

/**
 * Runs the plugin with every collection renamed (see payload.renamed.config.ts) and
 * checks the plugin options that change how the config is built.
 */

let payload: Payload

const address = {
  address1: '1 Main Street',
  city: 'Amsterdam',
  country: 'NL',
  firstName: 'Test',
  lastName: 'Customer',
  postalCode: '1000 AA',
  state: 'NH',
}

/** Every `relationTo` in a list of fields, by field path, including fields nested in arrays and groups. */
const collectRelations = (fields: Field[], prefix = ''): Record<string, unknown> => {
  const relations: Record<string, unknown> = {}
  for (const field of fields) {
    const name = 'name' in field ? `${prefix}${field.name}` : prefix
    if (field.type === 'relationship' || field.type === 'upload') {
      relations[name] = field.relationTo
    }
    if ('fields' in field) {
      Object.assign(relations, collectRelations(field.fields, 'name' in field ? `${name}.` : prefix))
    }
  }
  return relations
}

const findCollection = (collections: CollectionConfig[] | undefined, slug: string): CollectionConfig => {
  const collection = collections?.find((candidate) => candidate.slug === slug)
  if (!collection) {
    throw new Error(`No collection "${slug}" in ${collections?.map((candidate) => candidate.slug).join(', ')}`)
  }
  return collection
}

beforeAll(async () => {
  payload = await getPayload({ config })
})

afterAll(async () => {
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

describe('renamed collections', () => {
  test('the collections exist under their new slugs only', () => {
    for (const slug of ['shop-products', 'shop-categories', 'shopOrders', 'baskets', 'vouchers']) {
      expect(payload.collections[slug], slug).toBeDefined()
    }
    for (const slug of ['products', 'categories', 'orders', 'carts', 'coupons', 'users', 'media']) {
      expect(payload.collections[slug], slug).toBeUndefined()
    }
  })

  test('the resolved slugs are recorded in the config for the helpers', () => {
    expect(getEcommerceSlugs(payload)).toEqual({
      carts: 'baskets',
      categories: 'shop-categories',
      coupons: 'vouchers',
      media: 'uploads',
      orders: 'shopOrders',
      products: 'shop-products',
      users: 'customers',
    })
  })

  test('every relationship points at the renamed collection', () => {
    const relations = (slug: string) => collectRelations(payload.collections[slug].config.fields)

    expect(relations('shop-products')).toEqual({ categories: 'shop-categories', images: 'uploads' })
    expect(relations('shop-categories')).toEqual({ parent: 'shop-categories' })
    expect(relations('vouchers')).toEqual({
      appliesToCategories: 'shop-categories',
      appliesToProducts: 'shop-products',
    })
    expect(relations('baskets')).toEqual({ 'items.product': 'shop-products', user: 'customers' })
    expect(relations('shopOrders')).toEqual({
      coupon: 'vouchers',
      'items.product': 'shop-products',
      user: 'customers',
    })
  })

  test('an extender that renames a collection keeps its other changes', () => {
    const fieldNames = payload.collections['shopOrders'].config.fields.map((field) =>
      'name' in field ? field.name : undefined,
    )
    expect(fieldNames).toContain('reference')
  })

  test('cart, coupon, order, stock and cancellation work through the helpers', async () => {
    const ecommerce = getEcommerce(payload)

    const category = await payload.create({ collection: 'shop-categories', data: { name: 'Renamed Category' } })
    const product = await payload.create({
      collection: 'shop-products',
      data: {
        categories: [category.id],
        inventory: { quantity: 5, trackQuantity: true },
        price: 1000,
        status: 'active',
        title: 'Renamed Product',
        variants: [{ name: 'Large', inventory: 4, price: 1200 }],
      },
    })
    const coupon = await payload.create({
      collection: 'vouchers',
      data: {
        appliesToCategories: [category.id],
        code: 'renamed10',
        status: 'active',
        type: 'percentage',
        usageLimit: 1,
        value: 10,
      },
    })

    const sessionId = 'renamed-session'
    allowLinesWithoutVariant(payload)
    await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId })
    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
    // The cart's subtotal hook loaded the product from the renamed products collection.
    expect(cart.subtotal).toBe(3200)
    expect((await ecommerce.cart.getCart(undefined, sessionId))?.id).toBe(cart.id)

    const preview = await ecommerce.coupons.validateCoupon({
      cartTotal: 3200,
      categoryIds: [category.id],
      code: 'RENAMED10',
      productIds: [product.id],
    })
    expect(preview).toMatchObject({ discount: 320, valid: true })

    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { couponCode: 'renamed10', shippingAddress: address },
    })
    // 21% tax on 3200 − 320 = 604.8, stored as 605 cents.
    expect(order).toMatchObject({
      couponUsageCounted: true,
      discount: 320,
      inventoryReduced: true,
      subtotal: 3200,
      tax: 605,
      total: 3485,
    })
    expect((await ecommerce.orders.getOrder(order.id)).id).toBe(order.id)
    // The access token is stored in and looked up from the renamed orders collection.
    expect(
      (await ecommerce.orders.getOrderByToken({ orderNumber: order.orderNumber, token: order.accessToken }))?.id,
    ).toBe(order.id)
    expect(await ecommerce.orders.getOrderByToken({ orderId: order.id, token: 'wrong' })).toBeNull()

    const afterOrder = await ecommerce.products.getProduct(product.id)
    expect(afterOrder.inventory.quantity).toBe(3)
    expect(afterOrder.variants[0].inventory).toBe(3)
    expect((await payload.findByID({ id: coupon.id, collection: 'vouchers' })).usageCount).toBe(1)
    expect((await ecommerce.cart.getCart(undefined, sessionId))?.items).toEqual([])

    // The coupon's limit of one use is now reached, counted in the renamed collection.
    await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
    await expect(
      ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { couponCode: 'renamed10', shippingAddress: address },
      }),
    ).rejects.toThrow('Coupon usage limit reached')

    await ecommerce.orders.updateOrderStatus({ orderId: order.id, status: 'cancelled' })
    const afterCancel = await ecommerce.products.getProduct(product.id)
    expect(afterCancel.inventory.quantity).toBe(5)
    expect(afterCancel.variants[0].inventory).toBe(4)
    expect((await payload.findByID({ id: coupon.id, collection: 'vouchers' })).usageCount).toBe(0)

    expect((await ecommerce.products.checkInventory(product.id, 5)).available).toBe(true)
    await ecommerce.products.reduceInventory(product.id, 5)
    expect((await ecommerce.products.checkInventory(product.id, 1)).available).toBe(false)
  })

  test('orders and carts belong to users of the configured user collection', async () => {
    const customer = await payload.create({
      collection: 'customers',
      data: { email: `customer-${Date.now()}@example.com`, password: 'renamed-test-password' },
    })
    const other = await payload.create({
      collection: 'customers',
      data: { email: `other-${Date.now()}@example.com`, password: 'renamed-test-password' },
    })
    const product = await payload.create({
      collection: 'shop-products',
      data: { price: 7, status: 'active', title: 'Renamed Customer Product' },
    })

    const ecommerce = getEcommerce(payload)
    const cart = await ecommerce.cart.addToCart(
      { productId: product.id, quantity: 1, userId: customer.id },
      { fullDocument: true },
    )
    expect(getRelationshipId(cart.user)).toBe(customer.id)

    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { shippingAddress: address },
    })
    expect(getRelationshipId(order.user)).toBe(customer.id)
    expect((await ecommerce.orders.getUserOrders(customer.id)).docs.map((doc) => doc.id)).toEqual([order.id])

    // The default access rules recognise a user of `customers` as the owner.
    const asCustomer = { overrideAccess: false, user: { ...customer, collection: 'customers' } }
    const own = await payload.find({ collection: 'shopOrders', ...asCustomer })
    expect(own.docs.map((doc) => doc.id)).toEqual([order.id])
    const asOther = { overrideAccess: false, user: { ...other, collection: 'customers' } }
    expect((await payload.find({ collection: 'shopOrders', ...asOther })).docs).toEqual([])
  })

  test('expired carts are deleted from the renamed collection, directly and by the jobs task', async () => {
    const expiresAt = new Date(Date.now() - 1000).toISOString()
    const createExpired = async (sessionId: string) =>
      await payload.create({ collection: 'baskets', data: { expiresAt, items: [], sessionId } })
    const exists = async (id: number | string) =>
      (await payload.count({ collection: 'baskets', where: { id: { equals: id } } })).totalDocs === 1

    const first = await createExpired('renamed-expired-1')
    expect((await deleteExpiredCarts(payload)).deleted).toBeGreaterThanOrEqual(1)
    expect(await exists(first.id)).toBe(false)

    const second = await createExpired('renamed-expired-2')
    expect((await getEcommerce(payload).cart.deleteExpiredCarts()).deleted).toBeGreaterThanOrEqual(1)
    expect(await exists(second.id)).toBe(false)

    const third = await createExpired('renamed-expired-3')
    await payload.jobs.queue({ input: {}, task: DELETE_EXPIRED_CARTS_TASK_SLUG as never })
    await payload.jobs.run()
    expect(await exists(third.id)).toBe(false)
  })

  test('the scheduled jobs task is queued by Payload and deletes expired carts', async (context) => {
    // Task schedules do not exist in the oldest Payload version the plugin supports.
    if (typeof payload.jobs.handleSchedules !== 'function') {
      context.skip()
      return
    }

    expect(
      payload.config.jobs.tasks?.find((task) => task.slug === DELETE_EXPIRED_CARTS_TASK_SLUG)?.schedule,
    ).toEqual([{ cron: '* * * * * *', queue: 'cart-cleanup' }])

    const cart = await payload.create({
      collection: 'baskets',
      data: { expiresAt: new Date(Date.now() - 1000).toISOString(), items: [], sessionId: 'renamed-scheduled' },
    })
    const exists = async () =>
      (await payload.count({ collection: 'baskets', where: { id: { equals: cart.id } } })).totalDocs === 1

    // Nothing was queued by hand: handleSchedules queues the job for the next second and
    // run picks it up once that moment has passed.
    for (let attempt = 0; attempt < 20 && (await exists()); attempt += 1) {
      await payload.jobs.handleSchedules({ queue: 'cart-cleanup' })
      await payload.jobs.run({ queue: 'cart-cleanup' })
      await new Promise((resolve) => setTimeout(resolve, 250))
    }

    expect(await exists()).toBe(false)
  })

  test('stock, coupon use and order release are atomic statements on the renamed tables', async () => {
    const warn = vi.spyOn(payload.logger, 'warn')
    const update = vi.spyOn(payload, 'update')

    try {
      const product = await payload.create({
        collection: 'shop-products',
        data: {
          // One more than the tests take: the order created below holds one unit.
          inventory: { quantity: 6, trackQuantity: true },
          price: 100,
          status: 'active',
          title: 'Renamed Atomic Product',
          variants: [{ name: 'Large', inventory: 2 }],
        },
      })
      const coupon = await payload.create({
        collection: 'vouchers',
        data: { code: 'RENAMEDATOMIC', status: 'active', type: 'fixed', usageLimit: 1, value: 1 },
      })
      allowLinesWithoutVariant(payload)
      const order = await payload.create({
        collection: 'shopOrders',
        data: {
          items: [{ price: 100, product: product.id, quantity: 1, total: 100 }],
          shippingAddress: address,
          subtotal: 100,
        },
      })
      update.mockClear()

      expect(await adjustStock(payload, { delta: -5, productId: product.id, productsSlug: 'shop-products' })).toBe(true)
      expect(await adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'shop-products' })).toBe(false)
      expect(
        await adjustStock(payload, { delta: -2, productId: product.id, productsSlug: 'shop-products', variant: 'Large' }),
      ).toBe(true)
      expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'vouchers', delta: 1 })).toBe(true)
      expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'vouchers', delta: 1 })).toBe(false)
      expect(
        await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'shopOrders' }),
      ).toBe(true)
      expect(
        await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'shopOrders' }),
      ).toBe(false)

      // The fallback writes through payload.update and logs a warning; neither happened.
      expect(update).not.toHaveBeenCalled()
      expect(warn.mock.calls.filter(([message]) => String(message).includes('No atomic'))).toEqual([])

      const stored = await payload.findByID({ id: product.id, collection: 'shop-products' })
      expect(stored.inventory.quantity).toBe(0)
      expect(stored.variants[0].inventory).toBe(0)
    } finally {
      warn.mockRestore()
      update.mockRestore()
    }
  })
})

describe('integer cents with roundMoney: Math.round', () => {
  test('discount, tax and total of an order are whole cents', async () => {
    const ecommerce = getEcommerce(payload)
    const product = await payload.create({
      collection: 'shop-products',
      data: { price: 1995, status: 'active', title: 'Cents Product' },
    })
    await payload.create({
      collection: 'vouchers',
      data: { code: 'CENTS10', status: 'active', type: 'percentage', value: 10 },
    })

    // 10% of 1995 is 199.5: the preview and the order both round it to 200.
    const preview = await ecommerce.coupons.validateCoupon({ cartTotal: 1995, code: 'CENTS10' })
    expect(preview.discount).toBe(200)

    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId: 'cents-session' })
    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { couponCode: 'CENTS10', shipping: 495, shippingAddress: address },
    })

    // Tax: 21% of 1995 − 200 = 376.95, stored as 377.
    expect(order).toMatchObject({ discount: 200, shipping: 495, subtotal: 1995, tax: 377, total: 2667 })
    for (const amount of [order.discount, order.tax, order.total]) {
      expect(Number.isInteger(amount)).toBe(true)
    }

    // The same total, shown before the order exists.
    expect(ecommerce.orders.calculateTotal({ discount: 200, shipping: 495, subtotal: 1995, tax: 376.95 })).toBe(2667)
  })

  test('a rounded discount is never more than the cart total', async () => {
    await payload.create({
      collection: 'vouchers',
      data: { code: 'CENTSALL', status: 'active', type: 'percentage', value: 100 },
    })
    const preview = await getEcommerce(payload).coupons.validateCoupon({ cartTotal: 0.4, code: 'CENTSALL' })

    expect(preview.discount).toBe(0)
  })
})

describe('plugin options', () => {
  test('userCollection and mediaCollection decide what the user and image fields relate to', () => {
    const built = payloadEcommerce({ mediaCollection: 'assets', userCollection: 'members' })(partialConfig({ collections: [] }))

    expect(collectRelations(findCollection(built.collections, 'orders').fields).user).toBe('members')
    expect(collectRelations(findCollection(built.collections, 'carts').fields).user).toBe('members')
    expect(collectRelations(findCollection(built.collections, 'products').fields).images).toBe('assets')
  })

  test('the defaults relate to users and media', () => {
    const built = payloadEcommerce()(partialConfig({ collections: [] }))

    expect(collectRelations(findCollection(built.collections, 'orders').fields).user).toBe('users')
    expect(collectRelations(findCollection(built.collections, 'products').fields).images).toBe('media')
  })

  test('disabled keeps the collections, fields and access rules but adds no hooks or tasks', () => {
    const enabled = payloadEcommerce({ cartCleanupTask: true })(partialConfig({ collections: [] }))
    const disabled = payloadEcommerce({ cartCleanupTask: true, disabled: true })(partialConfig({ collections: [] }))

    expect(enabled.jobs?.tasks?.map((task) => task.slug)).toEqual([DELETE_EXPIRED_CARTS_TASK_SLUG])
    expect(disabled.jobs).toBeUndefined()

    for (const slug of ['products', 'categories', 'orders', 'carts', 'coupons']) {
      const withPlugin = findCollection(enabled.collections, slug)
      const withoutPlugin = findCollection(disabled.collections, slug)

      // Same schema, so switching the plugin off needs no migration.
      expect(JSON.stringify(withoutPlugin.fields), slug).toBe(JSON.stringify(withPlugin.fields))
      expect(withoutPlugin.hooks, slug).toBeUndefined()
      expect(Object.keys(withoutPlugin.access ?? {}).sort(), slug).toEqual(['create', 'delete', 'read', 'update'])
    }
    expect(findCollection(enabled.collections, 'orders').hooks?.beforeChange).toHaveLength(1)
  })

  test('disabled leaves the hooks a collection extender adds', () => {
    const hook = () => {}
    const built = payloadEcommerce({
      collections: { orders: (base) => ({ ...base, hooks: { afterChange: [hook] } }) },
      disabled: true,
    })(partialConfig({ collections: [] }))

    expect(findCollection(built.collections, 'orders').hooks).toEqual({ afterChange: [hook] })
  })

  test('the host config keeps its own collections and custom values', () => {
    const built = payloadEcommerce()(partialConfig({ collections: [{ slug: 'pages', fields: [] }], custom: { mine: 1 } }))

    expect(built.collections?.map((collection) => collection.slug)).toEqual([
      'pages',
      'products',
      'categories',
      'orders',
      'carts',
      'coupons',
    ])
    expect(built.custom?.mine).toBe(1)
  })
})

// The renamed config gives baskets, products and vouchers a field of the host's own
// (`staffRemark`, `purchaseCost`, `campaignBudget`). The default results of the cart and
// coupon helpers are compared whole or by their key sets, so any field that is not part
// of the documented shape, the plugin's or the host's, fails these tests.
describe('customer-safe results of the cart and coupon helpers', () => {
  const run = `${Date.now()}-${randomInt(1e6)}`
  const IMAGE_KEYS = ['alt', 'filename', 'height', 'id', 'mimeType', 'sizes', 'thumbnailURL', 'url', 'width']
  const keys = (value: object): string[] => Object.keys(value).sort()

  const createShopProduct = async (title: string, extra: Record<string, unknown> = {}) =>
    await payload.create({
      collection: 'shop-products',
      data: {
        barcode: '8710000000017',
        inventory: { lowStockThreshold: 2, quantity: 5, trackQuantity: true },
        price: 1250,
        purchaseCost: 400,
        sku: `SAFE-SKU-${title}`,
        status: 'active',
        title: `${title} ${run}`,
        variants: [
          { name: 'Large', inventory: 1, price: 1500, sku: 'SAFE-VARIANT-SKU' },
          { name: 'Small', inventory: 0 },
        ],
        ...extra,
      },
    })

  test('a cart holds exactly the documented fields, from every cart helper', async () => {
    const { cart: carts } = getEcommerce(payload)
    const image = await createPlaceholderImage('Safe Cart Picture')
    const picture = await payload.create({
      collection: 'uploads',
      data: {},
      file: { name: `safe-cart-${run}.jpg`, data: image, mimetype: 'image/jpeg', size: image.length },
    })
    const category = await payload.create({ collection: 'shop-categories', data: { name: `Safe Cart Category ${run}` } })
    const product = await createShopProduct('Safe Cart Product', { categories: [category.id], images: [picture.id] })
    const sessionId = `safe-cart-session-${run}`

    await carts.addToCart({ productId: product.id, quantity: 2, sessionId, variant: 'Large' })
    allowLinesWithoutVariant(payload)
    const cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
    await payload.update({ id: cart.id, collection: 'baskets', data: { staffRemark: 'called about delivery' } })

    const expectSafeCart = (result: any) => {
      expect(keys(result)).toEqual(['id', 'items', 'subtotal'])
      for (const line of result.items) {
        expect(keys(line)).toEqual(
          [
            'availability',
            'id',
            'maxQuantity',
            'product',
            'quantity',
            'total',
            'unitPrice',
            ...(line.variant ? ['variant'] : []),
          ].sort(),
        )
        expect(keys(line.product)).toEqual([
          'available',
          'categories',
          'id',
          'image',
          'maxQuantity',
          'price',
          'slug',
          'title',
        ])
        expect(IMAGE_KEYS).toEqual(expect.arrayContaining(keys(line.product.image)))
        if (line.variant) {
          expect(keys(line.variant)).toEqual(['available', 'maxQuantity', 'name', 'price'])
        }
      }

      const text = JSON.stringify(result)
      for (const secret of [
        'purchaseCost',
        'staffRemark',
        'called about delivery',
        'inventory',
        'lowStockThreshold',
        'trackQuantity',
        'sessionId',
        sessionId,
        'Safe Cart Category',
        'user',
        'sku',
        'SAFE-',
        'barcode',
        '8710000000017',
        'variants',
        'Small',
        'status',
        'expiresAt',
        'checkoutClaimedAt',
      ]) {
        expect(text, secret).not.toContain(secret)
      }
    }

    expectSafeCart(cart)
    const productView = {
      id: product.id,
      available: true,
      // Ids only: the category documents are not part of the result.
      categories: [category.id],
      image: expect.objectContaining({ id: picture.id, url: expect.any(String) }),
      // The product has 5 in stock, below the cap of 10, so the customer is told.
      maxQuantity: 5,
      price: 1250,
      slug: product.slug,
      title: product.title,
    }
    expect(cart).toEqual({
      id: cart.id,
      items: [
        {
          id: expect.any(String),
          // One Large is in stock and two are asked for.
          availability: 'insufficient_stock',
          maxQuantity: 1,
          product: productView,
          quantity: 2,
          total: 3000,
          unitPrice: 1500,
          variant: { name: 'Large', available: true, maxQuantity: 1, price: 1500 },
        },
        {
          id: expect.any(String),
          availability: 'available',
          maxQuantity: 5,
          product: productView,
          quantity: 1,
          total: 1250,
          unitPrice: 1250,
        },
      ],
      subtotal: 4250,
    })

    const read = await carts.getCart(undefined, sessionId)
    expectSafeCart(read)
    expect(read).toEqual(cart)

    const owner = { sessionId }
    const updated = await carts.updateCartItem({ cartId: cart.id, owner, productId: product.id, quantity: 1, variant: 'Large' })
    expectSafeCart(updated)
    expect(updated.items[0]).toMatchObject({ availability: 'available', quantity: 1, total: 1500 })
    expect(updated.subtotal).toBe(2750)

    const removed = await carts.removeFromCart({ cartId: cart.id, owner, productId: product.id })
    expectSafeCart(removed)
    expect(removed.items).toHaveLength(1)

    expect(await carts.clearCart(cart.id, owner)).toEqual({ id: cart.id, items: [], subtotal: 0 })
  })

  test('fullDocument: true returns the cart document, and nothing but the boolean does', async () => {
    const { cart: carts } = getEcommerce(payload)
    const product = await createShopProduct('Full Cart Product')
    const sessionId = `full-cart-session-${run}`
    const params = { productId: product.id, quantity: 1, sessionId }

    allowLinesWithoutVariant(payload)
    const full = await carts.addToCart(params, { fullDocument: true })
    expect(full.sessionId).toBe(sessionId)
    expect(full.expiresAt).toEqual(expect.any(String))
    // The document comes back populated, as the Local API returns it.
    expect(full.items[0].product).toMatchObject({ inventory: { quantity: 5 }, purchaseCost: 400 })

    const owner = { sessionId }
    const line = { cartId: full.id, owner, productId: product.id }
    expect((await carts.getCart(undefined, sessionId, { fullDocument: true }))?.sessionId).toBe(sessionId)
    expect((await carts.updateCartItem({ ...line, quantity: 2 }, { fullDocument: true })).sessionId).toBe(sessionId)
    expect((await carts.removeFromCart(line, { fullDocument: true })).sessionId).toBe(sessionId)
    expect((await carts.clearCart(full.id, owner, { fullDocument: true })).sessionId).toBe(sessionId)

    // A request's own values are text or JSON; none of them switches the documents on,
    // whether they arrive as the options or inside the parameters.
    for (const options of [{ fullDocument: 'true' }, { fullDocument: 1 }, { fullDocument: {} }, 'true', true, 1]) {
      const results = [
        await carts.addToCart(params, options as never),
        await carts.getCart(undefined, sessionId, options as never),
        await carts.updateCartItem({ ...line, quantity: 1 }, options as never),
        await carts.removeFromCart({ ...line, variant: 'Large' }, options as never),
        await carts.clearCart(full.id, owner, options as never),
      ]
      for (const result of results) {
        expect(Object.keys(result ?? {}).sort(), JSON.stringify(options)).toEqual(['id', 'items', 'subtotal'])
      }
    }
    expect(
      Object.keys(await carts.addToCart({ ...params, fullDocument: true } as never)).sort(),
    ).toEqual(['id', 'items', 'subtotal'])
  })

  test('a line says whether it can be ordered without telling the stock', async () => {
    const { cart: carts } = getEcommerce(payload)
    const product = await createShopProduct('Availability Product')
    const archived = await createShopProduct('Availability Archived Product', { variants: [] })
    const sessionId = `availability-session-${run}`

    allowLinesWithoutVariant(payload)
    await carts.addToCart({ productId: product.id, quantity: 5, sessionId })
    await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
    await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
    const filled = await carts.addToCart({ productId: archived.id, quantity: 2, sessionId })
    expect(filled.items.map((line) => line.availability)).toEqual([
      'available',
      'available',
      // The Small variant has a stock number of 0.
      'out_of_stock',
      'available',
    ])
    expect(filled.items[2].variant).toEqual({ name: 'Small', available: false, maxQuantity: 0, price: 1250 })
    expect(filled.subtotal).toBe(5 * 1250 + 1500 + 1250 + 2 * 1250)

    // The product sells out, its Large variant is renamed and the other product is archived
    // while they are in the cart.
    await payload.update({
      id: product.id,
      collection: 'shop-products',
      data: {
        inventory: { quantity: 0, trackQuantity: true },
        variants: [{ name: 'Extra Large', inventory: 3, price: 1500 }, { name: 'Small', inventory: 0 }],
      },
    })
    await payload.update({ id: archived.id, collection: 'shop-products', data: { status: 'archived' } })

    const cart = await carts.getCart(undefined, sessionId)
    expect(cart?.items.map((line) => line.availability)).toEqual([
      'out_of_stock',
      'unavailable',
      'out_of_stock',
      'unavailable',
    ])
    expect(cart?.items[0].product.available).toBe(false)
    // A variant the product no longer has is not priced as the product itself.
    expect(cart?.items[1]).toMatchObject({ total: 0, unitPrice: 0, variant: { name: 'Large', available: false } })
    expect(cart?.items[1].variant).toEqual({ name: 'Large', available: false, maxQuantity: 0 })
    // A product that is no longer for sale is what a visitor can no longer read: its id is
    // left, and the title the cart line stored when the product was added.
    expect(cart?.items[3]).toEqual({
      id: expect.any(String),
      availability: 'unavailable',
      maxQuantity: 0,
      product: { id: archived.id, available: false, maxQuantity: 0, title: archived.title },
      quantity: 2,
      total: 0,
      unitPrice: 0,
    })
    // Lines that cannot be ordered add nothing: 5 × 1250 and the Small line at 1250.
    expect(cart?.subtotal).toBe(5 * 1250 + 1250)
  })

  test('a cart helper that runs as a customer returns that customer\'s cart in the same shape', async () => {
    const password = 'safe-cart-password'
    const customer = await payload.create({
      collection: 'customers',
      data: { email: `safe-cart-${run}@example.com`, password },
    })
    const product = await createShopProduct('Customer Cart Product')
    const asCustomer = getEcommerce(payload, {
      overrideAccess: false,
      user: { ...customer, collection: 'customers' },
    })

    allowLinesWithoutVariant(payload)
    const cart = await asCustomer.cart.addToCart({ productId: product.id, quantity: 1, userId: customer.id })
    expect(Object.keys(cart).sort()).toEqual(['id', 'items', 'subtotal'])
    expect(cart.items[0]).toMatchObject({ availability: 'available', product: { title: product.title }, total: 1250 })
    expect(JSON.stringify(cart)).not.toContain(customer.email)
  })

  test('validateCoupon holds exactly the documented fields', async () => {
    const { coupons } = getEcommerce(payload)
    const code = `SAFE${run.replace(/\D/g, '')}`
    const coupon = await payload.create({
      collection: 'vouchers',
      data: {
        campaignBudget: 90000,
        code,
        customerLimit: 0,
        description: 'Internal: partner campaign',
        maxDiscount: 300,
        minPurchase: 1000,
        status: 'active',
        type: 'percentage',
        usageCount: 3,
        usageLimit: 8,
        validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        value: 20,
      },
    })

    const accepted = await coupons.validateCoupon({ cartTotal: 4000, code: code.toLowerCase() })
    // 20% of 4000 is 800, capped by the coupon's maximum, which is itself not reported.
    expect(accepted).toEqual({ code, discount: 300, freeShipping: false, type: 'percentage', valid: true, value: 20 })

    const refused = await coupons.validateCoupon({ cartTotal: 500, code })
    expect(refused).toEqual({
      code,
      discount: 0,
      error: 'Minimum purchase amount of 1000 required',
      freeShipping: false,
      minPurchase: 1000,
      reason: 'min_purchase',
      valid: false,
    })

    await payload.update({ id: coupon.id, collection: 'vouchers', data: { usageCount: 8 } })
    const usedUp = await coupons.applyCoupon(code, 4000)
    expect(usedUp).toEqual({
      code,
      discount: 0,
      error: 'Coupon usage limit reached',
      freeShipping: false,
      reason: 'usage_limit',
      valid: false,
    })

    for (const result of [accepted, refused, usedUp]) {
      const text = JSON.stringify(result)
      for (const secret of ['campaignBudget', '90000', 'usageCount', 'usageLimit', 'description', 'partner', 'maxDiscount', 'validUntil', '"id"']) {
        expect(text, secret).not.toContain(secret)
      }
    }

    // With the option the caller gets the document, host field included.
    const full = await coupons.validateCoupon({ cartTotal: 4000, code }, { fullDocument: true })
    expect(full).toMatchObject({
      coupon: { id: coupon.id, campaignBudget: 90000, usageCount: 8, usageLimit: 8 },
      reason: 'usage_limit',
      valid: false,
    })
    expect(await coupons.validateCoupon({ cartTotal: 4000, code }, { fullDocument: 'true' } as never)).toEqual(usedUp)
  })

  test('an order is made from the default results: the cart id and the coupon code', async () => {
    const ecommerce = getEcommerce(payload)
    const code = `SAFEORDER${run.replace(/\D/g, '')}`
    const product = await createShopProduct('Safe Checkout Product')
    await payload.create({
      collection: 'vouchers',
      data: { code, status: 'active', type: 'fixed', usageLimit: 1, value: 250 },
    })
    const sessionId = `safe-checkout-session-${run}`

    allowLinesWithoutVariant(payload)
    const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId })
    const preview = await ecommerce.coupons.validateCoupon({
      cartTotal: cart.subtotal,
      code,
      productIds: cart.items.map((line) => line.product.id),
    })
    expect(preview).toMatchObject({ discount: 250, valid: true })

    const order = await ecommerce.orders.createOrderFromCart({
      cartId: cart.id,
      orderData: { couponCode: preview.code, shippingAddress: address },
      owner: { sessionId },
    })
    expect(order).toMatchObject({ discount: 250, subtotal: 2500 })
    expect(order.items[0]).toMatchObject({ price: 1250, quantity: 2, total: 2500 })

    // The checkout read the stored documents itself: stock was taken and the use counted.
    const stored = await payload.findByID({ id: product.id, collection: 'shop-products', depth: 0 })
    expect(stored.inventory.quantity).toBe(3)
    expect((await ecommerce.coupons.findCouponByCode(code))?.usageCount).toBe(1)
    expect(await ecommerce.cart.getCart(undefined, sessionId)).toEqual({ id: cart.id, items: [], subtotal: 0 })
  })
})
