import type { Payload } from 'payload'

import { BasePayload } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'

import { backfillProductDescriptionText } from '../src/index.js'
import { adjustCouponUsage, adjustStock, claimOrderRelease } from '../src/lib/atomic.js'
import { buildTextIdsConfig } from './payload.textIds.config.js'
import { forgetDescriptionText } from './helpers/descriptionText.js'
import { allowLinesWithoutVariant } from './helpers/linesWithoutVariant.js'

/**
 * Runs the plugin with custom text ids on products, coupons and orders (see
 * payload.textIds.config.ts), and checks that text which reaches the SQL of the atomic
 * stock, coupon and order statements stays inside its literal: document ids, and the
 * variant names stored on a product.
 *
 * On Postgres everything runs twice, the second time on connections that have
 * `standard_conforming_strings` off. There a backslash in an ordinary string literal
 * escapes the character after it, so text holding `\'` ends its literal early unless it
 * is written in a form that does not depend on the setting.
 */

const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'
const usesMongoDB = adapterName === 'mongodb'
const usesPostgres = adapterName === 'postgres'

const modes = [
  { name: `${adapterName}`, nonStandardStrings: false },
  ...(usesPostgres
    ? [{ name: 'postgres with standard_conforming_strings off', nonStandardStrings: true }]
    : []),
]

const address = {
  address1: '1 Main Street',
  city: 'Amsterdam',
  country: 'NL',
  firstName: 'Test',
  lastName: 'Customer',
}

/**
 * Text that, read with backslash escapes, ends its own literal early and turns what
 * follows into SQL. Each is a variant name or a document id in the tests below.
 */
const hostileTexts = [
  // Matches every row and reports success, with the rest of the statement commented out.
  `\\' OR TRUE RETURNING "id" --`,
  // A second statement of its own, which the driver sends along when there are no parameters.
  `\\'; UPDATE "products" SET "price" = 0; --`,
  // Swallows the closing quote, so the statement does not parse.
  `ends with a backslash \\`,
  `\\\\' OR TRUE RETURNING "id" --`,
  `it's "quoted" \\n and -- /* commented */`,
]

describe.each(modes)('text ids and names in the atomic statements on $name', ({ nonStandardStrings }) => {
  let payload: Payload

  beforeAll(async () => {
    // Not `getPayload`, which keeps one instance per process on older Payload versions:
    // this file needs one for each mode.
    payload = await new BasePayload().init({ config: buildTextIdsConfig({ nonStandardStrings }) })
  })

  afterAll(async () => {
    // The modes share one database and create documents with the same ids.
    for (const collection of ['orders', 'coupons', 'products']) {
      await payload.db.deleteMany({ collection, where: {} })
    }
    if (typeof payload.db.destroy === 'function') {
      await payload.db.destroy()
    }
  })

  /** Runs a query through the adapter, on the connection of a transaction when one is given. */
  const rawRows = async (raw: string, transactionID?: number | string): Promise<unknown[]> => {
    const db = payload.db as any
    const session = transactionID === undefined ? undefined : db.sessions[transactionID].db
    return (await db.execute({ db: session, drizzle: db.drizzle, raw })).rows
  }

  const stockOf = async (productId: number | string) => {
    const product = await payload.findByID({ id: productId, collection: 'products', depth: 0 })
    return {
      price: product.price,
      quantity: product.inventory?.quantity,
      variants: Object.fromEntries(
        (product.variants || []).map((variant: { inventory?: number; name: string }) => [
          variant.name,
          variant.inventory,
        ]),
      ),
    }
  }

  const usageOf = async (couponId: number | string) =>
    (await payload.findByID({ id: couponId, collection: 'coupons', depth: 0 })).usageCount ?? 0

  const createProduct = async (id: string, variants: string[] = []) =>
    await payload.create({
      collection: 'products',
      data: {
        id,
        inventory: { quantity: 10, trackQuantity: true },
        price: 10,
        status: 'active',
        title: `Product ${id}`,
        variants: variants.map((name) => ({ name, inventory: 10 })),
      },
    })

  const createCoupon = async (id: string, code: string) =>
    await payload.create({
      collection: 'coupons',
      data: { id, code, status: 'active', type: 'fixed', usageLimit: 5, value: 1 },
    })

  /** Fails the test when the plugin fell back to read-then-write instead of its SQL statement. */
  const expectNoFallback = (warn: { mock: { calls: unknown[][] } }) =>
    expect(warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('No atomic'))).toEqual(
      [],
    )

  // Guards the assumption the rest of this block rests on: without the setting really
  // being off on the connections the statements run on, the tests below would pass
  // without covering it.
  test.runIf(nonStandardStrings)(
    'the connections really have standard_conforming_strings off, outside and inside a transaction',
    async () => {
      expect(await rawRows('SHOW standard_conforming_strings')).toEqual([{ standard_conforming_strings: 'off' }])

      const transactionID = (await payload.db.beginTransaction())!
      try {
        expect(await rawRows('SHOW standard_conforming_strings', transactionID)).toEqual([
          { standard_conforming_strings: 'off' },
        ])
        // What the setting means: the backslash escapes the quote instead of standing for itself.
        expect(await rawRows(`SELECT length('a\\'b') AS "length"`, transactionID)).toEqual([{ length: 3 }])
      } finally {
        await payload.db.rollbackTransaction(transactionID)
      }
    },
  )

  test.runIf(usesPostgres && !nonStandardStrings)('the connections have standard_conforming_strings on', async () => {
    expect(await rawRows('SHOW standard_conforming_strings')).toEqual([{ standard_conforming_strings: 'on' }])
  })

  test('the ids of products, coupons and orders are the text the host chose', async () => {
    for (const slug of ['products', 'coupons', 'orders']) {
      expect(payload.collections[slug].customIDType, slug).toBe('text')
    }
  })

  test('an order for products with text ids takes their stock, counts its coupon and gives both back when cancelled', async () => {
    const productIds = ['a.b', 'user@example.com', "o'brien"]
    for (const id of productIds) {
      await createProduct(id, ['Large'])
    }
    const coupon = await createCoupon('10%.off@shop', 'TEXTIDS')
    const warn = vi.spyOn(payload.logger, 'warn')

    try {
      allowLinesWithoutVariant(payload)
      const order = await payload.create({
        collection: 'orders',
        data: {
          id: "order/2026:1 o'clock",
          coupon: coupon.id,
          items: [
            { price: 10, product: 'a.b', quantity: 2, total: 20 },
            { price: 10, product: 'user@example.com', quantity: 3, total: 30 },
            { price: 10, product: "o'brien", quantity: 4, total: 40, variant: 'Large' },
          ],
          shippingAddress: address,
          subtotal: 90,
        },
      })
      expect(order.id).toBe("order/2026:1 o'clock")
      expect(order).toMatchObject({ couponUsageCounted: true, inventoryReduced: true })

      expect(await stockOf('a.b')).toMatchObject({ quantity: 8, variants: { Large: 10 } })
      expect(await stockOf('user@example.com')).toMatchObject({ quantity: 7, variants: { Large: 10 } })
      expect(await stockOf("o'brien")).toMatchObject({ quantity: 10, variants: { Large: 6 } })
      expect(await usageOf(coupon.id)).toBe(1)

      await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })

      for (const id of productIds) {
        expect(await stockOf(id), id).toMatchObject({ quantity: 10, variants: { Large: 10 } })
      }
      expect(await usageOf(coupon.id)).toBe(0)
      expect(await payload.findByID({ id: order.id, collection: 'orders' })).toMatchObject({
        couponUsageCounted: false,
        inventoryReduced: false,
      })
      expectNoFallback(warn)
    } finally {
      warn.mockRestore()
    }
  })

  test('a variant name stored on a product only ever matches its own variant', async () => {
    const product = await createProduct('hostile-variants', ['Plain', ...hostileTexts])
    const bystander = await createProduct('variant-bystander', ['Plain', ...hostileTexts])
    const untouched = { price: 10, quantity: 10, variants: Object.fromEntries(['Plain', ...hostileTexts].map((name) => [name, 10])) }
    expect(await stockOf(product.id)).toEqual(untouched)
    const warn = vi.spyOn(payload.logger, 'warn')

    try {
      const expected = structuredClone(untouched)
      for (const [index, name] of hostileTexts.entries()) {
        // Once as a statement of its own, once in the transaction of an order (on the
        // adapters that have transactions), and back again through a cancellation.
        expect(
          await adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products', variant: name }),
          name,
        ).toBe(true)
        expected.variants[name] -= 1
        expect(await stockOf(product.id), name).toEqual(expected)

        const order = await payload.create({
          collection: 'orders',
          data: {
            id: `hostile-variant-order-${index}`,
            items: [{ price: 10, product: product.id, quantity: 2, total: 20, variant: name }],
            shippingAddress: address,
            subtotal: 20,
          },
        })
        expected.variants[name] -= 2
        expect(await stockOf(product.id), name).toEqual(expected)

        await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
        expected.variants[name] += 2
        expect(await stockOf(product.id), name).toEqual(expected)

        // More than is left: refused, by the condition that follows the name in the statement.
        expect(
          await adjustStock(payload, { delta: -10, productId: product.id, productsSlug: 'products', variant: name }),
          name,
        ).toBe(false)
        expect(await stockOf(product.id), name).toEqual(expected)
      }

      // The same names on another product, and that product's price and own stock, are as they were.
      expect(await stockOf(bystander.id)).toEqual(untouched)
      expectNoFallback(warn)
    } finally {
      warn.mockRestore()
    }
  })

  test('a document id only ever matches its own product, coupon or order', async () => {
    const bystanderProduct = await createProduct('id-bystander')
    const bystanderCoupon = await createCoupon('id-bystander', 'IDBYSTANDER')
    const bystanderOrder = await payload.create({
      collection: 'orders',
      data: {
        id: 'id-bystander',
        coupon: bystanderCoupon.id,
        items: [{ price: 10, product: bystanderProduct.id, quantity: 1, total: 10 }],
        shippingAddress: address,
        subtotal: 10,
      },
    })
    const bystanders = async () => ({
      order: await payload
        .findByID({ id: bystanderOrder.id, collection: 'orders', depth: 0 })
        .then(({ couponUsageCounted, inventoryReduced, status }) => ({ couponUsageCounted, inventoryReduced, status })),
      stock: await stockOf(bystanderProduct.id),
      usage: await usageOf(bystanderCoupon.id),
    })
    const before = await bystanders()
    expect(before).toEqual({
      order: { couponUsageCounted: true, inventoryReduced: true, status: 'pending' },
      stock: { price: 10, quantity: 9, variants: {} },
      usage: 1,
    })
    const warn = vi.spyOn(payload.logger, 'warn')

    try {
      for (const [index, id] of hostileTexts.entries()) {
        const product = await createProduct(id)
        const coupon = await createCoupon(id, `HOSTILE${index}`)

        const order = await payload.create({
          collection: 'orders',
          data: {
            id,
            coupon: coupon.id,
            items: [{ price: 10, product: product.id, quantity: 3, total: 30 }],
            shippingAddress: address,
            subtotal: 30,
          },
        })
        expect(order.id).toBe(id)
        expect(await stockOf(id), id).toMatchObject({ quantity: 7 })
        expect(await usageOf(id), id).toBe(1)

        // The statements on their own, outside the order's transaction.
        expect(await adjustStock(payload, { delta: -1, productId: id, productsSlug: 'products' }), id).toBe(true)
        expect(await adjustCouponUsage(payload, { couponId: id, couponsSlug: 'coupons', delta: 1 }), id).toBe(true)
        expect(await stockOf(id), id).toMatchObject({ quantity: 6 })
        expect(await usageOf(id), id).toBe(2)

        // Cancelling claims both flags of the order (claimOrderRelease) and gives back
        // what the order itself took.
        await payload.update({ id, collection: 'orders', data: { status: 'cancelled' } })
        expect(await stockOf(id), id).toMatchObject({ quantity: 9 })
        expect(await usageOf(id), id).toBe(1)
        expect(await payload.findByID({ id, collection: 'orders' }), id).toMatchObject({
          couponUsageCounted: false,
          inventoryReduced: false,
        })
        // Already cleared, so a second claim of this order finds nothing to clear.
        expect(await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: id, ordersSlug: 'orders' }), id).toBe(
          false,
        )

        expect(await bystanders(), id).toEqual(before)
      }
      expectNoFallback(warn)
    } finally {
      warn.mockRestore()
    }
  })

  // Not with `standard_conforming_strings` off: the backfill writes whole products through
  // the adapter, and the statement Payload itself builds for a product's relationship
  // rows (`... like $2 escape '\'`) does not parse under that setting.
  test.skipIf(nonStandardStrings)('backfillProductDescriptionText walks products with text ids in batches', async () => {
    const ids = ['backfill b', "backfill 'a'", 'backfill-C']
    for (const id of ids) {
      await payload.create({
        collection: 'products',
        data: { id, description: `Text of ${id}`, price: 1, status: 'active', title: `Product ${id}` },
      })
      await forgetDescriptionText(payload, id)
    }
    const total = (await payload.count({ collection: 'products' })).totalDocs

    expect(await backfillProductDescriptionText(payload, { batchSize: 1 })).toEqual({ checked: total, updated: 3 })
    for (const id of ids) {
      expect((await payload.findByID({ id, collection: 'products' })).descriptionText).toBe(`Text of ${id}`)
    }
  })

  // MongoDB takes the value as part of a document, where no character is special.
  test.runIf(!usesMongoDB)('text with a NUL character is refused before it reaches the database', async () => {
    const product = await createProduct('nul-product', ['Plain'])

    await expect(
      adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products', variant: 'Plain\0' }),
    ).rejects.toThrow(/NUL/)
    await expect(adjustStock(payload, { delta: -1, productId: 'nul-product\0', productsSlug: 'products' })).rejects.toThrow(
      /NUL/,
    )
    expect(await stockOf(product.id)).toEqual({ price: 10, quantity: 10, variants: { Plain: 10 } })
  })
})
