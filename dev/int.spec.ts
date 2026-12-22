import type { JsonObject, Payload } from 'payload'

import { randomInt } from 'node:crypto'

import config from '@payload-config'
import { REST_GET, REST_PATCH, REST_POST } from '@payloadcms/next/routes'
import { commitTransaction, createLocalReq, getPayload, initTransaction, killTransaction } from 'payload'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { claimUpdate, hasActiveTransaction } from '@xtr-dev/payload-tx'
import { expectTransactions } from '@xtr-dev/payload-tx/testing'

import { createOrders as createOrdersCollection } from '../src/collections/Orders.js'
import { adjustCouponUsage, adjustStock, claimOrderRelease } from '../src/lib/atomic.js'
import { claimCartForCheckout } from '../src/lib/cartCheckout.js'
import {
  isOrderNumberCollision,
  isTransientWriteConflict as isWriteConflictForRetry,
} from '../src/lib/orderNumber.js'
import {
  createPlaceholderImage,
  PLACEHOLDER_IMAGE_HEIGHT,
  PLACEHOLDER_IMAGE_WIDTH,
} from './seed-data/placeholderImage.js'
import { productsSeedData } from './seed-data/products.js'
import { adapterKeepsUpdatedAt, forgetDescriptionText } from './helpers/descriptionText.js'
import { allowLinesWithoutVariant, withLinesWithoutVariant } from './helpers/linesWithoutVariant.js'
import { partialConfig } from './helpers/partialConfig.js'
import { DEFAULT_ECOMMERCE_SLUGS } from '../src/lib/slugs.js'
import {
  calculateOrderTotal,
  CART_LIFETIME_DAYS,
  CHECKOUT_CLAIM_MINUTES,
  DELETE_EXPIRED_CARTS_TASK_SLUG,
  deleteExpiredCarts,
  getRelationshipId,
  isCartExpired,
  isSameCartLine,
  matchesOrderAccessToken,
  backfillProductDescriptionText,
  defaultIsAdmin,
  DEFAULT_MAX_QUANTITY_CAP,
  ECOMMERCE_CUSTOM_KEY,
  payloadEcommerce,
  resolveUnitPrice,
  roundToTwoDecimals,
  slugify,
  toDocumentId,
  getEcommerce,
  getOrderRejection,
  OrderRejectedError,
  useEcommerce,
} from '../src/index.js'

let payload: Payload

/** The orders collection as the plugin builds it for the default collection slugs. */
const createOrders = (options: Parameters<typeof createOrdersCollection>[0] = {}) =>
  createOrdersCollection(options, DEFAULT_ECOMMERCE_SLUGS)

/** True when the suite runs against MongoDB (`pnpm test:mongo`) instead of the default SQLite. */
const usesMongoDB = process.env.DATABASE_ADAPTER === 'mongodb'

/**
 * True when Payload runs its operations in database transactions: on MongoDB and on
 * Postgres (`pnpm test:postgres`). The default SQLite test database has none.
 */
const usesPostgres = process.env.DATABASE_ADAPTER === 'postgres'
const usesTransactions = usesMongoDB || usesPostgres

/**
 * Tells whether an operation failed with MongoDB's transient "write conflict": two
 * transactions wrote the same document and MongoDB aborted one of them. It says nothing
 * about the outcome the operation would have had, and the documented answer is to retry.
 * It never occurs on SQLite or Postgres.
 */
const isTransientWriteConflict = (error: unknown): boolean => {
  const { code, errorLabels, message } = (error ?? {}) as {
    code?: number
    errorLabels?: string[]
    message?: string
  }

  return (
    code === 112 ||
    Boolean(errorLabels?.includes('TransientTransactionError')) ||
    /write conflict/i.test(message ?? '')
  )
}

/**
 * Starts all operations at once and returns how each one ended, in the same order. An
 * operation that MongoDB aborted with a transient write conflict is run again, together
 * with the others that were aborted, until each has either succeeded or failed for a real
 * reason, the way a storefront would retry. On SQLite and Postgres this is a single round.
 */
const settleConcurrently = async <T>(
  operations: Array<() => Promise<T>>,
): Promise<Array<PromiseSettledResult<T>>> => {
  const results: Array<PromiseSettledResult<T>> = new Array(operations.length)
  let pending = operations.map((_, index) => index)

  for (let round = 0; pending.length > 0; round += 1) {
    if (round === 20) {
      throw new Error('Operations kept failing with a transient write conflict after 20 rounds')
    }

    const settled = await Promise.allSettled(pending.map((index) => operations[index]()))
    const retry: number[] = []
    for (const [position, result] of settled.entries()) {
      results[pending[position]] = result
      if (result.status === 'rejected' && isTransientWriteConflict(result.reason)) {
        retry.push(pending[position])
      }
    }
    pending = retry
  }

  return results
}

afterAll(async () => {
  // Payload 3.37 has no payload.destroy(); closing the database adapter is what releases
  // the SQLite file handle so the vitest worker can exit.
  if (typeof payload.db.destroy === 'function') {
    await payload.db.destroy()
  }
})

beforeAll(async () => {
  payload = await getPayload({ config })
})

describe('Ecommerce Plugin integration tests', () => {
  test('should create ecommerce collections', () => {
    expect(payload.collections['products']).toBeDefined()
    expect(payload.collections['categories']).toBeDefined()
    expect(payload.collections['orders']).toBeDefined()
    expect(payload.collections['carts']).toBeDefined()
    expect(payload.collections['coupons']).toBeDefined()
  })

  test('can create a product', async () => {
    const product = await payload.create({
      collection: 'products',
      data: {
        title: 'Test Product',
        price: 2999,
        status: 'active',
      },
    })

    expect(product.title).toBe('Test Product')
    expect(product.price).toBe(2999)
    expect(product.status).toBe('active')
    expect(product.slug).toBeDefined()
  })

  test('can create a category', async () => {
    const category = await payload.create({
      collection: 'categories',
      data: {
        name: 'Test Category',
      },
    })

    expect(category.name).toBe('Test Category')
    expect(category.slug).toBeDefined()
  })

  test('can create a cart', async () => {
    const product = await payload.create({
      collection: 'products',
      data: {
        title: 'Cart Test Product',
        price: 1999,
        status: 'active',
      },
    })

    const cart = await payload.create({
      collection: 'carts',
      data: {
        sessionId: 'test-session',
        items: [
          {
            product: product.id,
            quantity: 2,
          },
        ],
      },
    })

    expect(cart.items).toHaveLength(1)
    expect(cart.items[0].quantity).toBe(2)
    expect(cart.subtotal).toBeGreaterThan(0)
  })

  test('can create a coupon', async () => {
    const coupon = await payload.create({
      collection: 'coupons',
      data: {
        code: 'TEST10',
        type: 'percentage',
        value: 10,
        status: 'active',
      },
    })

    expect(coupon.code).toBe('TEST10')
    expect(coupon.type).toBe('percentage')
    expect(coupon.value).toBe(10)
    expect(coupon.status).toBe('active')
  })

  // The dev app's checkout creates a payment through @xtr-dev/payload-billing's test provider
  // and redirects to /test-payment/<providerId>, so the billing plugin has to load in the dev
  // config and assign a provider id on create.
  test('billing test provider initialises a payment', async () => {
    const payment = await payload.create({
      collection: 'payments',
      data: {
        amount: 2999,
        currency: 'USD',
        provider: 'test',
        status: 'pending',
      },
    })

    expect(payment.providerId).toBeTruthy()
    expect(payment.status).toBe('pending')
  })

  // The dev config's calculateTax hook charges 10% of (subtotal − discount), so the
  // expected totals below include that tax.
  describe('order totals', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    const createProduct = async (title: string, price: number) =>
      await payload.create({
        collection: 'products',
        data: { price, status: 'active', title },
      })

    test('calculateOrderTotal adds tax and shipping, subtracts the discount and never goes below zero', () => {
      expect(calculateOrderTotal({ discount: 5, shipping: 4, subtotal: 50, tax: 4.5 })).toBe(53.5)
      expect(calculateOrderTotal({ subtotal: 50 })).toBe(50)
      expect(calculateOrderTotal({ discount: 80, shipping: 5, subtotal: 50 })).toBe(0)
      // 0.1 + 0.2 is 0.30000000000000004 in floating point.
      expect(calculateOrderTotal({ shipping: 0.2, subtotal: 0.1 })).toBe(0.3)
      expect(calculateOrderTotal({ discount: null, subtotal: 10, tax: undefined })).toBe(10)
    })

    test('an order created without a total gets subtotal − discount + tax + shipping', async () => {
      const product = await createProduct('Totals Direct Product', 20)

      const order = await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          discount: 10,
          items: [{ price: 20, product: product.id, quantity: 3, total: 60 }],
          shipping: 750,
          shippingAddress: address,
          subtotal: 60,
        },
      })

      // 10% of 60 − 10 = 5 cents; 60 − 10 + 5 + 750.
      expect(order.tax).toBe(5)
      expect(order.total).toBe(805)
    })

    test('a total passed by the caller is replaced by the computed total', async () => {
      const product = await createProduct('Totals Override Product', 20)

      const order = await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          items: [{ price: 20, product: product.id, quantity: 1, total: 20 }],
          shipping: 5,
          shippingAddress: address,
          subtotal: 20,
          total: 999,
        },
      })

      expect(order.total).toBe(27)
    })


    test('createOrderFromCart includes shipping, discount and tax in the total', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Totals Cart Product', 25)

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 2,
        sessionId: 'totals-cart-session',
      })

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { discount: 10, shipping: 6, shippingAddress: address },
      })

      expect(order.subtotal).toBe(50)
      expect(order.tax).toBe(4)
      expect(order.total).toBe(50)
    })

    test('updating an order recalculates tax and total only when an amount changes', async () => {
      const product = await createProduct('Totals Update Product', 40)

      const order = await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          items: [{ price: 40, product: product.id, quantity: 1, total: 40 }],
          shipping: 5,
          shippingAddress: address,
          subtotal: 40,
        },
      })
      expect(order.total).toBe(49)

      // A status change touches no amount; the stored tax and total must survive it.
      const shipped = await payload.update({
        id: order.id,
        collection: 'orders',
        data: { status: 'shipped' },
      })
      expect(shipped.tax).toBe(4)
      expect(shipped.total).toBe(49)

      // A changed amount recalculates tax (10% of 40) and the total.
      const reshipped = await payload.update({
        id: order.id,
        collection: 'orders',
        data: { shipping: 12 },
      })
      expect(reshipped.tax).toBe(4)
      expect(reshipped.total).toBe(56)

      const overridden = await payload.update({
        id: order.id,
        collection: 'orders',
        data: { total: 1 },
      })
      expect(overridden.total).toBe(56)
    })

    // Payload hands the hook the stored value of every field an update leaves out, so the
    // hook has to compare with the stored order to know what changed. The tax hook here
    // returns a different amount on every call, standing in for tax rules that changed
    // after the order was placed.
    test('an update that changes no tax input does not call calculateTax again', async () => {
      let calls = 0
      const orders = createOrders({
        hooks: {
          calculateTax: () => {
            calls += 1
            return calls * 100
          },
        },
      })
      const beforeChange = orders.hooks?.beforeChange?.[0]
      const storedOrder = {
        billingAddress: { ...address, phone: null },
        discount: 0,
        items: [{ id: 'row-1', price: 40, product: 1, quantity: 1, total: 40, variant: null }],
        shipping: 5,
        shippingAddress: { ...address, phone: null },
        subtotal: 40,
        tax: 4,
        total: 49,
      }
      const update = async (changes: Record<string, unknown>) =>
        await beforeChange!({
          collection: payload.collections.orders.config,
          context: {},
          // What Payload passes for an update: the changed fields over the stored order.
          data: { ...structuredClone(storedOrder), ...changes },
          operation: 'update',
          originalDoc: storedOrder,
          req: { payload } as never,
        })

      const statusOnly = await update({ status: 'shipped', trackingNumber: 'TRACK-1' })
      expect(calls).toBe(0)
      expect(statusOnly).toMatchObject({ tax: 4, total: 49 })

      // An address without the optional phone equals the stored one, where it is null.
      const sameAddress = await update({ shippingAddress: { ...address } })
      expect(calls).toBe(0)
      expect(sameAddress).toMatchObject({ tax: 4, total: 49 })

      const newShipping = await update({ shipping: 10 })
      expect(calls).toBe(1)
      expect(newShipping).toMatchObject({ tax: 100, total: 150 })

      const newAddress = await update({ shippingAddress: { ...address, country: 'BE' } })
      expect(calls).toBe(2)
      expect(newAddress).toMatchObject({ tax: 200, total: 245 })

      // A caller-supplied tax changes the total without consulting the hook.
      const newTax = await update({ tax: 9 })
      expect(calls).toBe(2)
      expect(newTax).toMatchObject({ tax: 9, total: 54 })
    })

    // The dev config always has a calculateTax hook, so the behaviour without one is
    // checked by running the hooks of an orders collection built without plugin options.
    test('without a calculateTax hook the total still includes shipping and discount', async () => {
      const orders = createOrders()
      const beforeChange = orders.hooks?.beforeChange?.[0]
      expect(beforeChange).toBeDefined()

      const created = await beforeChange!({
        collection: payload.collections.orders.config,
        context: {},
        data: { discount: 5, shipping: 8, subtotal: 30, total: 30 },
        operation: 'create',
        req: { payload } as never,
      })
      expect(created.tax).toBeUndefined()
      expect(created.total).toBe(33)

      const withCallerTax = await beforeChange!({
        collection: payload.collections.orders.config,
        context: {},
        data: { shipping: 8, subtotal: 30, tax: 3 },
        operation: 'create',
        req: { payload } as never,
      })
      expect(withCallerTax.total).toBe(41)

      const updated = await beforeChange!({
        collection: payload.collections.orders.config,
        context: {},
        data: { shipping: 10 },
        operation: 'update',
        originalDoc: { discount: 5, shipping: 8, subtotal: 30, tax: 0, total: 33 },
        req: { payload } as never,
      })
      expect(updated.total).toBe(35)
    })

    // The lines of an order made from a cart are priced by the plugin, so the subtotal is
    // known. A caller that passes another one (a stale cart subtotal after a price change,
    // or a value copied from a request body) is refused instead of being charged it.
    describe('amounts passed to createOrderFromCart', () => {
      const cartWith = async (title: string, price: number, quantity: number) => {
        const ecommerce = getEcommerce(payload)
        const product = await createProduct(title, price)
        const cart = await ecommerce.cart.addToCart({
          productId: product.id,
          quantity,
          sessionId: `amounts-${title}-${Date.now()}-${randomInt(1e6)}`,
        })

        return { cart, ecommerce, product }
      }

      test('a subtotal that differs from the priced lines rejects the order and keeps the cart', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Mismatch Product', 100, 1)

        const error = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address, subtotal: 1 } })
          .catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(OrderRejectedError)
        expect((error as Error).message).toBe(
          'Subtotal 1 does not match the subtotal of the cart lines (100)',
        )
        expect(getOrderRejection(error)).toEqual({
          type: 'amount',
          reason: 'subtotal_mismatch',
          expected: 100,
          received: 1,
        })
        expect((error as { data: { errors: Array<{ path: string }> } }).data.errors[0].path).toBe('subtotal')

        // Nothing was ordered: the cart still has its line.
        const kept = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
        expect(kept.items).toHaveLength(1)
      })

      test('the subtotal of a cart whose product changed price since is refused', async () => {
        const { cart, ecommerce, product } = await cartWith('Amounts Stale Product', 100, 1)
        await payload.update({ id: product.id, collection: 'products', data: { price: 400 } })

        // What the demo checkout used to do: pass the subtotal stored on the cart.
        await expect(
          ecommerce.orders.createOrderFromCart({
            cartId: cart.id,
            orderData: { shippingAddress: address, subtotal: cart.subtotal },
          }),
        ).rejects.toMatchObject({
          rejection: { type: 'amount', reason: 'subtotal_mismatch', expected: 400, received: 100 },
        })

        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        })
        expect(order.subtotal).toBe(400)
      })

      test('a subtotal that is not a number is refused', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Text Product', 100, 1)

        await expect(
          ecommerce.orders.createOrderFromCart({
            cartId: cart.id,
            orderData: { shippingAddress: address, subtotal: '100' as never },
          }),
        ).rejects.toMatchObject({
          rejection: { type: 'amount', reason: 'subtotal_mismatch', expected: 100, received: '100' },
        })
      })

      test('a subtotal equal to the priced lines after money rounding is accepted, and the computed one is stored', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Equal Product', 1999, 3)

        // 3 × 1999 is 5997; a caller that converted 59.97 to cents without rounding has
        // 5996.999999999999.
        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address, subtotal: 59.97 * 100 },
        })

        expect(order.subtotal).toBe(5997)
      })

      test('a discount above the subtotal is lowered to the subtotal', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Discount Product', 100, 1)

        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { discount: 100000, shipping: 6, shippingAddress: address },
        })

        // Tax in the dev config is 10% of (subtotal − discount), so 0 here; shipping is
        // still charged, which an unbounded discount used to swallow.
        expect(order).toMatchObject({ discount: 100, shipping: 6, subtotal: 100, tax: 0, total: 6 })
      })

      test('a negative discount is still refused', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Negative Product', 100, 1)

        await expect(
          ecommerce.orders.createOrderFromCart({
            cartId: cart.id,
            orderData: { discount: -5, shippingAddress: address },
          }),
        ).rejects.toMatchObject({ name: 'ValidationError' })
      })

      test('tax, shipping and the statuses are stored as the server code passes them', async () => {
        const { cart, ecommerce } = await cartWith('Amounts Caller Product', 100, 1)

        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { paymentStatus: 'paid', shipping: 7, shippingAddress: address, status: 'processing' },
        })

        expect(order).toMatchObject({ paymentStatus: 'paid', shipping: 7, status: 'processing', total: 117 })
      })
    })

    // The same bound applies to an order created directly (Local API, admin panel, REST
    // as an admin) and to an update, because it is the orders collection that enforces it.
    test('an order created or updated directly has its discount lowered to the subtotal', async () => {
      const product = await createProduct('Totals Capped Discount Product', 1000)

      const order = await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          discount: 5000,
          items: [{ price: 1000, product: product.id, quantity: 1, total: 1000 }],
          shipping: 400,
          shippingAddress: address,
          subtotal: 1000,
        },
      })
      expect(order).toMatchObject({ discount: 1000, tax: 0, total: 400 })

      const lowered = await payload.update({ id: order.id, collection: 'orders', data: { discount: 300 } })
      expect(lowered).toMatchObject({ discount: 300, tax: 70, total: 1170 })

      const raised = await payload.update({ id: order.id, collection: 'orders', data: { discount: 9900 } })
      expect(raised).toMatchObject({ discount: 1000, tax: 0, total: 400 })

      // A status change leaves the amounts alone.
      const shipped = await payload.update({ id: order.id, collection: 'orders', data: { status: 'shipped' } })
      expect(shipped).toMatchObject({ discount: 1000, total: 400 })
    })
  })

  // How a coupon reaches an order: the caller passes the coupon (id, or code through
  // createOrderFromCart) and the orders collection validates it and sets the discount and,
  // for a free shipping coupon, the shipping cost. The dev config taxes 10% of
  // (subtotal − discount).
  describe('coupons on orders', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    const createProduct = async (title: string, price: number, extra: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'products',
        data: { price, status: 'active', title, ...extra },
      })

    const createOrderWith = async (
      product: Awaited<ReturnType<typeof createProduct>>,
      extra: Record<string, unknown>,
    ) =>
      await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          items: [{ price: product.price, product: product.id, quantity: 1, total: product.price }],
          shippingAddress: address,
          subtotal: product.price,
          ...extra,
        },
      })

    test('coupon codes are stored in upper case and found in any case', async () => {
      const ecommerce = getEcommerce(payload)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: ' lowercase15 ', status: 'active', type: 'percentage', value: 15 },
      })
      expect(coupon.code).toBe('LOWERCASE15')

      const result = await ecommerce.coupons.validateCoupon({ cartTotal: 200, code: 'Lowercase15' })
      expect(result).toMatchObject({ discount: 30, freeShipping: false, valid: true })
    })

    test('validateCoupon reports a free shipping coupon with freeShipping and no discount', async () => {
      const ecommerce = getEcommerce(payload)
      await payload.create({
        collection: 'coupons',
        data: { code: 'SHIPFREE', status: 'active', type: 'freeShipping' },
      })

      const result = await ecommerce.coupons.validateCoupon({ cartTotal: 40, code: 'SHIPFREE' })
      expect(result).toMatchObject({ discount: 0, freeShipping: true, valid: true })

      const missing = await ecommerce.coupons.validateCoupon({ cartTotal: 40, code: 'NOSUCHCODE' })
      expect(missing).toMatchObject({ discount: 0, freeShipping: false, valid: false })
    })

    test('validateCoupon caps a discount at the cart total', async () => {
      const ecommerce = getEcommerce(payload)
      await payload.create({
        collection: 'coupons',
        data: { code: 'FIXED50', status: 'active', type: 'fixed', value: 50 },
      })

      const result = await ecommerce.coupons.validateCoupon({ cartTotal: 30, code: 'FIXED50' })
      expect(result).toMatchObject({ discount: 30, valid: true })
    })

    test('an order with a free shipping coupon ships for zero', async () => {
      const product = await createProduct('Free Shipping Product', 40)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'SHIPFREEORDER', status: 'active', type: 'freeShipping' },
      })

      const order = await createOrderWith(product, { coupon: coupon.id, shipping: 10 })

      expect(order.shipping).toBe(0)
      expect(order.discount).toBe(0)
      expect(order.tax).toBe(4)
      expect(order.total).toBe(44)
    })

    test('an order with a coupon gets the discount computed by the plugin, not the caller', async () => {
      const product = await createProduct('Coupon Discount Product', 80)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'QUARTER', maxDiscount: 15, status: 'active', type: 'percentage', value: 25 },
      })

      const order = await createOrderWith(product, { coupon: coupon.id, discount: 79, shipping: 5 })

      // 25% of 80 is 20, capped at maxDiscount 15; tax is 10% of (80 − 15) = 6.5 cents,
      // rounded to 7.
      expect(order.discount).toBe(15)
      expect(order.tax).toBe(7)
      expect(order.total).toBe(77)
    })

    test('an order without a coupon keeps the discount passed by the caller', async () => {
      const product = await createProduct('Manual Discount Product', 80)

      const order = await createOrderWith(product, { discount: 30 })

      expect(order.discount).toBe(30)
      expect(order.total).toBe(55)
    })

    test.each([
      { name: 'an inactive coupon', data: { status: 'inactive' }, error: 'not active', reason: 'inactive' },
      {
        name: 'a coupon that is not valid yet',
        data: { validFrom: new Date(Date.now() + 86_400_000).toISOString() },
        error: 'not yet valid',
        reason: 'not_yet_valid',
      },
      {
        name: 'a coupon past its end date',
        // The coupons collection marks such a coupon expired when it is saved.
        data: { validUntil: new Date(Date.now() - 86_400_000).toISOString() },
        error: 'has expired',
        reason: 'expired',
      },
      {
        name: 'a coupon whose usage limit is reached',
        data: { usageCount: 3, usageLimit: 3 },
        error: 'usage limit reached',
        reason: 'usage_limit',
      },
      {
        name: 'a cart below the minimum purchase',
        data: { minPurchase: 500 },
        error: 'Minimum purchase',
        reason: 'min_purchase',
        details: { minPurchase: 500 },
      },
      {
        name: 'a coupon with a customer limit and no customer',
        data: { customerLimit: 1 },
        error: 'signed-in customer',
        reason: 'customer_required',
      },
    ])('an order with $name is rejected and the error says why', async ({ data, details, error, name, reason }) => {
      const product = await createProduct(`Rejected Coupon Product ${name}`, 50)
      const coupon = await payload.create({
        collection: 'coupons',
        data: {
          code: `REJECT-${name.replace(/[^a-z]/gi, '')}`,
          status: 'active',
          type: 'percentage',
          value: 10,
          ...data,
        },
      })

      const rejection = await createOrderWith(product, { coupon: coupon.id }).catch((thrown) => thrown)

      expect(rejection).toMatchObject({
        data: { errors: [{ message: expect.stringContaining(error), path: 'coupon' }] },
        name: 'ValidationError',
      })
      expect(rejection).toBeInstanceOf(OrderRejectedError)
      expect(rejection.message).toContain(error)
      expect(getOrderRejection(rejection)).toEqual({ type: 'coupon', reason, ...details })
    })

    test('an order with a coupon that does not exist is rejected with reason not_found', async () => {
      const product = await createProduct('Missing Coupon Product', 50)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'DELETEDBEFOREUSE', status: 'active', type: 'fixed', value: 5 },
      })
      await payload.delete({ id: coupon.id, collection: 'coupons' })

      const rejection = await createOrderWith(product, { coupon: coupon.id }).catch((thrown) => thrown)

      expect(getOrderRejection(rejection)).toEqual({ type: 'coupon', reason: 'not_found' })
    })

    test('getOrderRejection returns undefined for anything that is not an order rejection', () => {
      expect(getOrderRejection(new Error('Not enough stock for "Lookalike"'))).toBeUndefined()
      expect(getOrderRejection(undefined)).toBeUndefined()
      expect(getOrderRejection('Coupon has expired')).toBeUndefined()
      expect(getOrderRejection({ data: { rejection: { type: 'other', reason: 'x' } } })).toBeUndefined()
      // The shape of one entry of a REST error response's `errors` array.
      expect(
        getOrderRejection({ data: { rejection: { type: 'coupon', reason: 'expired' } }, name: 'ValidationError' }),
      ).toEqual({ type: 'coupon', reason: 'expired' })
    })

    test('usage limit is enforced while the coupon is still active', async () => {
      const product = await createProduct('Usage Limit Product', 50)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'ONCEONLY', status: 'active', type: 'fixed', usageLimit: 1, value: 5 },
      })

      const first = await createOrderWith(product, { coupon: coupon.id })
      expect(first.discount).toBe(5)

      await expect(createOrderWith(product, { coupon: coupon.id })).rejects.toThrow()
    })

    test('product and category restrictions are checked against the order items', async () => {
      const category = await payload.create({
        collection: 'categories',
        data: { name: 'Order Coupon Category' },
      })
      const inCategory = await createProduct('Order Coupon In Category', 60, {
        categories: [category.id],
      })
      const outside = await createProduct('Order Coupon Outside', 60)

      const categoryCoupon = await payload.create({
        collection: 'coupons',
        data: {
          appliesToCategories: [category.id],
          code: 'ORDERCATEGORY',
          status: 'active',
          type: 'fixed',
          value: 6,
        },
      })
      const productCoupon = await payload.create({
        collection: 'coupons',
        data: {
          appliesToProducts: [inCategory.id],
          code: 'ORDERPRODUCT',
          status: 'active',
          type: 'fixed',
          value: 6,
        },
      })

      expect((await createOrderWith(inCategory, { coupon: categoryCoupon.id })).discount).toBe(6)
      expect((await createOrderWith(inCategory, { coupon: productCoupon.id })).discount).toBe(6)

      await expect(createOrderWith(outside, { coupon: categoryCoupon.id })).rejects.toMatchObject({
        data: { errors: [{ message: expect.stringContaining('categories'), path: 'coupon' }] },
      })
      await expect(createOrderWith(outside, { coupon: productCoupon.id })).rejects.toMatchObject({
        data: { errors: [{ message: expect.stringContaining('products'), path: 'coupon' }] },
      })
    })

    test('the per-customer limit counts the earlier orders of that customer', async () => {
      const product = await createProduct('Customer Limit Product', 50)
      const user = await payload.create({
        collection: 'users',
        data: { email: 'customer-limit@example.com', password: 'customer-limit-password' },
      })
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'ONEPERCUSTOMER', customerLimit: 1, status: 'active', type: 'fixed', value: 5 },
      })

      await createOrderWith(product, { coupon: coupon.id, user: user.id })

      await expect(
        createOrderWith(product, { coupon: coupon.id, user: user.id }),
      ).rejects.toMatchObject({
        data: { errors: [{ message: expect.stringContaining('Customer usage limit') }] },
      })

      // The limit cannot be counted for an order without a customer, so the coupon is
      // refused instead of being unlimited for guests.
      await expect(createOrderWith(product, { coupon: coupon.id })).rejects.toMatchObject({
        data: { errors: [{ message: expect.stringContaining('signed-in customer'), path: 'coupon' }] },
      })
    })

    test('validateCoupon names the reason of every refusal, and returns the refused coupon with fullDocument', async () => {
      const ecommerce = getEcommerce(payload)
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
      const product = await createProduct('Refusal Reason Product', 50)
      const category = await payload.create({ collection: 'categories', data: { name: 'Refusal Reason Category' } })
      const user = await payload.create({
        collection: 'users',
        data: { email: 'refusal-reason@example.com', password: 'refusal-reason-password' },
      })

      const createCoupon = async (code: string, extra: Record<string, unknown>) =>
        await payload.create({
          collection: 'coupons',
          data: { code, status: 'active', type: 'fixed', value: 5, ...extra },
        })

      const refusals: Array<[string, Record<string, unknown>]> = [
        ['inactive', { status: 'inactive' }],
        ['not_yet_valid', { validFrom: tomorrow }],
        ['expired', { validUntil: yesterday }],
        ['usage_limit', { usageCount: 1, usageLimit: 1 }],
        ['customer_required', { customerLimit: 1 }],
        ['min_purchase', { minPurchase: 4000 }],
        ['not_applicable', { appliesToProducts: [product.id] }],
        ['not_applicable', { appliesToCategories: [category.id] }],
      ]

      for (const [index, [reason, extra]] of refusals.entries()) {
        const coupon = await createCoupon(`REFUSED${index}`, extra)
        const preview = await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: coupon.code })
        expect(preview, reason).toMatchObject({ code: coupon.code, discount: 0, reason, valid: false })
        expect(preview, reason).not.toHaveProperty('coupon')
        expect(preview.minPurchase, reason).toBe(reason === 'min_purchase' ? 4000 : undefined)

        const result = await ecommerce.coupons.validateCoupon(
          { cartTotal: 20, code: coupon.code },
          { fullDocument: true },
        )

        expect(result, reason).toMatchObject({
          coupon: { id: coupon.id, code: coupon.code },
          discount: 0,
          error: expect.any(String),
          freeShipping: false,
          reason,
          valid: false,
        })
        // The amount is only reported for the refusal it explains.
        expect(result.minPurchase, reason).toBe(reason === 'min_purchase' ? 4000 : undefined)
      }

      // A coupon is expired by its status or by its end date; both say so in the same words.
      const expiredByStatus = await createCoupon('REFUSEDEXPIREDSTATUS', { status: 'expired' })
      const expiredByDate = await createCoupon('REFUSEDEXPIREDDATE', {})
      // Written past the collection hook, which would turn the status into `expired`.
      // The whole document is passed because older SQL adapters insert-or-update the row.
      const { id: expiredByDateId, ...expiredByDateFields } = expiredByDate
      await payload.db.updateOne({
        id: expiredByDateId,
        collection: 'coupons',
        data: { ...expiredByDateFields, validUntil: yesterday },
      })
      for (const coupon of [expiredByStatus, expiredByDate]) {
        expect(
          await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: coupon.code }),
        ).toMatchObject({ error: 'Coupon has expired', reason: 'expired', valid: false })
      }
      expect(
        await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: 'REFUSED0' }),
      ).toMatchObject({ error: 'Coupon is not active', reason: 'inactive', valid: false })

      // No coupon has the code, so there is no document to return.
      const missing = await ecommerce.coupons.validateCoupon(
        { cartTotal: 20, code: 'REFUSEDMISSING' },
        { fullDocument: true },
      )
      expect(missing).toMatchObject({ error: 'Coupon not found', reason: 'not_found', valid: false })
      expect(missing.coupon).toBeUndefined()

      // With a customer, a per-customer coupon is usable until that customer's orders reach the limit.
      const limited = await createCoupon('REFUSEDPERCUSTOMER', { customerLimit: 1 })
      const preview = { cartTotal: 20, code: limited.code, userId: user.id }
      const allowed = await ecommerce.coupons.validateCoupon(preview)
      expect(allowed).toMatchObject({ discount: 5, valid: true })
      expect(allowed.reason).toBeUndefined()

      await createOrderWith(product, { coupon: limited.id, user: user.id })
      expect(await ecommerce.coupons.validateCoupon(preview, { fullDocument: true })).toMatchObject({
        coupon: { id: limited.id },
        reason: 'customer_limit',
        valid: false,
      })
    })

    test('validateCoupon tells the outcome and nothing else about the coupon', async () => {
      const ecommerce = getEcommerce(payload)
      await payload.create({
        collection: 'coupons',
        data: {
          code: 'PREVIEWSECRET',
          description: 'Internal: for the spring campaign',
          minPurchase: 50,
          status: 'active',
          type: 'percentage',
          usageCount: 2,
          usageLimit: 7,
          value: 10,
        },
      })

      // toEqual compares the whole object, so a key that is not listed here fails the test.
      expect(await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: ' previewsecret ' })).toEqual({
        code: 'PREVIEWSECRET',
        discount: 10,
        freeShipping: false,
        type: 'percentage',
        valid: true,
        value: 10,
      })

      expect(await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: 'previewsecret' })).toEqual({
        code: 'PREVIEWSECRET',
        discount: 0,
        error: 'Minimum purchase amount of 50 required',
        freeShipping: false,
        minPurchase: 50,
        reason: 'min_purchase',
        valid: false,
      })

      // No coupon has the code: the code that was looked up is reported.
      expect(await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: ' nosuchcode' })).toEqual({
        code: 'NOSUCHCODE',
        discount: 0,
        error: 'Coupon not found',
        freeShipping: false,
        reason: 'not_found',
        valid: false,
      })

      await payload.create({
        collection: 'coupons',
        data: { code: 'PREVIEWSHIPPING', status: 'active', type: 'freeShipping', usageLimit: 3 },
      })
      expect(await ecommerce.coupons.applyCoupon('previewshipping', 20)).toEqual({
        code: 'PREVIEWSHIPPING',
        discount: 0,
        freeShipping: true,
        type: 'freeShipping',
        valid: true,
      })

      // Only the boolean switches the documents on, in the options and nowhere else.
      for (const options of [{ fullDocument: 'true' }, { fullDocument: 1 }, 'true', true]) {
        expect(
          await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'PREVIEWSECRET' }, options as never),
        ).not.toHaveProperty('coupon')
      }
      expect(
        await ecommerce.coupons.validateCoupon({ cartTotal: 100, code: 'PREVIEWSECRET', fullDocument: true } as never),
      ).not.toHaveProperty('coupon')

      const full = await ecommerce.coupons.validateCoupon(
        { cartTotal: 100, code: 'PREVIEWSECRET' },
        { fullDocument: true },
      )
      expect(full).toMatchObject({
        coupon: { description: 'Internal: for the spring campaign', usageCount: 2, usageLimit: 7 },
        discount: 10,
        valid: true,
      })
      expect(
        await ecommerce.coupons.applyCoupon('PREVIEWSECRET', 100, undefined, undefined, undefined, {
          fullDocument: true,
        }),
      ).toMatchObject({ coupon: { usageCount: 2 }, valid: true })
    })

    test('createOrderFromCart takes the address from orderData only', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Order Data Only Product', 30)
      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'order-data-only-session',
      })

      // The address next to cartId, as the first releases accepted it, is not read.
      for (const params of [{ cartId: cart.id, shippingAddress: address }, { cartId: cart.id }]) {
        await expect(ecommerce.orders.createOrderFromCart(params as any)).rejects.toThrow(
          'Shipping address is required: pass it as orderData.shippingAddress',
        )
      }
      expect((await payload.findByID({ id: cart.id, collection: 'carts' })).items).toHaveLength(1)

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { notes: 'Ring twice', paymentMethod: 'invoice', shippingAddress: address },
      })
      expect(order).toMatchObject({ notes: 'Ring twice', paymentMethod: 'invoice' })
      expect(order.shippingAddress.address1).toBe(address.address1)
      // Without a billing address the shipping address is used.
      expect(order.billingAddress.address1).toBe(address.address1)
    })

    test('createOrderFromCart applies a coupon given by code', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Cart Coupon Code Product', 30)
      await payload.create({
        collection: 'coupons',
        data: { code: 'CARTSHIPFREE', status: 'active', type: 'freeShipping' },
      })

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 2,
        sessionId: 'cart-coupon-code-session',
      })

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { couponCode: 'cartshipfree', shipping: 9, shippingAddress: address },
      })

      expect(order.shipping).toBe(0)
      expect(order.total).toBe(66)
      expect(getRelationshipId(order.coupon)).toBeDefined()

      const secondCart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'cart-coupon-code-session',
      })
      await expect(
        ecommerce.orders.createOrderFromCart({
          cartId: secondCart.id,
          orderData: { couponCode: 'DOESNOTEXIST', shippingAddress: address },
        }),
      ).rejects.toSatisfy(
        (thrown: any) =>
          thrown.message === 'Coupon not found: DOESNOTEXIST' &&
          thrown.data.errors[0].path === 'coupon' &&
          getOrderRejection(thrown)?.reason === 'not_found',
      )
      // A rejected order leaves the cart as it was.
      const cartAfter = await payload.findByID({ id: secondCart.id, collection: 'carts' })
      expect(cartAfter.items).toHaveLength(1)
    })
  })

  // Stock and coupon usage are changed with one conditional database statement per order
  // line (see src/lib/atomic.ts). On SQLite the test database has no transactions, so a
  // failed order is cleaned up by the plugin itself; on MongoDB (`pnpm test:mongo`) and
  // Postgres (`pnpm test:postgres`) every operation runs in a transaction and a failed
  // order is rolled back.
  describe('order side effects', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    const createProduct = async (title: string, extra: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title, ...extra },
      })

    const tracked = (quantity: number) => ({ inventory: { quantity, trackQuantity: true } })

    type Line = { product: { id: number | string }; quantity: number; variant?: string }

    const createOrder = async (lines: Line[], extra: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'orders',
        data: {
          billingAddress: address,
          items: lines.map(({ product, quantity, variant }) => ({
            price: 10,
            product: product.id,
            quantity,
            total: 10 * quantity,
            variant,
          })),
          shippingAddress: address,
          subtotal: lines.reduce((sum, line) => sum + 10 * line.quantity, 0),
          ...extra,
        },
      })

    const stockOf = async (product: { id: number | string }) =>
      (await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity

    const variantStockOf = async (product: { id: number | string }, name: string) =>
      (await payload.findByID({ id: product.id, collection: 'products' })).variants.find(
        (variant: { name: string }) => variant.name === name,
      ).inventory

    const ordersContaining = async (product: { id: number | string }) =>
      (
        await payload.count({
          collection: 'orders',
          where: { 'items.product': { equals: product.id } },
        })
      ).totalDocs

    test('an order for more than the stock is rejected, names the product and changes nothing', async () => {
      const plenty = await createProduct('Stock Plenty Product', tracked(5))
      const scarce = await createProduct('Stock Scarce Product', tracked(2))

      await expect(
        createOrder([
          { product: plenty, quantity: 1 },
          { product: scarce, quantity: 3 },
        ]),
      ).rejects.toMatchObject({
        data: {
          errors: [
            {
              message: 'Not enough stock for "Stock Scarce Product": 3 requested, 2 available',
              path: 'items',
            },
          ],
        },
        name: 'ValidationError',
      })

      expect(await stockOf(plenty)).toBe(5)
      expect(await stockOf(scarce)).toBe(2)
      expect(await ordersContaining(scarce)).toBe(0)
    })

    test('a stock rejection names the product, the units requested and the units available', async () => {
      const scarce = await createProduct('Stock Reason Product', tracked(2))

      const rejection = await createOrder([
        { product: scarce, quantity: 2 },
        { product: scarce, quantity: 1 },
      ]).catch((thrown) => thrown)

      expect(rejection).toBeInstanceOf(OrderRejectedError)
      expect(rejection.rejection).toEqual(getOrderRejection(rejection))
      expect(getOrderRejection(rejection)).toEqual({
        type: 'stock',
        reason: 'out_of_stock',
        product: scarce.id,
        requested: 3,
        available: 2,
      })
    })

    test('a stock rejection names the variant only when the variant has its own stock', async () => {
      const product = await createProduct('Stock Reason Variant Product', {
        ...tracked(1),
        variants: [{ name: 'Small', inventory: 0 }, { name: 'Shared' }],
      })

      const ownStock = await createOrder([{ product, quantity: 1, variant: 'Small' }]).catch((thrown) => thrown)
      expect(getOrderRejection(ownStock)).toEqual({
        type: 'stock',
        reason: 'out_of_stock',
        product: product.id,
        variant: 'Small',
        requested: 1,
        available: 0,
      })

      const sharedStock = await createOrder([{ product, quantity: 2, variant: 'Shared' }]).catch(
        (thrown) => thrown,
      )
      expect(getOrderRejection(sharedStock)).toEqual({
        type: 'stock',
        reason: 'out_of_stock',
        product: product.id,
        requested: 2,
        available: 1,
      })
    })

    test('two lines for the same product are checked together', async () => {
      const product = await createProduct('Stock Split Lines Product', tracked(3))

      await expect(
        createOrder([
          { product, quantity: 2 },
          { product, quantity: 2 },
        ]),
      ).rejects.toThrow('4 requested, 3 available')
      expect(await stockOf(product)).toBe(3)

      const order = await createOrder([
        { product, quantity: 2 },
        { product, quantity: 1 },
      ])
      expect(order.inventoryReduced).toBe(true)
      expect(await stockOf(product)).toBe(0)
    })

    test('a product that does not track its quantity can always be ordered', async () => {
      const product = await createProduct('Stock Untracked Product', {
        inventory: { quantity: 0, trackQuantity: false },
      })

      const order = await createOrder([{ product, quantity: 50 }])

      expect(order.inventoryReduced).toBe(false)
      expect(await stockOf(product)).toBe(0)
    })

    test('a variant with its own inventory is checked and reduced on its own', async () => {
      const product = await createProduct('Stock Variant Product', {
        ...tracked(10),
        variants: [
          { name: 'Small', inventory: 1 },
          { name: 'Large', inventory: 4 },
          // No inventory number of its own: draws from the product's quantity.
          { name: "Collector's" },
        ],
      })

      await expect(createOrder([{ product, quantity: 2, variant: 'Small' }])).rejects.toThrow(
        'Not enough stock for "Stock Variant Product" (variant "Small"): 2 requested, 1 available',
      )

      await createOrder([
        { product, quantity: 3, variant: 'Large' },
        { product, quantity: 2, variant: "Collector's" },
      ])

      expect(await variantStockOf(product, 'Small')).toBe(1)
      expect(await variantStockOf(product, 'Large')).toBe(1)
      expect(await stockOf(product)).toBe(8)
    })

    test('two concurrent orders for the last unit: exactly one succeeds', async () => {
      const product = await createProduct('Stock Last Unit Product', tracked(1))

      const results = await settleConcurrently([
        () => createOrder([{ product, quantity: 1 }]),
        () => createOrder([{ product, quantity: 1 }]),
      ])

      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
      expect(rejected.reason.data.errors[0].message).toContain(
        'Not enough stock for "Stock Last Unit Product"',
      )
      // Whether the loser failed the first check or lost the conditional update depends on
      // timing; only in the first case is there a current `available` to report.
      expect(getOrderRejection(rejected.reason)).toMatchObject({
        type: 'stock',
        reason: 'out_of_stock',
        product: product.id,
        requested: 1,
      })
      expect(await stockOf(product)).toBe(0)
      // The losing order is not left behind.
      expect(await ordersContaining(product)).toBe(1)
    })

    test('many concurrent orders never take more than the stock', async () => {
      const product = await createProduct('Stock Rush Product', tracked(3))

      const results = await settleConcurrently(
        Array.from({ length: 8 }, () => () => createOrder([{ product, quantity: 1 }])),
      )

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3)
      expect(await stockOf(product)).toBe(0)
      expect(await ordersContaining(product)).toBe(3)
    })

    test('an order that loses the race on its second line gives back the first line', async () => {
      const plenty = await createProduct('Stock Race Plenty Product', tracked(10))
      const last = await createProduct('Stock Race Last Product', tracked(1))

      const results = await settleConcurrently([
        () =>
          createOrder([
            { product: plenty, quantity: 2 },
            { product: last, quantity: 1 },
          ]),
        () =>
          createOrder([
            { product: plenty, quantity: 2 },
            { product: last, quantity: 1 },
          ]),
      ])

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(await stockOf(plenty)).toBe(8)
      expect(await stockOf(last)).toBe(0)
    })

    test('concurrent orders cannot take a coupon past its usage limit', async () => {
      const product = await createProduct('Coupon Race Product', tracked(10))
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'RACEONCE', status: 'active', type: 'fixed', usageLimit: 1, value: 1 },
      })

      const results = await settleConcurrently([
        () => createOrder([{ product, quantity: 1 }], { coupon: coupon.id }),
        () => createOrder([{ product, quantity: 1 }], { coupon: coupon.id }),
        () => createOrder([{ product, quantity: 1 }], { coupon: coupon.id }),
      ])

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(getOrderRejection(result.reason)).toEqual({ type: 'coupon', reason: 'usage_limit' })
        }
      }
      const couponAfter = await payload.findByID({ id: coupon.id, collection: 'coupons' })
      expect(couponAfter.usageCount).toBe(1)
      // The rejected orders gave their stock back and were removed.
      expect(await stockOf(product)).toBe(9)
      expect(await ordersContaining(product)).toBe(1)
    })

    // The dev config's afterCreateOrder hook throws for this note.
    test('an order whose afterCreateOrder hook fails is not created and takes nothing', async () => {
      const product = await createProduct('Failing Hook Product', tracked(5))
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'FAILINGHOOK', status: 'active', type: 'fixed', value: 1 },
      })

      await expect(
        createOrder([{ product, quantity: 2 }], {
          coupon: coupon.id,
          notes: 'test: fail in afterCreateOrder',
        }),
      ).rejects.toThrow('afterCreateOrder failed')

      expect(await stockOf(product)).toBe(5)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(0)
      expect(await ordersContaining(product)).toBe(0)
    })

    // The dev config's calculateTax hook throws for a shipping address with this address2.
    const taxFailingAddress = { ...address, address2: 'test: fail in calculateTax' }

    test('an order whose calculateTax hook fails is not created and takes nothing', async () => {
      const product = await createProduct('Failing Tax Create Product', tracked(5))
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'FAILINGTAX', status: 'active', type: 'fixed', value: 1 },
      })

      await expect(
        createOrder([{ product, quantity: 2 }], {
          coupon: coupon.id,
          shippingAddress: taxFailingAddress,
        }),
      ).rejects.toThrow('Order was not created: tax could not be calculated (tax service unavailable)')

      expect(await stockOf(product)).toBe(5)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(0)
      expect(await ordersContaining(product)).toBe(0)
    })

    test('createOrderFromCart fails and keeps the cart when the calculateTax hook fails', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Failing Tax Cart Product', tracked(5))
      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 2,
        sessionId: 'failing-tax-cart-session',
      })

      await expect(
        ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: taxFailingAddress },
        }),
      ).rejects.toThrow('tax could not be calculated')

      expect(await stockOf(product)).toBe(5)
      expect(await ordersContaining(product)).toBe(0)
      // The customer can retry: the cart still holds the line.
      expect((await payload.findByID({ id: cart.id, collection: 'carts' })).items).toHaveLength(1)
    })

    test('an update whose calculateTax hook fails changes nothing, including stock and coupon use', async () => {
      const product = await createProduct('Failing Tax Update Product', tracked(5))
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'FAILINGTAXUPDATE', status: 'active', type: 'fixed', value: 1 },
      })
      const order = await createOrder([{ product, quantity: 2 }], { coupon: coupon.id })
      expect(await stockOf(product)).toBe(3)

      // The address change makes the tax hook run and fail; the cancellation in the same
      // update must not go through, so the order keeps its stock and its coupon use.
      await expect(
        payload.update({
          id: order.id,
          collection: 'orders',
          data: { shippingAddress: taxFailingAddress, status: 'cancelled' },
        }),
      ).rejects.toThrow('Order was not updated: tax could not be calculated (tax service unavailable)')

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored).toMatchObject({
        couponUsageCounted: true,
        inventoryReduced: true,
        status: 'pending',
        tax: order.tax,
        total: order.total,
      })
      expect(stored.shippingAddress.address2 ?? null).toBeNull()
      expect(await stockOf(product)).toBe(3)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(1)

      // An update that changes no tax input does not call the hook, so the order can still
      // be cancelled, and that gives everything back once.
      await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
      expect(await stockOf(product)).toBe(5)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(0)
    })

    test.each([
      { name: 'NaN', value: Number.NaN },
      { name: 'undefined', value: undefined },
      { name: 'a string', value: '4' },
    ])('a calculateTax hook that returns $name fails the order', async ({ value }) => {
      const orders = createOrders({ hooks: { calculateTax: () => value as never } })
      const beforeChange = orders.hooks?.beforeChange?.[0]

      await expect(
        beforeChange!({
          collection: payload.collections.orders.config,
          context: {},
          data: { shipping: 8, subtotal: 30, status: 'cancelled' },
          operation: 'create',
          req: { payload } as never,
        }),
      ).rejects.toThrow('tax could not be calculated (the calculateTax hook returned')
    })

    test('the error of a failing calculateTax hook keeps the original error as its cause', async () => {
      const original = new Error('rate table missing')
      const orders = createOrders({
        hooks: {
          calculateTax: () => {
            throw original
          },
        },
      })

      const failure = await orders.hooks!.beforeChange![0]({
        collection: payload.collections.orders.config,
        context: {},
        data: { subtotal: 30, status: 'cancelled' },
        operation: 'create',
        req: { payload } as never,
      }).then(
        () => undefined,
        (error: Error) => error,
      )

      expect(failure?.message).toBe('Order was not created: tax could not be calculated (rate table missing)')
      expect(failure?.cause).toBe(original)
    })

    test.each(['cancelled', 'refunded'] as const)(
      'moving an order to %s restores stock and the coupon use exactly once',
      async (status) => {
        const product = await createProduct(`Restore Product ${status}`, {
          ...tracked(10),
          variants: [{ name: 'Blue', inventory: 5 }],
        })
        const coupon = await payload.create({
          collection: 'coupons',
          data: { code: `RESTORE-${status}`, status: 'active', type: 'fixed', usageLimit: 1, value: 1 },
        })

        allowLinesWithoutVariant(payload)
        const order = await createOrder(
          [
            { product, quantity: 4 },
            { product, quantity: 2, variant: 'Blue' },
          ],
          { coupon: coupon.id },
        )
        expect(order).toMatchObject({ couponUsageCounted: true, inventoryReduced: true })
        expect(await stockOf(product)).toBe(6)
        expect(await variantStockOf(product, 'Blue')).toBe(3)

        // An update that keeps the order open changes nothing.
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'processing' } })
        expect(await stockOf(product)).toBe(6)

        const released = await payload.update({
          id: order.id,
          collection: 'orders',
          data: { status },
        })
        expect(released).toMatchObject({ couponUsageCounted: false, inventoryReduced: false })
        expect(await stockOf(product)).toBe(10)
        expect(await variantStockOf(product, 'Blue')).toBe(5)
        expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(0)

        // Later updates, including a second cancellation or a refund of the cancelled
        // order, must not put the stock back again.
        await payload.update({ id: order.id, collection: 'orders', data: { notes: 'called customer' } })
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'refunded' } })
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
        // A caller cannot make the order look like it holds stock again.
        await payload.update({
          id: order.id,
          collection: 'orders',
          data: { inventoryReduced: true, status: 'cancelled' },
        })
        // Reopening does not take stock again, so cancelling once more gives nothing back.
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'pending' } })
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })

        expect(await stockOf(product)).toBe(10)
        expect(await variantStockOf(product, 'Blue')).toBe(5)
        expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(0)

        // The coupon use that was given back can be used by another order.
        const next = await createOrder([{ product, quantity: 1 }], { coupon: coupon.id })
        expect(next.couponUsageCounted).toBe(true)
      },
    )

    // Every update below reads the order while its flags are still set. Only the atomic
    // claim of each flag (claimOrderRelease) keeps all but one from giving the stock back.
    test.each([
      { name: 'eight simultaneous cancellations', statuses: Array.from({ length: 8 }, () => 'cancelled') },
      { name: 'a simultaneous cancellation and refund', statuses: ['cancelled', 'refunded'] },
      {
        name: 'simultaneous cancellations, refunds and an unrelated edit',
        statuses: ['cancelled', 'refunded', undefined, 'cancelled', 'refunded', undefined],
      },
    ])('$name of one order restore its stock and coupon use exactly once', async ({ name, statuses }) => {
      const product = await createProduct(`Concurrent Release Product ${name}`, {
        ...tracked(10),
        variants: [{ name: 'Blue', inventory: 5 }],
      })
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: `RELEASE-${name.length}-${statuses.length}`, status: 'active', type: 'fixed', value: 1 },
      })
      // A second order keeps the coupon's usageCount at 1 after the first is released, so
      // a use given back twice would show as 0.
      allowLinesWithoutVariant(payload)
      await createOrder([{ product, quantity: 1 }], { coupon: coupon.id })
      const order = await createOrder(
        [
          { product, quantity: 4 },
          { product, quantity: 2, variant: 'Blue' },
        ],
        { coupon: coupon.id },
      )
      expect(await stockOf(product)).toBe(5)
      expect(await variantStockOf(product, 'Blue')).toBe(3)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(2)

      const results = await settleConcurrently(
        statuses.map((status, index) => () =>
          payload.update({
            id: order.id,
            collection: 'orders',
            // An update without a status stands for an edit that arrives during the cancellation.
            data: status ? { status } : { notes: `edit ${index}` },
          }),
        ),
      )
      // What Payload does with simultaneous updates of one document is not the plugin's
      // to decide: on SQLite without transactions it can reject all but one (they collide
      // while rewriting the item rows), and the unrelated edit can overwrite the status
      // with the one it read, leaving the order open and still holding its stock. So
      // neither a rejection nor an order that is still open is a failure here. A final
      // cancellation makes sure the order ends up released, and what must hold is that
      // across all of these updates the stock and coupon use came back exactly once.
      for (const result of results) {
        if (result.status === 'fulfilled' && ['cancelled', 'refunded'].includes(result.value.status)) {
          expect(result.value).toMatchObject({ couponUsageCounted: false, inventoryReduced: false })
        }
      }

      await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored).toMatchObject({ couponUsageCounted: false, inventoryReduced: false })
      expect(await stockOf(product)).toBe(9)
      expect(await variantStockOf(product, 'Blue')).toBe(5)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(1)
    })

    // The race itself, made deterministic: two updates that both read the order while it
    // still held its stock (previousDoc) and both saved it as cancelled reach the
    // afterChange hook together. Before the atomic claim both of them restored the stock.
    test('two cancellations that both read the order as holding stock restore it once', async () => {
      const product = await createProduct('Interleaved Release Product', {
        ...tracked(10),
        variants: [{ name: 'Blue', inventory: 5 }],
      })
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: 'INTERLEAVED', status: 'active', type: 'fixed', value: 1 },
      })
      allowLinesWithoutVariant(payload)
      await createOrder([{ product, quantity: 1 }], { coupon: coupon.id })
      const order = await createOrder(
        [
          { product, quantity: 4 },
          { product, quantity: 2, variant: 'Blue' },
        ],
        { coupon: coupon.id },
      )
      const held = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(held).toMatchObject({ couponUsageCounted: true, inventoryReduced: true })

      const afterChange = payload.collections.orders.config.hooks.afterChange[0]
      const runCancellation = async (status: string) =>
        await afterChange({
          collection: payload.collections.orders.config,
          context: {},
          data: { status },
          // What each update got back from its own write: the new status, flags still set.
          doc: { ...structuredClone(held), status },
          operation: 'update',
          previousDoc: structuredClone(held),
          req: { payload } as never,
        })

      const docs = await Promise.all([
        runCancellation('cancelled'),
        runCancellation('refunded'),
        runCancellation('cancelled'),
        runCancellation('refunded'),
      ])

      expect(await stockOf(product)).toBe(9)
      expect(await variantStockOf(product, 'Blue')).toBe(5)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(1)
      for (const doc of docs) {
        expect(doc).toMatchObject({ couponUsageCounted: false, inventoryReduced: false })
      }

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored).toMatchObject({ couponUsageCounted: false, inventoryReduced: false })
    })

    // An update must not write the flags it read: a cancellation that finishes between an
    // edit's read and its write has cleared them, and the edit would set them again.
    test('an update of an order does not write its hold flags', async () => {
      const product = await createProduct('Flag Write Product', tracked(5))
      const order = await createOrder([{ product, quantity: 1 }])
      const write = vi.spyOn(payload.db, 'updateOne')

      try {
        const updated = await payload.update({
          id: order.id,
          collection: 'orders',
          data: { couponUsageCounted: true, inventoryReduced: false, notes: 'edited' },
        })
        // The caller's values are ignored and the stored ones are returned.
        expect(updated).toMatchObject({ couponUsageCounted: false, inventoryReduced: true })

        const orderWrites = write.mock.calls
          .map(([args]) => args)
          .filter((args) => args.collection === 'orders')
        expect(orderWrites).toHaveLength(1)
        expect(orderWrites[0].data).toMatchObject({ notes: 'edited' })
        expect(orderWrites[0].data).not.toHaveProperty('inventoryReduced')
        expect(orderWrites[0].data).not.toHaveProperty('couponUsageCounted')
      } finally {
        write.mockRestore()
      }

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored).toMatchObject({ couponUsageCounted: false, inventoryReduced: true, notes: 'edited' })
    })

    test('an order whose stock was never reduced restores nothing when cancelled', async () => {
      const product = await createProduct('Never Reduced Product', tracked(5))

      // Created as cancelled: it never held stock, even with a caller claiming it did.
      const order = await createOrder([{ product, quantity: 2 }], {
        inventoryReduced: true,
        status: 'cancelled',
      })
      expect(order.inventoryReduced).toBe(false)
      expect(await stockOf(product)).toBe(5)

      await payload.update({ id: order.id, collection: 'orders', data: { status: 'refunded' } })
      expect(await stockOf(product)).toBe(5)
    })

    test('reduceInventory throws instead of clamping at zero, restoreInventory adds back', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Helper Stock Product', tracked(2))

      await expect(ecommerce.products.reduceInventory(product.id, 3)).rejects.toThrow(
        'Not enough stock for "Helper Stock Product": 3 requested, 2 available',
      )
      expect(await stockOf(product)).toBe(2)

      const reduced = await ecommerce.products.reduceInventory(product.id, 2)
      expect(reduced.inventory.quantity).toBe(0)
      expect(await ecommerce.products.checkInventory(product.id, 1)).toEqual({
        available: false,
        quantity: 0,
      })

      const restored = await ecommerce.products.restoreInventory(product.id, 4)
      expect(restored.inventory.quantity).toBe(4)
    })
  })

  describe('cart expiry', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }
    const dayInMs = 86_400_000
    const daysFromNow = (days: number) => new Date(Date.now() + days * dayInMs).toISOString()
    const daysUntil = (date: string) => (new Date(date).getTime() - Date.now()) / dayInMs

    const createProduct = async (title: string) =>
      await payload.create({ collection: 'products', data: { price: 10, status: 'active', title } })

    // Passing an expiresAt that differs from the stored one is how a caller sets it.
    const expire = async (cartId: number | string) =>
      await payload.update({ id: cartId, collection: 'carts', data: { expiresAt: daysFromNow(-1) } })

    test('a new cart expires 30 days from now', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry New Cart Product')

      const cart = await ecommerce.cart.addToCart(
        { productId: product.id, quantity: 1, sessionId: 'expiry-new-session' },
        { fullDocument: true },
      )

      expect(daysUntil(cart.expiresAt)).toBeGreaterThan(CART_LIFETIME_DAYS - 0.01)
      expect(daysUntil(cart.expiresAt)).toBeLessThanOrEqual(CART_LIFETIME_DAYS)
      expect(isCartExpired(cart)).toBe(false)
    })

    test('changing a cart moves its expiry to 30 days from now', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry Sliding Product')
      const sessionId = 'expiry-sliding-session'

      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
      // Two days left: still usable, but close to expiring.
      const closing = await payload.update({
        id: cart.id,
        collection: 'carts',
        data: { expiresAt: daysFromNow(2) },
      })
      expect(daysUntil(closing.expiresAt)).toBeLessThan(2.01)

      const updated = await ecommerce.cart.addToCart(
        { productId: product.id, quantity: 1, sessionId },
        { fullDocument: true },
      )
      expect(updated.id).toBe(cart.id)
      expect(updated.items[0].quantity).toBe(2)
      expect(daysUntil(updated.expiresAt)).toBeGreaterThan(CART_LIFETIME_DAYS - 0.01)
    })

    test('an expired cart is treated as absent and a new cart is created', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry Absent Product')
      const sessionId = 'expiry-absent-session'

      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 3, sessionId })
      const expired = await expire(cart.id)
      expect(isCartExpired(expired)).toBe(true)

      expect(await ecommerce.cart.getCart(undefined, sessionId)).toBeNull()
      await expect(
        ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 1 }),
      ).rejects.toThrow('Cart not found')
      await expect(
        ecommerce.cart.removeFromCart({ cartId: cart.id, productId: product.id }),
      ).rejects.toThrow('Cart not found')
      await expect(ecommerce.cart.clearCart(cart.id)).rejects.toThrow('Cart not found')

      const fresh = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(fresh.id).not.toBe(cart.id)
      expect(fresh.items).toHaveLength(1)
      expect(fresh.items[0].quantity).toBe(1)
      expect((await ecommerce.cart.getCart(undefined, sessionId))?.id).toBe(fresh.id)
    })

    test('an expired cart cannot be turned into an order', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry Order Product')

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'expiry-order-session',
      })
      await expire(cart.id)

      await expect(
        ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        }),
      ).rejects.toThrow('Cart has expired')
      expect(
        (
          await payload.count({
            collection: 'orders',
            where: { 'items.product': { equals: product.id } },
          })
        ).totalDocs,
      ).toBe(0)
    })

    test('deleteExpiredCarts deletes expired carts only', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry Cleanup Product')

      const expired = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'expiry-cleanup-expired',
      })
      const active = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'expiry-cleanup-active',
      })
      await expire(expired.id)

      const { deleted } = await deleteExpiredCarts(payload)
      // Earlier tests in this file left expired carts behind as well.
      expect(deleted).toBeGreaterThanOrEqual(1)

      const remaining = await payload.find({
        collection: 'carts',
        where: { id: { in: [expired.id, active.id] } },
      })
      expect(remaining.docs.map((cart) => cart.id)).toEqual([active.id])
      expect(await deleteExpiredCarts(payload)).toEqual({ deleted: 0 })
    })

    // The dev config sets cartCleanupTask, which registers the task without scheduling it.
    test('the opt-in jobs task deletes expired carts when the host queues and runs it', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct('Expiry Task Product')

      expect(
        payload.config.jobs.tasks?.filter((task) => task.slug === DELETE_EXPIRED_CARTS_TASK_SLUG),
      ).toHaveLength(1)

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'expiry-task-session',
      })
      await expire(cart.id)

      await payload.jobs.queue({ input: {}, task: DELETE_EXPIRED_CARTS_TASK_SLUG as never })
      await payload.jobs.run()

      const { totalDocs } = await payload.count({
        collection: 'carts',
        where: { id: { equals: cart.id } },
      })
      expect(totalDocs).toBe(0)
    })

    test('the jobs task is not registered unless the plugin option asks for it', () => {
      const withoutOption = payloadEcommerce()(partialConfig({ collections: [] }))
      expect(withoutOption.jobs).toBeUndefined()

      const existingTask = { slug: 'host-task', handler: () => ({ output: {} }) }
      const withOption = payloadEcommerce({ cartCleanupTask: true })(
        partialConfig({
          collections: [],
          jobs: { tasks: [existingTask] },
        }),
      )
      expect(withOption.jobs?.tasks?.map((task) => task.slug)).toEqual([
        'host-task',
        DELETE_EXPIRED_CARTS_TASK_SLUG,
      ])
    })
  })

  describe('slugs', () => {
    test('slugify lower-cases, strips accents and collapses other characters to dashes', () => {
      expect(slugify('Blue Shirt')).toBe('blue-shirt')
      expect(slugify('  Café Crème — 250g!  ')).toBe('cafe-creme-250g')
      expect(slugify('***')).toBe('')
    })

    test.each([
      { collection: 'products', field: 'title', extra: { price: 5 } },
      { collection: 'categories', field: 'name', extra: {} },
    ] as const)(
      '$collection: an empty slug is generated from the $field, with a suffix when taken',
      async ({ collection, extra, field }) => {
        const create = async (data: Record<string, unknown>) =>
          await payload.create({ collection, data: { ...extra, ...data } })

        const first = await create({ [field]: 'Slug Über Test' })
        expect(first.slug).toBe('slug-uber-test')

        const second = await create({ [field]: 'Slug Über Test' })
        expect(second.slug).toBe('slug-uber-test-2')

        const third = await create({ [field]: 'slug uber test' })
        expect(third.slug).toBe('slug-uber-test-3')

        // A slug entered by the user is kept as entered, and is not regenerated when the
        // title changes.
        const custom = await create({ [field]: 'Slug Custom', slug: 'My_Own-Slug' })
        expect(custom.slug).toBe('My_Own-Slug')
        const renamed = await payload.update({
          id: custom.id,
          collection,
          data: { [field]: 'Slug Custom Renamed' },
        })
        expect(renamed.slug).toBe('My_Own-Slug')

        // A user-entered slug that is taken is rejected with a validation error, not altered.
        await expect(create({ [field]: 'Slug Duplicate', slug: 'slug-uber-test' })).rejects.toMatchObject({
          data: { errors: [{ path: 'slug' }] },
          message: 'The slug "slug-uber-test" is already in use',
          name: 'ValidationError',
        })
        await expect(
          payload.update({ id: custom.id, collection, data: { slug: 'slug-uber-test-2' } }),
        ).rejects.toThrow('The slug "slug-uber-test-2" is already in use')

        // Clearing the slug generates it again; the document's own old slug is not "taken".
        const cleared = await payload.update({ id: first.id, collection, data: { slug: '' } })
        expect(cleared.slug).toBe('slug-uber-test')

        // A title without letters or digits gives no slug.
        const symbols = await create({ [field]: '***' })
        expect(symbols.slug ?? null).toBeNull()
      },
    )
  })

  describe('variant prices', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    // Base price 10; "Large" overrides it, "Small" leaves its price empty, "Sample" is free.
    const createProductWithVariants = async (title: string) =>
      await payload.create({
        collection: 'products',
        data: {
          price: 10,
          status: 'active',
          title,
          variants: [
            { name: 'Large', price: 15 },
            { name: 'Small' },
            { name: 'Sample', price: 0 },
          ],
        },
      })

    test('resolveUnitPrice uses the variant price when it is filled in and the product price otherwise', () => {
      const product = {
        price: 10,
        variants: [
          { name: 'Large', price: 15 },
          { name: 'Small', price: null },
          { name: 'Sample', price: 0 },
        ],
      }

      expect(resolveUnitPrice(product)).toBe(10)
      expect(resolveUnitPrice(product, 'Large')).toBe(15)
      expect(resolveUnitPrice(product, 'Small')).toBe(10)
      expect(resolveUnitPrice(product, 'Sample')).toBe(0)
      expect(resolveUnitPrice(product, 'Unknown')).toBe(10)
      expect(resolveUnitPrice({ price: null }, 'Large')).toBe(0)
      expect(resolveUnitPrice(undefined)).toBe(0)
    })

    test('the cart subtotal prices each line at its variant price', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProductWithVariants('Variant Price Cart Product')
      const sessionId = 'variant-price-cart-session'

      await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId, variant: 'Large' })
      await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
      await ecommerce.cart.addToCart({ productId: product.id, quantity: 3, sessionId, variant: 'Sample' })
      allowLinesWithoutVariant(payload)
      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })

      // 2 × 15 (Large) + 1 × 10 (Small, no own price) + 3 × 0 (Sample) + 1 × 10 (no variant)
      expect(cart.subtotal).toBe(50)
    })

    test('the cart subtotal uses the variant price when the saved items hold populated products', async () => {
      const product = await createProductWithVariants('Variant Price Populated Product')
      const cart = await payload.create({
        collection: 'carts',
        data: {
          items: [{ product: product.id, quantity: 1, variant: 'Large' }],
          sessionId: 'variant-price-populated-session',
        },
      })

      // Saving the items as they were read at depth 1 passes the populated product to the hook.
      const populated = await payload.findByID({ id: cart.id, collection: 'carts', depth: 1 })
      const updated = await payload.update({
        id: cart.id,
        collection: 'carts',
        data: {
          items: populated.items.map((item: { quantity: number }) => ({ ...item, quantity: 2 })),
        },
      })

      expect(updated.subtotal).toBe(30)
    })

    test('createOrderFromCart prices each line at its variant price, matching the cart subtotal', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProductWithVariants('Variant Price Order Product')
      const sessionId = 'variant-price-order-session'

      await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId, variant: 'Large' })
      allowLinesWithoutVariant(payload)
      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(cart.subtotal).toBe(40)

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { shippingAddress: address },
      })

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored.items).toHaveLength(2)
      expect(stored.items[0]).toMatchObject({ price: 15, quantity: 2, total: 30, variant: 'Large' })
      expect(stored.items[1]).toMatchObject({ price: 10, quantity: 1, total: 10 })
      expect(stored.subtotal).toBe(40)
    })
  })

  describe('cart lines are identified by product and variant', () => {
    const createCartWithThreeLines = async (name: string) => {
      const ecommerce = getEcommerce(payload)
      const product = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Cart Line Product ${name}`, variants: [{ name: 'Large' }, { name: 'Small' }] },
      })
      const sessionId = `cart-line-session-${name}`

      // Insertion order matters: the variant lines come before the line without a variant,
      // so matching on the product alone would pick the "Large" line.
      await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
      await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId, variant: 'Small' })
      allowLinesWithoutVariant(payload)
      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 3, sessionId })

      return { cart, ecommerce, product }
    }

    const quantities = (cart: { items: Array<{ quantity: number; variant?: { name: string } }> }) =>
      Object.fromEntries(cart.items.map((item) => [item.variant?.name || 'none', item.quantity]))

    test('isSameCartLine compares product and variant, treating an empty variant as none', () => {
      expect(isSameCartLine({ product: 1, variant: 'Large' }, '1', 'Large')).toBe(true)
      expect(isSameCartLine({ product: { id: 1 }, variant: 'Large' }, 1, 'Small')).toBe(false)
      expect(isSameCartLine({ product: 1, variant: 'Large' }, 1)).toBe(false)
      expect(isSameCartLine({ product: 1, variant: null }, 1, undefined)).toBe(true)
      expect(isSameCartLine({ product: 1, variant: '' }, 1, null)).toBe(true)
      expect(isSameCartLine({ product: 1 }, 1, 'Large')).toBe(false)
      expect(isSameCartLine({ product: 2 }, 1)).toBe(false)
    })

    test('addToCart keeps one line per product and variant', async () => {
      const { cart } = await createCartWithThreeLines('add')

      expect(cart.items).toHaveLength(3)
      expect(quantities(cart)).toEqual({ Large: 1, none: 3, Small: 2 })
    })

    test('updateCartItem changes only the line of the given variant', async () => {
      const { cart, ecommerce, product } = await createCartWithThreeLines('update')

      const updated = await ecommerce.cart.updateCartItem({
        cartId: cart.id,
        productId: product.id,
        quantity: 7,
        variant: 'Small',
      })
      expect(quantities(updated)).toEqual({ Large: 1, none: 3, Small: 7 })
    })

    test('updateCartItem without a variant changes the line that has no variant', async () => {
      const { cart, ecommerce, product } = await createCartWithThreeLines('update-none')

      const updated = await ecommerce.cart.updateCartItem({
        cartId: cart.id,
        productId: product.id,
        quantity: 9,
      })
      expect(quantities(updated)).toEqual({ Large: 1, none: 9, Small: 2 })
    })

    test('updateCartItem with quantity 0 removes only the line of the given variant', async () => {
      const { cart, ecommerce, product } = await createCartWithThreeLines('update-zero')

      const updated = await ecommerce.cart.updateCartItem({
        cartId: cart.id,
        productId: product.id,
        quantity: 0,
        variant: 'Large',
      })
      expect(quantities(updated)).toEqual({ none: 3, Small: 2 })
    })

    test('updateCartItem throws when the cart has no line for that product and variant', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: 'Cart Line Product missing', variants: [{ name: 'Large' }] },
      })
      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: 'cart-line-session-missing',
        variant: 'Large',
      })

      // The cart only holds the "Large" line, so neither "no variant" nor "Small" matches.
      await expect(
        ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 2 }),
      ).rejects.toThrow('Item not found in cart')
      await expect(
        ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 2, variant: 'Small' }),
      ).rejects.toThrow('Item not found in cart')

      const unchanged = await payload.findByID({ id: cart.id, collection: 'carts' })
      expect(unchanged.items[0].quantity).toBe(1)
    })

    test('removeFromCart removes only the line of the given variant', async () => {
      const { cart, ecommerce, product } = await createCartWithThreeLines('remove')

      const withoutSmall = await ecommerce.cart.removeFromCart({
        cartId: cart.id,
        productId: product.id,
        variant: 'Small',
      })
      expect(quantities(withoutSmall)).toEqual({ Large: 1, none: 3 })

      const withoutPlain = await ecommerce.cart.removeFromCart({ cartId: cart.id, productId: product.id })
      expect(quantities(withoutPlain)).toEqual({ Large: 1 })
    })
  })

  // By default these run on SQLite, where document ids are numbers, as they are on Postgres.
  // The plugin used to recognise only string ids (MongoDB) as "not populated", so numeric
  // ids were read as populated documents without an `id` and the related product or coupon
  // was lost. `pnpm test:mongo` runs the same flow with string ids.
  describe('order flow with the id type of the database', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    const createTrackedProduct = async (title: string, quantity: number, price = 10) =>
      await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity, trackQuantity: true },
          price,
          status: 'active',
          title,
        },
      })

    const createCouponWithCode = async (code: string, extra: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'coupons',
        data: { code, type: 'percentage', status: 'active', value: 10, ...extra },
      })

    // Guards the assumption the rest of this block rests on: if a run used another id
    // type than expected, the tests below would pass without covering it.
    test(`document ids are ${usesMongoDB ? 'strings' : 'numbers'} in this test database`, async () => {
      const product = await createTrackedProduct('Id Type Product', 1)
      expect(typeof product.id).toBe(usesMongoDB ? 'string' : 'number')
    })

    // depth 0 keeps relationships as bare ids in the document the afterChange hook sees;
    // the default depth populates them. Both have to reduce stock and count the coupon.
    test.each([
      { name: 'bare ids (depth 0)', depth: 0 },
      { name: 'populated relationships (default depth)', depth: undefined },
    ])(
      'creating an order with $name keeps products, reduces inventory and counts the coupon',
      async ({ depth }) => {
        const first = await createTrackedProduct(`Order Product A ${depth}`, 10)
        const second = await createTrackedProduct(`Order Product B ${depth}`, 5)
        const coupon = await createCouponWithCode(`ORDER${depth ?? 'DEFAULT'}`)

        const order = await payload.create({
          collection: 'orders',
          data: {
            coupon: coupon.id,
            items: [
              { price: 10, product: first.id, quantity: 3, total: 30 },
              { price: 10, product: second.id, quantity: 2, total: 20 },
            ],
            billingAddress: address,
            shippingAddress: address,
            subtotal: 50,
            total: 50,
          },
          depth,
        })

        const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
        expect(stored.items.map((item: { product: unknown }) => item.product)).toEqual([
          first.id,
          second.id,
        ])
        expect(stored.coupon).toBe(coupon.id)

        const firstAfter = await payload.findByID({ id: first.id, collection: 'products' })
        const secondAfter = await payload.findByID({ id: second.id, collection: 'products' })
        expect(firstAfter.inventory.quantity).toBe(7)
        expect(secondAfter.inventory.quantity).toBe(3)

        const couponAfter = await payload.findByID({ id: coupon.id, collection: 'coupons' })
        expect(couponAfter.usageCount).toBe(1)
      },
    )

    test('createOrderFromCart copies cart items with their product, price and stock change', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createTrackedProduct('Cart Order Product', 8, 1250)
      const coupon = await createCouponWithCode('CARTORDER')

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 2,
        sessionId: 'order-from-cart-session',
      })

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { coupon: coupon.id, shippingAddress: address },
      })

      const stored = await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })
      expect(stored.items).toHaveLength(1)
      expect(stored.items[0]).toMatchObject({
        price: 1250,
        product: product.id,
        quantity: 2,
        total: 2500,
      })
      expect(stored.subtotal).toBe(2500)

      const productAfter = await payload.findByID({ id: product.id, collection: 'products' })
      expect(productAfter.inventory.quantity).toBe(6)

      const couponAfter = await payload.findByID({ id: coupon.id, collection: 'coupons' })
      expect(couponAfter.usageCount).toBe(1)

      const cartAfter = await payload.findByID({ id: cart.id, collection: 'carts' })
      expect(cartAfter.items).toHaveLength(0)
    })

    test('cart helpers find an existing item by product id', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createTrackedProduct('Cart Helper Product', 20, 5)
      const sessionId = 'cart-helper-session'

      await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
      // The id is passed as a string here, as it arrives from a URL or form field.
      const cart = await ecommerce.cart.addToCart({
        productId: String(product.id),
        quantity: 2,
        sessionId,
      })

      expect(cart.items).toHaveLength(1)
      expect(cart.items[0].quantity).toBe(3)
      expect(cart.subtotal).toBe(15)

      const updated = await ecommerce.cart.updateCartItem({
        cartId: cart.id,
        productId: product.id,
        quantity: 5,
      })
      expect(updated.items[0].quantity).toBe(5)
      expect(updated.subtotal).toBe(25)

      const emptied = await ecommerce.cart.removeFromCart({
        cartId: cart.id,
        productId: product.id,
      })
      expect(emptied.items).toHaveLength(0)
    })

    test('a coupon limited to products applies only to carts containing one of them', async () => {
      const ecommerce = getEcommerce(payload)
      const included = await createTrackedProduct('Coupon Included Product', 1)
      const excluded = await createTrackedProduct('Coupon Excluded Product', 1)
      await createCouponWithCode('PRODUCTONLY', { appliesToProducts: [included.id] })

      const applies = await ecommerce.coupons.validateCoupon({
        cartTotal: 100,
        code: 'PRODUCTONLY',
        productIds: [included.id],
      })
      expect(applies).toMatchObject({ discount: 10, valid: true })

      const appliesToStringId = await ecommerce.coupons.validateCoupon({
        cartTotal: 100,
        code: 'PRODUCTONLY',
        productIds: [String(included.id)],
      })
      expect(appliesToStringId.valid).toBe(true)

      const doesNotApply = await ecommerce.coupons.validateCoupon({
        cartTotal: 100,
        code: 'PRODUCTONLY',
        productIds: [excluded.id],
      })
      expect(doesNotApply.valid).toBe(false)
    })

    test('a coupon limited to categories applies only to carts containing one of them', async () => {
      const ecommerce = getEcommerce(payload)
      const included = await payload.create({
        collection: 'categories',
        data: { name: 'Coupon Included Category' },
      })
      const excluded = await payload.create({
        collection: 'categories',
        data: { name: 'Coupon Excluded Category' },
      })
      await createCouponWithCode('CATEGORYONLY', { appliesToCategories: [included.id] })

      const applies = await ecommerce.coupons.validateCoupon({
        cartTotal: 100,
        categoryIds: [included.id],
        code: 'CATEGORYONLY',
      })
      expect(applies.valid).toBe(true)

      const doesNotApply = await ecommerce.coupons.validateCoupon({
        cartTotal: 100,
        categoryIds: [excluded.id],
        code: 'CATEGORYONLY',
      })
      expect(doesNotApply.valid).toBe(false)
    })
  })

  describe('default access control', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    // Unique per run so the block can be repeated against a database that is kept.
    const run = `${Date.now()}-${randomInt(1e6)}`
    const password = 'access-test-password'

    let admin: any
    let alice: any
    let bob: any
    let activeProduct: any
    let draftProduct: any
    let coupon: any
    let aliceCart: any
    let bobCart: any
    let guestCart: any
    let aliceOrder: any
    let bobOrder: any
    let guestOrder: any

    /** Calls the REST API the way the Next.js route handler does, optionally signed in. */
    const rest = async (
      method: 'GET' | 'PATCH' | 'POST',
      path: string,
      { body, user }: { body?: unknown; user?: { email: string } } = {},
    ): Promise<{ json: any; status: number }> => {
      const headers = new Headers({ 'Content-Type': 'application/json' })
      if (user) {
        const { token } = await payload.login({
          collection: 'users',
          data: { email: user.email, password },
        })
        headers.set('Authorization', `JWT ${token}`)
      }

      const handler = { GET: REST_GET, PATCH: REST_PATCH, POST: REST_POST }[method](config)
      const [pathname] = path.split('?')
      const response = await handler(
        new Request(`http://localhost:3000/api/${path}`, {
          body: body === undefined ? undefined : JSON.stringify(body),
          headers,
          method,
        }),
        { params: Promise.resolve({ slug: pathname.split('/') }) },
      )

      return { json: await response.json().catch(() => null), status: response.status }
    }

    const ids = (docs: Array<{ id: unknown }>) => docs.map((doc) => String(doc.id))

    beforeAll(async () => {
      const createUser = async (name: string, role: 'admin' | 'customer') =>
        await payload.create({
          collection: 'users',
          data: { email: `${name}-${run}@example.com`, password, role },
        })
      admin = await createUser('admin', 'admin')
      alice = await createUser('alice', 'customer')
      bob = await createUser('bob', 'customer')

      activeProduct = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Access Active ${run}` },
      })
      draftProduct = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'draft', title: `Access Draft ${run}` },
      })
      coupon = await payload.create({
        collection: 'coupons',
        data: { code: `ACCESS${run.replace(/\D/g, '')}`, status: 'active', type: 'percentage', value: 10 },
      })

      const items = [{ product: activeProduct.id, quantity: 1 }]
      aliceCart = await payload.create({ collection: 'carts', data: { items, user: alice.id } })
      bobCart = await payload.create({ collection: 'carts', data: { items, user: bob.id } })
      guestCart = await payload.create({
        collection: 'carts',
        data: { items, sessionId: `access-guest-${run}` },
      })

      const createOrder = async (user?: unknown) =>
        await payload.create({
          collection: 'orders',
          data: {
            items: [{ price: 10, product: activeProduct.id, quantity: 1, total: 10 }],
            billingAddress: address,
            shippingAddress: address,
            subtotal: 10,
            user,
          },
        })
      aliceOrder = await createOrder(alice.id)
      bobOrder = await createOrder(bob.id)
      guestOrder = await createOrder()
    })

    test('the default admin check accepts role or roles "admin" and denies everyone else', () => {
      const check = (user: unknown) => defaultIsAdmin({ req: { user } as any })

      expect(check({ id: 1, role: 'admin' })).toBe(true)
      expect(check({ id: 1, roles: ['editor', 'admin'] })).toBe(true)
      expect(check({ id: 1, role: 'customer' })).toBe(false)
      expect(check({ id: 1, roles: ['editor'] })).toBe(false)
      // A users collection without a role field: nobody is an admin.
      expect(check({ id: 1 })).toBe(false)
      expect(check(null)).toBe(false)
    })

    test('every plugin collection defines access for create, read, update and delete', () => {
      for (const slug of ['products', 'categories', 'coupons', 'orders', 'carts']) {
        const { access } = payload.collections[slug].config
        // Payload's own default (any signed-in user) is a function named defaultAccess.
        for (const operation of ['create', 'read', 'update', 'delete'] as const) {
          expect(access[operation].name, `${slug}.${operation}`).not.toBe('defaultAccess')
        }
      }
    })

    describe('Local API with overrideAccess: false', () => {
      const as = (user: any) => ({ overrideAccess: false, user: { ...user, collection: 'users' } })

      test('anonymous visitors read active products and categories only', async () => {
        const products = await payload.find({
          collection: 'products',
          overrideAccess: false,
          where: { id: { in: [activeProduct.id, draftProduct.id] } },
        })
        expect(ids(products.docs)).toEqual([String(activeProduct.id)])

        await expect(
          payload.find({ collection: 'categories', overrideAccess: false }),
        ).resolves.toBeDefined()

        for (const collection of ['coupons', 'orders', 'carts']) {
          await expect(payload.find({ collection, overrideAccess: false }), collection).rejects.toThrow(
            /not allowed/i,
          )
        }
      })

      test('a customer cannot write products, categories or coupons, an admin can', async () => {
        const productData = { price: 1, status: 'active', title: `Access Write ${run}` }

        await expect(
          payload.create({ collection: 'products', data: productData, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.update({ id: activeProduct.id, collection: 'products', data: { price: 0 }, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.delete({ id: activeProduct.id, collection: 'products', ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.create({ collection: 'categories', data: { name: `Access ${run}` }, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.create({
            collection: 'coupons',
            data: { code: `FREE${run}`, type: 'percentage', value: 100 },
            ...as(alice),
          }),
        ).rejects.toThrow(/not allowed/i)
        await expect(payload.find({ collection: 'coupons', ...as(alice) })).rejects.toThrow(/not allowed/i)

        const created = await payload.create({ collection: 'products', data: productData, ...as(admin) })
        expect(created.title).toBe(productData.title)
        const drafts = await payload.find({
          collection: 'products',
          where: { id: { equals: draftProduct.id } },
          ...as(admin),
        })
        expect(drafts.docs).toHaveLength(1)
        const coupons = await payload.find({ collection: 'coupons', ...as(admin) })
        expect(ids(coupons.docs)).toContain(String(coupon.id))
      })

      test('a customer reads only their own orders and cannot write orders', async () => {
        const orders = await payload.find({ collection: 'orders', limit: 1000, ...as(alice) })
        expect(ids(orders.docs)).toEqual([String(aliceOrder.id)])

        await expect(
          payload.findByID({ id: bobOrder.id, collection: 'orders', ...as(alice) }),
        ).rejects.toThrow()
        await expect(
          payload.findByID({ id: guestOrder.id, collection: 'orders', ...as(alice) }),
        ).rejects.toThrow()
        await expect(
          payload.update({ id: aliceOrder.id, collection: 'orders', data: { paymentStatus: 'paid' }, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.create({
            collection: 'orders',
            data: {
              items: [{ price: 0, product: activeProduct.id, quantity: 1, total: 0 }],
              billingAddress: address,
              shippingAddress: address,
              subtotal: 0,
              user: alice.id,
            },
            ...as(alice),
          }),
        ).rejects.toThrow(/not allowed/i)

        const all = await payload.find({ collection: 'orders', limit: 1000, ...as(admin) })
        expect(ids(all.docs)).toEqual(
          expect.arrayContaining([String(aliceOrder.id), String(bobOrder.id), String(guestOrder.id)]),
        )
      })

      test('a customer reads and updates only their own cart; guest carts need an admin', async () => {
        const carts = await payload.find({ collection: 'carts', limit: 1000, ...as(alice) })
        expect(ids(carts.docs)).toEqual([String(aliceCart.id)])

        const updated = await payload.update({
          id: aliceCart.id,
          collection: 'carts',
          data: { items: [{ product: activeProduct.id, quantity: 3 }] },
          ...as(alice),
        })
        expect(updated.items[0].quantity).toBe(3)

        for (const cart of [bobCart, guestCart]) {
          await expect(
            payload.findByID({ id: cart.id, collection: 'carts', ...as(alice) }),
          ).rejects.toThrow()
          await expect(
            payload.update({ id: cart.id, collection: 'carts', data: { items: [] }, ...as(alice) }),
          ).rejects.toThrow()
        }

        const all = await payload.find({ collection: 'carts', limit: 1000, ...as(admin) })
        expect(ids(all.docs)).toEqual(
          expect.arrayContaining([String(aliceCart.id), String(bobCart.id), String(guestCart.id)]),
        )
      })

      test('a customer can create a cart for themselves only, and cannot give a cart away', async () => {
        const items = [{ product: activeProduct.id, quantity: 1 }]

        await expect(
          payload.create({ collection: 'carts', data: { items, user: bob.id }, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.create({ collection: 'carts', data: { items, sessionId: 'someone-elses-session' }, ...as(alice) }),
        ).rejects.toThrow(/not allowed/i)
        await expect(
          payload.create({ collection: 'carts', data: { items, sessionId: 'anonymous' }, overrideAccess: false }),
        ).rejects.toThrow(/not allowed/i)

        const own = await payload.create({ collection: 'carts', data: { items, user: alice.id }, ...as(alice) })
        expect(getRelationshipId(own.user)).toBe(alice.id)

        // The owner fields are ignored on a customer's update, so the cart stays theirs.
        await payload.update({
          id: own.id,
          collection: 'carts',
          data: { sessionId: 'planted', user: bob.id },
          ...as(alice),
        })
        const stored = await payload.findByID({ id: own.id, collection: 'carts', depth: 0 })
        expect(stored.user).toBe(alice.id)
        expect(stored.sessionId ?? null).toBeNull()

        await payload.delete({ id: own.id, collection: 'carts' })
      })
    })

    describe('REST API', () => {
      test('a rejected order answers 400 with the rejection in the error data', async () => {
        const soldOut = await payload.create({
          collection: 'products',
          data: {
            inventory: { quantity: 0, trackQuantity: true },
            price: 10,
            status: 'active',
            title: `Access Sold Out ${run}`,
          },
        })

        const response = await rest('POST', 'orders', {
          body: {
            items: [{ price: 10, product: soldOut.id, quantity: 1, total: 10 }],
            shippingAddress: address,
            subtotal: 10,
          },
          user: admin,
        })

        expect(response.status).toBe(400)
        expect(response.json.errors[0].name).toBe('ValidationError')
        expect(getOrderRejection(response.json.errors[0])).toEqual({
          type: 'stock',
          reason: 'out_of_stock',
          product: soldOut.id,
          requested: 1,
          available: 0,
        })
      })

      test('anonymous visitors get active products, and nothing from coupons, orders and carts', async () => {
        const products = await rest('GET', 'products?limit=1000')
        expect(products.status).toBe(200)
        expect(ids(products.json.docs)).toContain(String(activeProduct.id))
        expect(ids(products.json.docs)).not.toContain(String(draftProduct.id))
        expect((await rest('GET', `products/${draftProduct.id}`)).status).toBe(404)

        for (const collection of ['coupons', 'orders', 'carts']) {
          expect((await rest('GET', collection)).status, collection).toBe(403)
        }
        expect((await rest('GET', `carts/${guestCart.id}`)).status).toBe(403)
        expect((await rest('GET', `orders/${guestOrder.id}`)).status).toBe(403)
        expect(
          (await rest('POST', 'products', { body: { price: 1, title: `Anonymous ${run}` } })).status,
        ).toBe(403)
      })

      test('a signed-in customer cannot write products or coupons or read coupons', async () => {
        expect(
          (await rest('POST', 'products', { body: { price: 1, title: `Customer ${run}` }, user: alice })).status,
        ).toBe(403)
        expect(
          (await rest('PATCH', `products/${activeProduct.id}`, { body: { price: 0 }, user: alice })).status,
        ).toBe(403)
        expect(
          (
            await rest('POST', 'coupons', {
              body: { code: `REST${run}`, type: 'percentage', value: 100 },
              user: alice,
            })
          ).status,
        ).toBe(403)
        expect((await rest('GET', 'coupons', { user: alice })).status).toBe(403)

        const stored = await payload.findByID({ id: activeProduct.id, collection: 'products' })
        expect(stored.price).toBe(10)
      })

      test('a signed-in customer sees their own orders and carts, not those of others or guests', async () => {
        const orders = await rest('GET', 'orders?limit=1000', { user: alice })
        expect(orders.status).toBe(200)
        expect(ids(orders.json.docs)).toEqual([String(aliceOrder.id)])

        const carts = await rest('GET', 'carts?limit=1000', { user: alice })
        expect(carts.status).toBe(200)
        expect(ids(carts.json.docs)).toEqual([String(aliceCart.id)])

        for (const path of [
          `orders/${bobOrder.id}`,
          `orders/${guestOrder.id}`,
          `carts/${bobCart.id}`,
          `carts/${guestCart.id}`,
        ]) {
          expect([403, 404], path).toContain((await rest('GET', path, { user: alice })).status)
        }

        expect(
          (await rest('PATCH', `orders/${aliceOrder.id}`, { body: { paymentStatus: 'paid' }, user: alice })).status,
        ).toBe(403)
        expect(
          [403, 404],
        ).toContain((await rest('PATCH', `carts/${bobCart.id}`, { body: { items: [] }, user: alice })).status)

        const order = await payload.findByID({ id: aliceOrder.id, collection: 'orders' })
        expect(order.paymentStatus).toBe('pending')
        const cart = await payload.findByID({ id: bobCart.id, collection: 'carts' })
        expect(cart.items).toHaveLength(1)
      })

      test('an admin reads and writes everything', async () => {
        const orders = await rest('GET', 'orders?limit=1000', { user: admin })
        expect(ids(orders.json.docs)).toEqual(
          expect.arrayContaining([String(aliceOrder.id), String(bobOrder.id), String(guestOrder.id)]),
        )
        expect((await rest('GET', `carts/${guestCart.id}`, { user: admin })).status).toBe(200)
        expect((await rest('GET', `products/${draftProduct.id}`, { user: admin })).status).toBe(200)
        expect((await rest('GET', 'coupons', { user: admin })).status).toBe(200)

        const patched = await rest('PATCH', `orders/${bobOrder.id}`, {
          body: { trackingNumber: 'TRACK-1' },
          user: admin,
        })
        expect(patched.status).toBe(200)
        expect(patched.json.doc.trackingNumber).toBe('TRACK-1')
      })
    })

    describe('coupon usage count', () => {
      const createCountedCoupon = async (name: string) =>
        await payload.create({
          collection: 'coupons',
          data: {
            code: `COUNT${name}${run.replace(/\D/g, '')}`,
            status: 'active',
            type: 'fixed',
            usageCount: 4,
            value: 1,
          },
        })
      const usageCountOf = async (coupon: { id: number | string }) =>
        (await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount

      test('saving a coupon through REST, as the admin form does, does not overwrite the count', async () => {
        const counted = await createCountedCoupon('REST')

        // The admin form sends every field, with the count it had when the form was opened.
        const response = await rest('PATCH', `coupons/${counted.id}`, {
          body: { description: 'Edited in the admin panel', usageCount: 0 },
          user: admin,
        })

        expect(response.status).toBe(200)
        expect(response.json.doc.description).toBe('Edited in the admin panel')
        expect(await usageCountOf(counted)).toBe(4)
      })

      test('an update that leaves the count alone does not write it, a deliberate one does', async () => {
        const counted = await createCountedCoupon('LOCAL')
        const writes: unknown[] = []
        const updateOne = payload.db.updateOne
        const spy = vi.spyOn(payload.db, 'updateOne').mockImplementation(async (args) => {
          writes.push(args.data)
          return await updateOne.call(payload.db, args)
        })

        try {
          await payload.update({ id: counted.id, collection: 'coupons', data: { description: 'Unrelated' } })
          expect(writes[0]).not.toHaveProperty('usageCount')

          await payload.update({ id: counted.id, collection: 'coupons', data: { usageCount: 1 } })
          expect(writes[1]).toMatchObject({ usageCount: 1 })
        } finally {
          spy.mockRestore()
        }

        expect(await usageCountOf(counted)).toBe(1)
      })

      test('a coupon created through REST starts at 0 uses, whatever count the request sends', async () => {
        // A count of 5 with a limit of 5 would make a coupon that is used up before any
        // order has used it, and one that no order accounts for.
        const response = await rest('POST', 'coupons', {
          body: {
            code: `COUNTCREATE${run.replace(/\D/g, '')}`,
            status: 'inactive',
            type: 'fixed',
            usageCount: 5,
            usageLimit: 5,
            value: 1,
          },
          user: admin,
        })

        expect(response.status).toBe(201)
        expect(response.json.doc.usageCount).toBe(0)
        expect(await usageCountOf(response.json.doc)).toBe(0)
      })

      test('server code still sets the count on create through the Local API', async () => {
        // An import of coupons from another shop brings their counts along.
        expect(await usageCountOf(await createCountedCoupon('IMPORT'))).toBe(4)
      })
    })

    describe('coupon dates', () => {
      const dateFields = { validFrom: '2027-02-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z' }
      const couponCode = (name: string) => `DATES${name}${run.replace(/\D/g, '')}`

      /** The entry of a REST validation error that names the field the error is about. */
      const fieldErrorsOf = (json: any): Array<{ message: string; path: string }> => json.errors[0].data.errors

      test('a coupon that would end before it starts is refused with a validation error on validUntil', async () => {
        const created = await rest('POST', 'coupons', {
          body: { code: couponCode('CREATE'), type: 'fixed', value: 1, ...dateFields },
          user: admin,
        })

        expect(created.status).toBe(400)
        expect(created.json.errors[0].name).toBe('ValidationError')
        expect(fieldErrorsOf(created.json)).toEqual([
          { message: expect.stringMatching(/valid until.*before.*valid from/i), path: 'validUntil' },
        ])
        expect(
          (await payload.find({ collection: 'coupons', where: { code: { equals: couponCode('CREATE') } } })).totalDocs,
        ).toBe(0)
      })

      test('an update that moves one date past the stored other one is refused the same way', async () => {
        const coupon = await payload.create({
          collection: 'coupons',
          data: { code: couponCode('UPDATE'), type: 'fixed', validFrom: '2027-06-01T00:00:00.000Z', value: 1 },
        })

        const patched = await rest('PATCH', `coupons/${coupon.id}`, {
          body: { validUntil: dateFields.validUntil },
          user: admin,
        })

        expect(patched.status).toBe(400)
        expect(fieldErrorsOf(patched.json)).toEqual([expect.objectContaining({ path: 'validUntil' })])
        expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).validUntil ?? null).toBeNull()

        // The Local API gets the reason as the error's message.
        await expect(
          payload.update({ id: coupon.id, collection: 'coupons', data: { validUntil: dateFields.validUntil } }),
        ).rejects.toMatchObject({
          name: 'ValidationError',
          message: expect.stringMatching(/valid until.*before.*valid from/i),
          status: 400,
        })
      })

      test('equal dates and dates in order are accepted', async () => {
        const same = await rest('POST', 'coupons', {
          body: {
            code: couponCode('SAME'),
            type: 'fixed',
            validFrom: dateFields.validFrom,
            validUntil: dateFields.validFrom,
            value: 1,
          },
          user: admin,
        })
        expect(same.status).toBe(201)

        const ordered = await rest('POST', 'coupons', {
          body: {
            code: couponCode('ORDERED'),
            type: 'fixed',
            validFrom: dateFields.validUntil,
            validUntil: dateFields.validFrom,
            value: 1,
          },
          user: admin,
        })
        expect(ordered.status).toBe(201)
      })
    })

    describe('percentage coupon values', () => {
      const couponCode = (name: string) => `PERCENT${name}${run.replace(/\D/g, '')}`
      const fieldErrorsOf = (json: any): Array<{ message: string; path: string }> => json.errors[0].data.errors

      test('a percentage above 100 is refused with a validation error on value', async () => {
        const created = await rest('POST', 'coupons', {
          body: { code: couponCode('CREATE'), type: 'percentage', value: 150 },
          user: admin,
        })

        expect(created.status).toBe(400)
        expect(fieldErrorsOf(created.json)).toEqual([
          { message: expect.stringMatching(/percentage.*at most 100/i), path: 'value' },
        ])
        expect(
          (await payload.find({ collection: 'coupons', where: { code: { equals: couponCode('CREATE') } } })).totalDocs,
        ).toBe(0)
      })

      test('switching a fixed coupon above 100 to percentage is refused, and 100 is accepted', async () => {
        const coupon = await payload.create({
          collection: 'coupons',
          data: { code: couponCode('SWITCH'), type: 'fixed', value: 150 },
        })

        await expect(
          payload.update({ id: coupon.id, collection: 'coupons', data: { type: 'percentage' } }),
        ).rejects.toMatchObject({
          name: 'ValidationError',
          message: expect.stringMatching(/percentage.*at most 100/i),
          status: 400,
        })

        const full = await rest('POST', 'coupons', {
          body: { code: couponCode('FULL'), type: 'percentage', value: 100 },
          user: admin,
        })
        expect(full.status).toBe(201)
      })
    })

    // The fields below are kept by the plugin. An admin, who may write every other field of
    // these collections, must not be able to set them through the API either: the values
    // decide whether stock and coupon uses are given back and what a customer is charged.
    describe('fields the plugin maintains cannot be set through REST', () => {
      test('orders: the flags, the total and the access token', async () => {
        const body = {
          items: [{ price: 10, product: activeProduct.id, quantity: 1, total: 10 }],
          shippingAddress: address,
          subtotal: 10,
        }

        // activeProduct does not track stock and the order has no coupon, so both flags
        // are false for this order, and the dev config's tax hook makes the total 11.
        const created = await rest('POST', 'orders', {
          body: { ...body, accessToken: 'chosen-by-the-caller', couponUsageCounted: true, inventoryReduced: true, total: 1 },
          user: admin,
        })
        expect(created.status).toBe(201)

        const stored = async () => await payload.findByID({ id: created.json.doc.id, collection: 'orders' })
        expect(await stored()).toMatchObject({ couponUsageCounted: false, inventoryReduced: false, total: 11 })
        expect((await stored()).accessToken).not.toBe('chosen-by-the-caller')
        const { accessToken } = await stored()

        const patched = await rest('PATCH', `orders/${created.json.doc.id}`, {
          body: { accessToken: 'chosen-by-the-caller', couponUsageCounted: true, inventoryReduced: true, total: 1 },
          user: admin,
        })
        expect(patched.status).toBe(200)
        expect(await stored()).toMatchObject({
          accessToken,
          couponUsageCounted: false,
          inventoryReduced: false,
          total: 11,
        })
      })

      test('carts: the subtotal, the stored title of a line and the checkout claim', async () => {
        const forged = {
          checkoutClaimedAt: new Date().toISOString(),
          items: [{ product: activeProduct.id, quantity: 2, title: 'Chosen by the caller' }],
          subtotal: 1,
        }
        const expected = {
          items: [expect.objectContaining({ title: activeProduct.title })],
          subtotal: 20,
        }

        const created = await rest('POST', 'carts', { body: { ...forged, user: admin.id }, user: admin })
        expect(created.status).toBe(201)

        const stored = async () => await payload.findByID({ id: created.json.doc.id, collection: 'carts' })
        expect(await stored()).toMatchObject(expected)
        expect((await stored()).checkoutClaimedAt ?? null).toBeNull()

        const patched = await rest('PATCH', `carts/${created.json.doc.id}`, { body: forged, user: admin })
        expect(patched.status).toBe(200)
        expect(await stored()).toMatchObject(expected)
        expect((await stored()).checkoutClaimedAt ?? null).toBeNull()
      })

      test('products: the plain-text copy of the description', async () => {
        const created = await rest('POST', 'products', {
          body: { descriptionText: 'chosen by the caller', price: 1, title: `Maintained ${run}` },
          user: admin,
        })
        expect(created.status).toBe(201)

        const stored = async () =>
          (await payload.findByID({ id: created.json.doc.id, collection: 'products' })).descriptionText
        expect(await stored()).toBe('')

        const patched = await rest('PATCH', `products/${created.json.doc.id}`, {
          body: { descriptionText: 'chosen by the caller' },
          user: admin,
        })
        expect(patched.status).toBe(200)
        expect(await stored()).toBe('')
      })
    })

    describe('order ledger without the ./billing entry', () => {
      const createOrder = async (extra: Record<string, unknown> = {}) =>
        await payload.create({
          collection: 'orders',
          data: { items: [{ price: 1000, product: activeProduct.id, quantity: 1, total: 1000 }], shippingAddress: address, subtotal: 1000, ...extra },
        })

      test('the amounts follow paymentStatus, and amountDue follows the total', async () => {
        const order = await createOrder()
        // The dev config adds tax, so the total is read from the order.
        const { total } = order
        expect(order).toMatchObject({ amountDue: total, amountPaid: 0, amountRefunded: 0 })
        const paid = await payload.update({ id: order.id, collection: 'orders', data: { paymentStatus: 'paid', status: 'processing' } })
        expect(paid).toMatchObject({ amountDue: 0, amountPaid: total, amountRefunded: 0 })
        const refunded = await payload.update({ id: order.id, collection: 'orders', data: { paymentStatus: 'refunded', status: 'refunded' } })
        expect(refunded).toMatchObject({ amountDue: total, amountPaid: total, amountRefunded: total })
      })

      test('an empty update fills the ledger after a claimUpdate that ran no hooks', async () => {
        const order = await createOrder()
        await claimUpdate(payload, { collection: 'orders', id: order.id, onlyIf: { status: 'pending' }, set: { paymentStatus: 'paid', status: 'processing' } })
        expect(await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })).toMatchObject({ amountPaid: 0, paymentStatus: 'paid' })
        const updated = await payload.update({ id: order.id, collection: 'orders', data: {} })
        expect(updated).toMatchObject({ amountDue: 0, amountPaid: order.total, amountRefunded: 0 })
      })

      test('an order created paid has paid its total', async () => {
        const order = await createOrder({ paymentStatus: 'paid' })
        expect(order).toMatchObject({ amountDue: 0, amountPaid: order.total, amountRefunded: 0 })
      })

      test('host code sets the amounts of a partly paid order; the API cannot', async () => {
        const order = await createOrder({ shipping: 500 })
        const partly = await payload.update({ id: order.id, collection: 'orders', data: { amountPaid: 600, paymentStatus: 'partially_paid' } })
        expect(partly).toMatchObject({ amountDue: order.total - 600, amountPaid: 600, paymentStatus: 'partially_paid' })
        // amountDue is always computed, also when the write gives one.
        const byHost = await payload.update({ id: order.id, collection: 'orders', data: { amountDue: 0, amountPaid: 1500 } })
        expect(byHost).toMatchObject({ amountDue: order.total - 1500, amountPaid: 1500 })
        const patched = await rest('PATCH', `orders/${String(order.id)}`, { body: { amountPaid: 1, amountRefunded: 1, notes: 'by an admin' }, user: admin })
        expect(patched.status).toBe(200)
        expect(await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })).toMatchObject({ amountPaid: 1500, amountRefunded: 0, notes: 'by an admin' })
      })
    })

    describe('order access token', () => {
      const createOrder = async (extra: Record<string, unknown> = {}) =>
        await payload.create({
          collection: 'orders',
          data: {
            items: [{ price: 10, product: activeProduct.id, quantity: 1, total: 10 }],
            shippingAddress: address,
            subtotal: 10,
            ...extra,
          },
        })

      test('every new order gets its own random token, whatever the caller passes', async () => {
        const first = await createOrder({ accessToken: 'chosen-by-the-caller' })
        const second = await createOrder({ accessToken: 'chosen-by-the-caller' })

        // 32 random bytes as base64url.
        expect(first.accessToken).toMatch(/^[\w-]{43}$/)
        expect(second.accessToken).toMatch(/^[\w-]{43}$/)
        expect(first.accessToken).not.toBe(second.accessToken)
      })

      test('an update does not change the token', async () => {
        const order = await createOrder()

        const updated = await payload.update({
          id: order.id,
          collection: 'orders',
          data: { accessToken: 'replaced', notes: 'Leave at the door' },
        })
        expect(updated.notes).toBe('Leave at the door')

        const stored = await payload.findByID({ id: order.id, collection: 'orders' })
        expect(stored.accessToken).toBe(order.accessToken)
      })

      test('the token is not readable or usable as a filter through access control', async () => {
        expect(aliceOrder.accessToken).toBeTruthy()

        const asOwner = await payload.findByID({
          id: aliceOrder.id,
          collection: 'orders',
          overrideAccess: false,
          user: { ...alice, collection: 'users' },
        })
        expect(asOwner.id).toBe(aliceOrder.id)
        expect(asOwner).not.toHaveProperty('accessToken')

        for (const user of [alice, admin]) {
          const read = await rest('GET', `orders/${aliceOrder.id}`, { user })
          expect(read.status).toBe(200)
          expect(read.json).not.toHaveProperty('accessToken')
          expect(JSON.stringify(read.json)).not.toContain(aliceOrder.accessToken)

          // Filtering on the field would confirm a guessed prefix one character at a time.
          const filtered = await rest(
            'GET',
            `orders?where[accessToken][like]=${aliceOrder.accessToken.slice(0, 4)}`,
            { user },
          )
          expect(filtered.json?.docs ?? []).toEqual([])
        }

        const patched = await rest('PATCH', `orders/${aliceOrder.id}`, {
          body: { accessToken: 'set-through-rest' },
          user: admin,
        })
        expect(patched.status).toBe(200)
        expect(JSON.stringify(patched.json)).not.toContain(aliceOrder.accessToken)
        const stored = await payload.findByID({ id: aliceOrder.id, collection: 'orders' })
        expect(stored.accessToken).toBe(aliceOrder.accessToken)
      })

      test('getOrderByToken returns the order for its id or number and its token only', async () => {
        const { orders } = getEcommerce(payload)
        const token = guestOrder.accessToken

        const byId = await orders.getOrderByToken({ orderId: guestOrder.id, token })
        expect(byId?.id).toBe(guestOrder.id)
        // Each line carries the product's title for the order page.
        expect(byId?.items[0].product.title).toBe(activeProduct.title)

        // The id as it arrives from a URL.
        expect((await orders.getOrderByToken({ orderId: String(guestOrder.id), token }))?.id).toBe(guestOrder.id)
        expect(
          (await orders.getOrderByToken({ orderNumber: guestOrder.orderNumber, token }))?.id,
        ).toBe(guestOrder.id)

        // Another order's token, a truncated token and no token open nothing.
        for (const wrong of [aliceOrder.accessToken, token.slice(0, -1), `${token}x`, '', undefined, null, 42, [token]]) {
          expect(await orders.getOrderByToken({ orderId: guestOrder.id, token: wrong })).toBeNull()
          expect(await orders.getOrderByToken({ orderNumber: guestOrder.orderNumber, token: wrong })).toBeNull()
        }
      })

      test('getOrderByToken answers null for orders that do not exist and for unusable input', async () => {
        const { orders } = getEcommerce(payload)
        const token = guestOrder.accessToken

        expect(await orders.getOrderByToken({ orderNumber: 'ORD-0-000', token })).toBeNull()
        expect(await orders.getOrderByToken({ orderId: 'not-an-id', token })).toBeNull()
        expect(await orders.getOrderByToken({ orderId: { not_equals: 0 }, token })).toBeNull()
        expect(await orders.getOrderByToken({ orderNumber: { like: 'ORD' }, token })).toBeNull()
        expect(await orders.getOrderByToken({ token })).toBeNull()
        // Naming the order twice is a mistake of the caller, not a way to widen the search.
        expect(
          await orders.getOrderByToken({ orderId: guestOrder.id, orderNumber: guestOrder.orderNumber, token }),
        ).toBeNull()
      })

      test('getOrderByToken works for helpers that otherwise act as a user', async () => {
        const asBob = getEcommerce(payload, { overrideAccess: false, user: { ...bob, collection: 'users' } })

        await expect(asBob.orders.getOrder(guestOrder.id)).rejects.toThrow()
        expect(
          (await asBob.orders.getOrderByToken({ orderId: guestOrder.id, token: guestOrder.accessToken }))?.id,
        ).toBe(guestOrder.id)
      })

      test('createOrderFromCart returns the token, also when the helpers act as a user', async () => {
        const asAlice = getEcommerce(payload, { overrideAccess: false, user: { ...alice, collection: 'users' } })
        await asAlice.cart.addToCart({ productId: activeProduct.id, quantity: 1, userId: alice.id })
        const cart = await asAlice.cart.getCart(alice.id)
        if (!cart) {
          throw new Error('getCart did not find the cart the line was just added to')
        }

        const order = await asAlice.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        })

        expect(order.accessToken).toMatch(/^[\w-]{43}$/)
        expect((await asAlice.orders.getOrder(order.id))).not.toHaveProperty('accessToken')
        expect(
          (await asAlice.orders.getOrderByToken({ orderId: order.id, token: order.accessToken }))?.id,
        ).toBe(order.id)
      })

      test('matchesOrderAccessToken never matches an order without a token', () => {
        expect(matchesOrderAccessToken({ accessToken: 'secret' }, 'secret')).toBe(true)
        expect(matchesOrderAccessToken({ accessToken: 'secret' }, 'Secret')).toBe(false)
        expect(matchesOrderAccessToken({ accessToken: 'secret' }, 'secret-and-more')).toBe(false)
        for (const order of [{}, { accessToken: null }, { accessToken: '' }, null, undefined]) {
          for (const token of ['', undefined, null, 'secret']) {
            expect(matchesOrderAccessToken(order, token)).toBe(false)
          }
        }
      })
    })

    describe('checkout claim on a cart', () => {
      let dave: any
      let daveCart: any

      const asUser = (user: any) =>
        getEcommerce(payload, { overrideAccess: false, user: { ...user, collection: 'users' } })
      const claimOf = async (cart: { id: number | string }) =>
        (await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).checkoutClaimedAt ?? null

      beforeAll(async () => {
        dave = await payload.create({
          collection: 'users',
          data: { email: `dave-${run}@example.com`, password, role: 'customer' },
        })
        daveCart = await payload.create({
          collection: 'carts',
          data: { items: [{ product: activeProduct.id, quantity: 1 }], user: dave.id },
        })
      })

      test('nobody sets or clears the claim through the REST API', async () => {
        const claimedAt = new Date().toISOString()

        for (const user of [dave, admin]) {
          const set = await rest('PATCH', `carts/${daveCart.id}`, { body: { checkoutClaimedAt: claimedAt }, user })
          expect(set.status).toBe(200)
          expect(await claimOf(daveCart)).toBeNull()
        }

        const created = await rest('POST', 'carts', {
          body: { checkoutClaimedAt: claimedAt, items: [{ product: activeProduct.id, quantity: 1 }], user: admin.id },
          user: admin,
        })
        expect(created.status).toBe(201)
        expect(await claimOf(created.json.doc)).toBeNull()

        // A claim that server code made stays when the customer tries to clear it.
        await payload.update({ id: daveCart.id, collection: 'carts', data: { checkoutClaimedAt: claimedAt } })
        for (const user of [dave, admin]) {
          const cleared = await rest('PATCH', `carts/${daveCart.id}`, { body: { checkoutClaimedAt: null }, user })
          expect(cleared.status).toBe(200)
          expect(new Date(await claimOf(daveCart)).toISOString()).toBe(claimedAt)
        }

        // And the customer cannot change the lines of the claimed cart over REST.
        const changed = await rest('PATCH', `carts/${daveCart.id}`, {
          body: { items: [{ product: activeProduct.id, quantity: 7 }] },
          user: dave,
        })
        expect(changed.status).toBe(400)
        expect(getOrderRejection(changed.json.errors[0])).toEqual({ type: 'cart', reason: 'checkout_in_progress' })

        await payload.update({ id: daveCart.id, collection: 'carts', data: { checkoutClaimedAt: null } })
      })

      test('the field is not part of the admin form', () => {
        const field = payload.collections.carts.config.fields.find(
          (candidate: any) => candidate.name === 'checkoutClaimedAt',
        ) as any
        expect(field.admin.hidden).toBe(true)
      })

      test('helpers that act as a user claim their own cart and cannot hold the cart of someone else', async () => {
        const address1 = { ...address }

        // Bob may not read the cart, so nothing is written to it.
        await expect(
          asUser(bob).orders.createOrderFromCart({ cartId: daveCart.id, orderData: { shippingAddress: address1 } }),
        ).rejects.toThrow('Cart is empty or not found')
        expect(await claimOf(daveCart)).toBeNull()

        const results = await settleConcurrently(
          Array.from({ length: 3 }, () => () =>
            asUser(dave).orders.createOrderFromCart({ cartId: daveCart.id, orderData: { shippingAddress: address1 } }),
          ),
        )
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
        for (const result of results) {
          if (result.status === 'rejected') {
            expect(getOrderRejection(result.reason)?.type).toBe('cart')
          }
        }
        expect(
          (await payload.count({ collection: 'orders', where: { user: { equals: dave.id } } })).totalDocs,
        ).toBe(1)

        // The claim is what blocks the cart for its owner too, also as a user.
        await expect(
          asUser(dave).orders.createOrderFromCart({ cartId: daveCart.id, orderData: { shippingAddress: address1 } }),
        ).rejects.toThrow('An order was already made from this cart')
        const refilled = await asUser(dave).cart.addToCart({ productId: activeProduct.id, quantity: 2, userId: dave.id })
        expect(refilled.id).toBe(daveCart.id)
        const second = await asUser(dave).orders.createOrderFromCart({
          cartId: daveCart.id,
          orderData: { shippingAddress: address1 },
        })
        expect(second.items[0].quantity).toBe(2)
      })
    })

    describe('server helpers', () => {
      test('keeps the 0.1.0 name useEcommerce as an alias of getEcommerce', () => {
        expect(useEcommerce).toBe(getEcommerce)
      })

      test('by default the helpers bypass access control, so guest carts and checkout work', async () => {
        const ecommerce = getEcommerce(payload)
        const sessionId = `access-helper-guest-${run}`

        const cart = await ecommerce.cart.addToCart({ productId: activeProduct.id, quantity: 2, sessionId })
        expect((await ecommerce.cart.getCart(undefined, sessionId))?.id).toBe(cart.id)

        const result = await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: coupon.code })
        expect(result).toMatchObject({ discount: 2, valid: true })

        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { couponCode: coupon.code, shippingAddress: address },
        })
        expect(order.subtotal).toBe(20)
        expect(order.user ?? null).toBeNull()
        expect((await ecommerce.orders.getOrder(order.id)).id).toBe(order.id)
      })

      test('with overrideAccess: false the helpers act as the given user', async () => {
        const asAlice = getEcommerce(payload, {
          overrideAccess: false,
          user: { ...alice, collection: 'users' },
        })

        expect((await asAlice.cart.getCart(alice.id))?.id).toBe(aliceCart.id)
        // Asking for someone else's cart or a guest cart finds nothing.
        expect(await asAlice.cart.getCart(bob.id)).toBeNull()
        expect(await asAlice.cart.getCart(undefined, `access-guest-${run}`)).toBeNull()
        await expect(asAlice.cart.clearCart(bobCart.id)).rejects.toThrow()
        await expect(asAlice.orders.getOrder(bobOrder.id)).rejects.toThrow()
        expect(ids((await asAlice.orders.getUserOrders(bob.id)).docs)).toEqual([])
        await expect(
          asAlice.orders.updateOrderStatus({ orderId: aliceOrder.id, status: 'delivered' }),
        ).rejects.toThrow(/not allowed/i)
        await expect(asAlice.products.getProduct(draftProduct.id)).rejects.toThrow()

        // Coupons are admin-only, but validating a code is what the helper is for.
        expect((await asAlice.coupons.validateCoupon({ cartTotal: 20, code: coupon.code })).valid).toBe(true)

        // Checking out someone else's cart fails; their own cart becomes an order even
        // though a customer may not create orders through the API.
        await expect(
          asAlice.orders.createOrderFromCart({ cartId: bobCart.id, orderData: { shippingAddress: address } }),
        ).rejects.toThrow()
        const updated = await asAlice.cart.addToCart({ productId: activeProduct.id, quantity: 1, userId: alice.id })
        expect(updated.id).toBe(aliceCart.id)
        const order = await asAlice.orders.createOrderFromCart({
          cartId: aliceCart.id,
          orderData: { shippingAddress: address },
        })
        expect(getRelationshipId(order.user)).toBe(alice.id)
        expect((await asAlice.orders.getOrder(order.id)).id).toBe(order.id)

        const bobsCart = await payload.findByID({ id: bobCart.id, collection: 'carts' })
        expect(bobsCart.items).toHaveLength(1)
      })
    })

    // Storefronts send what the order helpers return to the customer's browser, so the
    // result holds the order's own fields, the ids of its user and coupon, and of each
    // line's product only what an order page shows.
    describe('order results hold customer-facing fields only', () => {
      let dana: any
      let stocked: any
      let hidden: any
      let limited: any
      let picture: any
      let placed: any

      /** Everything that must not reach a customer, as it would appear in the JSON. */
      const expectNothingInternal = (result: unknown) => {
        const json = JSON.stringify(result)
        for (const secret of [
          dana.email,
          '"sessions"',
          '"role"',
          '"usageLimit"',
          '"usageCount"',
          '"customerLimit"',
          '"appliesToProducts"',
          'Internal note about this coupon',
          hidden.title,
          '"inventory"',
          '"trackQuantity"',
          '"lowStockThreshold"',
          '"variants"',
          '"barcode"',
          '"compareAtPrice"',
          '"filesize"',
        ]) {
          expect(json).not.toContain(secret)
        }
      }

      const expectCustomerFacing = (order: any) => {
        // Ids, in the id type of the database, never documents.
        expect(order.user).toBe(dana.id)
        expect(order.coupon).toBe(limited.id)

        expect(order.items).toHaveLength(1)
        const [line] = order.items
        expect(line).toMatchObject({ price: 30, quantity: 2, total: 60, variant: 'Large' })
        expect(line.product).toEqual({
          id: stocked.id,
          images: [
            {
              id: picture.id,
              filename: picture.filename,
              height: picture.height,
              mimeType: 'image/jpeg',
              url: picture.url,
              width: picture.width,
              ...(picture.thumbnailURL ? { thumbnailURL: picture.thumbnailURL } : {}),
            },
          ],
          sku: 'RESULT-SKU',
          slug: stocked.slug,
          title: stocked.title,
        })
        // The order's own fields are all still there.
        expect(order).toMatchObject({
          discount: 6,
          orderNumber: placed.orderNumber,
          shippingAddress: { city: 'Amsterdam' },
          status: 'pending',
          subtotal: 60,
        })
        expectNothingInternal(order)
      }

      beforeAll(async () => {
        dana = await payload.create({
          collection: 'users',
          data: { email: `dana-${run}@example.com`, password, role: 'customer' },
        })
        // Signing in puts a session on the user document, which the old result carried.
        await payload.login({ collection: 'users', data: { email: dana.email, password } })

        const image = await createPlaceholderImage('Order Result Picture')
        picture = await payload.create({
          collection: 'media',
          data: {},
          file: {
            name: `order-result-${run}.jpg`,
            data: image,
            mimetype: 'image/jpeg',
            size: image.length,
          },
        })
        stocked = await payload.create({
          collection: 'products',
          data: {
            barcode: '8710000000000',
            compareAtPrice: 45,
            images: [picture.id],
            inventory: { lowStockThreshold: 2, quantity: 40, trackQuantity: true },
            price: 25,
            sku: 'RESULT-SKU',
            status: 'active',
            title: `Result Stocked ${run}`,
            variants: [{ name: 'Large', inventory: 7, price: 30, sku: 'RESULT-SKU-L' }],
          },
        })
        hidden = await payload.create({
          collection: 'products',
          data: { price: 99, status: 'draft', title: `Result Unreleased ${run}` },
        })
        limited = await payload.create({
          collection: 'coupons',
          data: {
            appliesToProducts: [stocked.id, hidden.id],
            code: `RESULT${run.replace(/\D/g, '')}`,
            customerLimit: 3,
            description: 'Internal note about this coupon',
            status: 'active',
            type: 'percentage',
            usageLimit: 50,
            value: 10,
          },
        })

        const ecommerce = getEcommerce(payload)
        const cart = await ecommerce.cart.addToCart({
          productId: stocked.id,
          quantity: 2,
          userId: dana.id,
          variant: 'Large',
        })
        placed = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { couponCode: limited.code, shippingAddress: address },
        })
      })

      afterAll(async () => {
        // Deleting the document also removes the file from dev/media.
        await payload.delete({ id: picture.id, collection: 'media' })
      })

      test('createOrderFromCart returns ids for user and coupon and a short product per line', () => {
        expectCustomerFacing(placed)
        // The caller placed the order and needs the token for the customer's link.
        expect(placed.accessToken).toMatch(/^[\w-]{43}$/)
      })

      test('getOrderByToken returns the same shape, by id and by order number', async () => {
        const { orders } = getEcommerce(payload)

        expectCustomerFacing(await orders.getOrderByToken({ orderId: placed.id, token: placed.accessToken }))
        expectCustomerFacing(
          await orders.getOrderByToken({ orderNumber: placed.orderNumber, token: placed.accessToken }),
        )
      })

      test('getOrder, getUserOrders and updateOrderStatus return the same shape', async () => {
        const { orders } = getEcommerce(payload)

        expectCustomerFacing(await orders.getOrder(placed.id))

        const page = await orders.getUserOrders(dana.id)
        expect(page.totalDocs).toBe(1)
        expectCustomerFacing(page.docs[0])

        const noted = await orders.updateOrderStatus({ orderId: placed.id, status: 'pending', trackingNumber: 'T-1' })
        expect(noted.trackingNumber).toBe('T-1')
        expectCustomerFacing(noted)
      })

      test('a customer reading their own order gets the same lines, without the token', async () => {
        const asDana = getEcommerce(payload, { overrideAccess: false, user: { ...dana, collection: 'users' } })

        const order = await asDana.orders.getOrder(placed.id)
        expectCustomerFacing(order)
        expect(order).not.toHaveProperty('accessToken')
      })

      test('a line keeps its title when the product was archived, and only its id when it was deleted', async () => {
        const { orders } = getEcommerce(payload)
        const gone = await payload.create({
          collection: 'products',
          data: { price: 5, status: 'active', title: `Result Gone ${run}` },
        })
        const retired = await payload.create({
          collection: 'products',
          data: { price: 5, status: 'active', title: `Result Retired ${run}` },
        })
        const order = await payload.create({
          collection: 'orders',
          data: {
            items: [
              { price: 5, product: gone.id, quantity: 1, total: 5 },
              { price: 5, product: retired.id, quantity: 1, total: 5 },
            ],
            shippingAddress: address,
            subtotal: 10,
            user: dana.id,
          },
        })
        await payload.update({ id: retired.id, collection: 'products', data: { status: 'archived' } })
        // Only MongoDB lets a product go while an order line still points to it; the SQL
        // databases refuse the delete, because the line's product is a required reference.
        if (usesMongoDB) {
          await payload.delete({ id: gone.id, collection: 'products' })
        }

        // Also for the customer, who can no longer read an archived product through the API.
        const asDana = getEcommerce(payload, { overrideAccess: false, user: { ...dana, collection: 'users' } })
        for (const result of [await orders.getOrder(order.id), await asDana.orders.getOrder(order.id)]) {
          expect(result.items[0].product).toEqual(
            usesMongoDB ? { id: gone.id } : { id: gone.id, images: [], slug: gone.slug, title: gone.title },
          )
          expect(result.items[1].product).toEqual({
            id: retired.id,
            images: [],
            slug: retired.slug,
            title: retired.title,
          })
        }
      })

      test('the full documents are one Local API read away for server code that needs them', async () => {
        const full = await payload.findByID({ id: placed.id, collection: 'orders', depth: 2 })

        expect(full.user.email).toBe(dana.email)
        expect(full.coupon.usageLimit).toBe(50)
        expect(full.items[0].product.variants[0].inventory).toBe(5)
      })
    })

    // The cart helpers that take a cart id act on whatever id they are given. Passing the
    // visitor's own user or session id as `owner` makes them refuse a cart of someone else.
    describe('cart helpers check the owner when one is given', () => {
      const sessionId = `owner-check-${run}`
      let guestOwned: any
      let erin: any
      let erinCart: any

      beforeAll(async () => {
        const { cart } = getEcommerce(payload)
        erin = await payload.create({
          collection: 'users',
          data: { email: `erin-${run}@example.com`, password, role: 'customer' },
        })
        guestOwned = await cart.addToCart({ productId: activeProduct.id, quantity: 3, sessionId })
        erinCart = await cart.addToCart({ productId: activeProduct.id, quantity: 3, userId: erin.id })
      })

      test('a cart of another session or user is refused as if it did not exist', async () => {
        const { cart, orders } = getEcommerce(payload)
        const strangers = [
          { sessionId: `${sessionId}-other` },
          { userId: bob.id },
          // An owner that names nobody, as when the visitor has no session cookie.
          {},
          { sessionId: undefined, userId: undefined },
          { sessionId: '' },
        ]

        for (const target of [guestOwned, erinCart]) {
          for (const owner of strangers) {
            await expect(
              cart.updateCartItem({ cartId: target.id, owner, productId: activeProduct.id, quantity: 1 }),
            ).rejects.toThrow('Cart not found')
            await expect(
              cart.removeFromCart({ cartId: target.id, owner, productId: activeProduct.id }),
            ).rejects.toThrow('Cart not found')
            await expect(cart.clearCart(target.id, owner)).rejects.toThrow('Cart not found')
            await expect(
              orders.createOrderFromCart({ cartId: target.id, orderData: { shippingAddress: address }, owner }),
            ).rejects.toThrow('Cart is empty or not found')
          }

          const kept = await payload.findByID({ id: target.id, collection: 'carts', depth: 0 })
          expect(kept.items).toEqual([expect.objectContaining({ quantity: 3 })])
        }

        // A user's cart is not reached with a session id, nor a guest cart with a user id.
        await expect(cart.clearCart(erinCart.id, { sessionId })).rejects.toThrow('Cart not found')
        await expect(cart.clearCart(guestOwned.id, { userId: erin.id })).rejects.toThrow('Cart not found')
      })

      test('the owner reaches their cart, with the id as text too', async () => {
        const { cart, orders } = getEcommerce(payload)

        const guestUpdated = await cart.updateCartItem({
          cartId: guestOwned.id,
          owner: { sessionId },
          productId: activeProduct.id,
          quantity: 2,
        })
        expect(guestUpdated.items[0].quantity).toBe(2)

        const erinUpdated = await cart.updateCartItem({
          cartId: erinCart.id,
          owner: { userId: String(erin.id) },
          productId: activeProduct.id,
          quantity: 2,
        })
        expect(erinUpdated.items[0].quantity).toBe(2)

        const order = await orders.createOrderFromCart({
          cartId: erinCart.id,
          orderData: { shippingAddress: address },
          owner: { userId: erin.id },
        })
        expect(order.user).toBe(erin.id)

        expect(
          (await cart.removeFromCart({ cartId: guestOwned.id, owner: { sessionId }, productId: activeProduct.id }))
            .items,
        ).toEqual([])
        expect((await cart.clearCart(guestOwned.id, { sessionId })).items).toEqual([])
      })

      test('without an owner the helpers act on the cart id as before', async () => {
        const { cart } = getEcommerce(payload)
        const other = await cart.addToCart({ productId: activeProduct.id, quantity: 1, sessionId: `${sessionId}-free` })

        expect((await cart.clearCart(other.id)).items).toEqual([])
      })
    })

    describe('quantities are whole numbers', () => {
      let quantitySeq = 0

      const createStockedProduct = async (extra: Record<string, unknown> = {}) =>
        await payload.create({
          collection: 'products',
          data: {
            inventory: { quantity: 8, trackQuantity: true },
            price: 10,
            status: 'active',
            title: `Quantity ${run} ${(quantitySeq += 1)}`,
            ...extra,
          },
        })

      const quantityOf = async (product: { id: number | string }) =>
        (await payload.findByID({ id: product.id, collection: 'products', depth: 0 })).inventory?.quantity

      const sessionOf = (name: string) => `quantity-${name}-${run}`

      /**
       * Runs `write` as a shop that accepts fractions, which is how a cart or an order
       * comes to hold 1.5 units in a shop that sells whole units only: it was stored
       * before the shop did, or while the option was on.
       */
      const whileFractionsWereAllowed = async <T>(write: () => Promise<T>): Promise<T> => {
        const custom = payload.config.custom['payload-ecommerce']
        custom.allowFractionalQuantities = true
        try {
          return await write()
        } finally {
          custom.allowFractionalQuantities = false
        }
      }

      // What a route does that forwards the quantity of a form or a JSON body.
      const notWhole: unknown[] = [1.5, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '1.5', '2 units', '', null, {}]

      test('addToCart refuses a quantity that is not a whole number of at least 1, and stores nothing', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createStockedProduct()

        for (const quantity of [...notWhole, 0, -1]) {
          const sessionId = sessionOf(`add-${String(quantity)}`)
          const refused = await ecommerce.cart
            .addToCart({ productId: product.id, quantity: quantity as number, sessionId })
            .catch((thrown) => thrown)

          expect(refused, String(quantity)).toBeInstanceOf(OrderRejectedError)
          expect(getOrderRejection(refused), String(quantity)).toMatchObject({
            type: 'line',
            reason: 'invalid_quantity',
            product: product.id,
          })
          expect(refused.message).toContain('a whole number of at least 1')
          expect(await ecommerce.cart.getCart(undefined, sessionId), String(quantity)).toBeNull()
        }

        // The rejection names the quantity when it is a number.
        const refused = await ecommerce.cart
          .addToCart({ productId: product.id, quantity: 1.5, sessionId: sessionOf('add-named') })
          .catch((thrown) => thrown)
        expect(getOrderRejection(refused)).toEqual({
          type: 'line',
          reason: 'invalid_quantity',
          product: product.id,
          quantity: 1.5,
        })
      })

      test('addToCart adds a whole number that arrives as text as a number', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createStockedProduct()
        const sessionId = sessionOf('text')

        await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
        const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: '2' as any, sessionId })

        // Joined as text this would be '12'.
        expect(cart.items).toHaveLength(1)
        expect(cart.items[0].quantity).toBe(3)
      })

      test('updateCartItem refuses a fraction and leaves the line, and still removes it for 0', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createStockedProduct()
        const sessionId = sessionOf('update')
        const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId })

        for (const quantity of [2.5, Number.NaN, '1.5']) {
          const refused = await ecommerce.cart
            .updateCartItem({ cartId: cart.id, productId: product.id, quantity: quantity as number })
            .catch((thrown) => thrown)
          expect(getOrderRejection(refused), String(quantity)).toMatchObject({
            type: 'line',
            reason: 'invalid_quantity',
            product: product.id,
          })
        }
        expect((await ecommerce.cart.getCart(undefined, sessionId))?.items[0].quantity).toBe(2)

        expect(
          (await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 3 })).items[0]
            .quantity,
        ).toBe(3)
        expect(
          (await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 0 })).items,
        ).toEqual([])
      })

      test('a cart saved through the Local API or REST with a fraction is refused with 400', async () => {
        const product = await createStockedProduct()

        const created = await payload
          .create({ collection: 'carts', data: { items: [{ product: product.id, quantity: 1.5 }], sessionId: sessionOf('local') } })
          .catch((thrown) => thrown)
        expect(created.status).toBe(400)
        expect(getOrderRejection(created)).toEqual({
          type: 'line',
          reason: 'invalid_quantity',
          product: product.id,
          quantity: 1.5,
        })

        const cart = await payload.create({
          collection: 'carts',
          data: { items: [{ product: product.id, quantity: 2 }], user: alice.id },
        })
        const updated = await payload
          .update({ id: cart.id, collection: 'carts', data: { items: [{ product: product.id, quantity: 2.5 }] } })
          .catch((thrown) => thrown)
        expect(getOrderRejection(updated)).toMatchObject({ reason: 'invalid_quantity', quantity: 2.5 })

        // A signed-in customer reaches their own cart over REST, past any route of the host.
        for (const quantity of [1.5, '1.5', 'abc']) {
          const response = await rest('PATCH', `carts/${cart.id}`, {
            body: { items: [{ product: product.id, quantity }] },
            user: alice,
          })
          expect(response.status, String(quantity)).toBe(400)
          expect(getOrderRejection(response.json.errors[0]), String(quantity)).toMatchObject({
            type: 'line',
            reason: 'invalid_quantity',
          })
        }
        const posted = await rest('POST', 'carts', {
          body: { items: [{ product: product.id, quantity: 1.5 }], user: alice.id },
          user: alice,
        })
        expect(posted.status).toBe(400)
        expect(getOrderRejection(posted.json.errors[0])).toMatchObject({ reason: 'invalid_quantity', quantity: 1.5 })

        const stored = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
        expect(stored.items.map((item: any) => item.quantity)).toEqual([2])
        // Whole numbers still go through, also as text, which Payload reads as a number.
        const whole = await rest('PATCH', `carts/${cart.id}`, {
          body: { items: [{ product: product.id, quantity: '4' }] },
          user: alice,
        })
        expect(whole.status).toBe(200)
        expect(whole.json.doc.items[0].quantity).toBe(4)
      })

      test('an order created or updated directly with a fraction is refused with 400 and takes no stock', async () => {
        const product = await createStockedProduct()
        const orderWith = (quantity: unknown) => ({
          items: [{ price: 10, product: product.id, quantity, total: 10 }],
          shippingAddress: address,
          subtotal: 10,
        })

        for (const quantity of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
          const refused = await payload
            .create({ collection: 'orders', data: orderWith(quantity) as any })
            .catch((thrown) => thrown)
          expect(refused.status, String(quantity)).toBe(400)
          expect(getOrderRejection(refused), String(quantity)).toMatchObject({
            type: 'line',
            reason: 'invalid_quantity',
            product: product.id,
          })
        }

        for (const quantity of [1.5, '1.5']) {
          const response = await rest('POST', 'orders', { body: orderWith(quantity), user: admin })
          expect(response.status, String(quantity)).toBe(400)
          expect(getOrderRejection(response.json.errors[0])).toEqual({
            type: 'line',
            reason: 'invalid_quantity',
            product: product.id,
            quantity: 1.5,
          })
        }
        expect(await quantityOf(product)).toBe(8)

        const order = await payload.create({ collection: 'orders', data: orderWith(2) as any })
        const updated = await payload
          .update({
            id: order.id,
            collection: 'orders',
            data: { items: [{ price: 10, product: product.id, quantity: 2.5, total: 25 }] },
          })
          .catch((thrown) => thrown)
        expect(getOrderRejection(updated)).toMatchObject({ reason: 'invalid_quantity', quantity: 2.5 })
        expect((await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })).items[0].quantity).toBe(2)
      })

      test('a cart that already holds a fraction keeps working, and checkout rejects that line until it is corrected', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createStockedProduct()
        const other = await createStockedProduct()
        const sessionId = sessionOf('stored')
        const cart = await whileFractionsWereAllowed(
          async () => await ecommerce.cart.addToCart({ productId: product.id, quantity: 1.5, sessionId }),
        )
        expect(cart.items[0].quantity).toBe(1.5)

        // Other changes to the cart are still saved, with the stored line as it is.
        const withOther = await ecommerce.cart.addToCart({ productId: other.id, quantity: 1, sessionId })
        expect(withOther.items.map((item: any) => item.quantity)).toEqual([1.5, 1])
        await ecommerce.cart.removeFromCart({ cartId: cart.id, productId: other.id })

        // Adding to the stored line makes 2.5, which is refused like any new fraction.
        const added = await ecommerce.cart
          .addToCart({ productId: product.id, quantity: 1, sessionId })
          .catch((thrown) => thrown)
        expect(getOrderRejection(added)).toMatchObject({ reason: 'invalid_quantity', quantity: 2.5 })

        const ordersBefore = (await payload.count({ collection: 'orders' })).totalDocs
        const refused = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .catch((thrown) => thrown)
        expect(refused).toBeInstanceOf(OrderRejectedError)
        expect(getOrderRejection(refused)).toEqual({
          type: 'line',
          reason: 'invalid_quantity',
          product: product.id,
          quantity: 1.5,
        })
        expect((await payload.count({ collection: 'orders' })).totalDocs).toBe(ordersBefore)
        expect(await quantityOf(product)).toBe(8)
        // The cart is given back, with its lines, for the customer to correct.
        const stored = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
        expect(stored.checkoutClaimedAt ?? null).toBeNull()
        expect(stored.items.map((item: any) => item.quantity)).toEqual([1.5])

        await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 2 })
        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        })
        expect(order.items[0]).toMatchObject({ quantity: 2, total: 20 })
        expect(await quantityOf(product)).toBe(6)
      })

      test('an order stored with a fraction can still be updated and cancelled, and gives its units back', async () => {
        const product = await createStockedProduct()
        const order = await whileFractionsWereAllowed(
          async () =>
            await payload.create({
              collection: 'orders',
              data: {
                items: [{ price: 10, product: product.id, quantity: 1.5, total: 15 }],
                shippingAddress: address,
                subtotal: 15,
              },
            }),
        )
        expect(await quantityOf(product)).toBe(6.5)

        const shipped = await payload.update({ id: order.id, collection: 'orders', data: { status: 'shipped' } })
        expect(shipped.items[0].quantity).toBe(1.5)

        await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
        expect(await quantityOf(product)).toBe(8)
      })

      test('reduceInventory and restoreInventory refuse a fraction', async () => {
        const { products } = getEcommerce(payload)
        const product = await createStockedProduct()

        await expect(products.reduceInventory(product.id, 1.5)).rejects.toThrow(/a whole number of at least 1/)
        await expect(products.restoreInventory(product.id, 0.5)).rejects.toThrow(/a whole number of at least 1/)
        await expect(products.reduceInventory(product.id, Number.NaN)).rejects.toThrow(/not valid/)
        expect(await quantityOf(product)).toBe(8)

        await products.reduceInventory(product.id, 2)
        expect(await quantityOf(product)).toBe(6)
      })
    })

    describe("a variant's own stock number always counts", () => {
      let variantStockSeq = 0

      // The product does not track its quantity. "Small" has one unit of its own, "Gone"
      // is sold out, and "Open" has no number and follows the product: no limit.
      const createUntrackedProduct = async () =>
        await payload.create({
          collection: 'products',
          data: {
            inventory: { trackQuantity: false },
            price: 20,
            status: 'active',
            title: `Variant Stock ${run} ${(variantStockSeq += 1)}`,
            variants: [{ name: 'Small', inventory: 1 }, { name: 'Gone', inventory: 0 }, { name: 'Open' }],
          },
        })

      const variantStock = async (product: { id: number | string }) => {
        const stored = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
        return Object.fromEntries((stored.variants || []).map((variant: any) => [variant.name, variant.inventory ?? null]))
      }

      const orderFor = (product: { id: number | string }, variant: string | undefined, quantity: number) => ({
        items: [{ price: 20, product: product.id, quantity, total: 20 * quantity, ...(variant ? { variant } : {}) }],
        shippingAddress: address,
        subtotal: 20 * quantity,
      })

      test('an order for more than the variant has is rejected, though the product does not track its quantity', async () => {
        const product = await createUntrackedProduct()

        const refused = await payload
          .create({ collection: 'orders', data: orderFor(product, 'Small', 5) as any })
          .catch((thrown) => thrown)
        expect(getOrderRejection(refused)).toEqual({
          type: 'stock',
          reason: 'out_of_stock',
          product: product.id,
          variant: 'Small',
          requested: 5,
          available: 1,
        })

        const soldOut = await payload
          .create({ collection: 'orders', data: orderFor(product, 'Gone', 1) as any })
          .catch((thrown) => thrown)
        expect(getOrderRejection(soldOut)).toMatchObject({ reason: 'out_of_stock', variant: 'Gone', available: 0 })
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 1 })
      })

      test('an order takes the units from the variant, and cancelling or refunding puts them back', async () => {
        const product = await createUntrackedProduct()

        for (const released of ['cancelled', 'refunded'] as const) {
          const order = await payload.create({ collection: 'orders', data: orderFor(product, 'Small', 1) as any })
          expect(order.inventoryReduced).toBe(true)
          expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 0 })

          const after = await payload.update({ id: order.id, collection: 'orders', data: { status: released } })
          expect(after.inventoryReduced).toBe(false)
          expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 1 })
        }
      })

      test('a variant without a number, and a line without a variant, follow the product and stay unlimited', async () => {
        const product = await createUntrackedProduct()

        const open = await payload.create({ collection: 'orders', data: orderFor(product, 'Open', 50) as any })
        expect(open.inventoryReduced).toBe(false)
        allowLinesWithoutVariant(payload)
        const plain = await payload.create({ collection: 'orders', data: orderFor(product, undefined, 50) as any })
        expect(plain.inventoryReduced).toBe(false)

        const stored = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
        expect(stored.inventory?.quantity ?? null).toBeNull()
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 1 })
      })

      test('createOrderFromCart rejects a cart that asks for more than the variant has', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createUntrackedProduct()
        const cart = await ecommerce.cart.addToCart({
          productId: product.id,
          quantity: 5,
          sessionId: `variant-stock-${run}`,
          variant: 'Small',
        })

        const refused = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .catch((thrown) => thrown)
        expect(getOrderRejection(refused)).toMatchObject({
          type: 'stock',
          product: product.id,
          variant: 'Small',
          requested: 5,
          available: 1,
        })

        await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 1, variant: 'Small' })
        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        })
        expect(order.inventoryReduced).toBe(true)
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 0 })
      })

      test('the inventory helpers read and move the variant number of a product that does not track its quantity', async () => {
        const { products } = getEcommerce(payload)
        const product = await createUntrackedProduct()

        expect(await products.checkInventory(product.id, 5, 'Small')).toEqual({ available: false, quantity: 1 })
        expect(await products.checkInventory(product.id, 1, 'Small')).toEqual({ available: true, quantity: 1 })
        expect(await products.checkInventory(product.id, 5, 'Open')).toEqual({ available: true, quantity: Infinity })
        expect(await products.checkInventory(product.id, 5)).toEqual({ available: true, quantity: Infinity })

        await expect(products.reduceInventory(product.id, 2, 'Small')).rejects.toThrow(/Not enough stock/)
        await products.reduceInventory(product.id, 1, 'Small')
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 0 })
        await products.restoreInventory(product.id, 3, 'Small')
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 3 })

        // Nothing to move for a variant without a number.
        await products.reduceInventory(product.id, 4, 'Open')
        expect(await variantStock(product)).toEqual({ Gone: 0, Open: null, Small: 3 })
      })

      test('the variant stock field tells the admin that its number always counts', () => {
        const variants = payload.collections.products.config.fields.find((field: any) => field.name === 'variants') as any
        const inventory = variants.fields.find((field: any) => field.name === 'inventory')

        expect(inventory.admin.description).toContain('also when "Track Quantity" is off')
        expect(inventory.admin.description).toContain('Leave empty to follow the product')
      })
    })

    describe('cart and order lines are checked against the product', () => {
      let carol: any
      let variantSeq = 0

      // Base price 100 with 5 in stock. "Large" costs more and is sold out; "Small" has
      // the product's price and its own stock. A line that names neither must not be
      // sold at 100 from the product's 5.
      const createVariantProduct = async (extra: Record<string, unknown> = {}) =>
        await payload.create({
          collection: 'products',
          data: {
            inventory: { quantity: 5, trackQuantity: true },
            price: 100,
            status: 'active',
            title: `Line Check ${run} ${(variantSeq += 1)}`,
            variants: [
              { name: 'Large', inventory: 0, price: 150 },
              { name: 'Small', inventory: 3 },
            ],
            ...extra,
          },
        })

      const stockOf = async (product: { id: number | string }) => {
        const stored = await payload.findByID({ id: product.id, collection: 'products', depth: 0 })
        return {
          quantity: stored.inventory?.quantity,
          ...Object.fromEntries((stored.variants || []).map((variant: any) => [variant.name, variant.inventory])),
        }
      }

      const ordersContaining = async (product: { id: number | string }) =>
        (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } }))
          .totalDocs

      /** A cart of its own for every test, so one test's lines never reach another. */
      const sessionOf = (name: string) => `line-check-${name}-${run}`

      const unknownNames = ['large', 'Large ', ' Large', 'XXL-does-not-exist']

      beforeAll(async () => {
        carol = await payload.create({
          collection: 'users',
          data: { email: `carol-${run}@example.com`, password, role: 'customer' },
        })
      })

      // Left to the database, a line for the id of no product fails on Postgres and SQLite
      // with a broken reference after the stored lines were replaced, and is stored on MongoDB.
      test('a cart line for a product that does not exist is refused, and the cart keeps its lines', async () => {
        const ecommerce = getEcommerce(payload)
        const sessionId = sessionOf('missing-product')
        const staying = await createVariantProduct()
        const gone = await createVariantProduct()
        await payload.delete({ id: gone.id, collection: 'products' })
        allowLinesWithoutVariant(payload)
        const cart = await ecommerce.cart.addToCart({ productId: staying.id, quantity: 1, sessionId })

        const refused = await ecommerce.cart
          .addToCart({ productId: gone.id, quantity: 1, sessionId })
          .catch((thrown) => thrown)
        expect(refused).toBeInstanceOf(OrderRejectedError)
        expect(getOrderRejection(refused)).toEqual({ type: 'line', reason: 'product_unavailable', product: gone.id })

        const stored = await ecommerce.cart.getCart(undefined, sessionId)
        expect(stored?.id).toBe(cart.id)
        expect(stored?.items).toHaveLength(1)
        expect(getRelationshipId(stored?.items[0].product)).toBe(staying.id)

        // A first line for such a product creates no cart either.
        const emptySession = sessionOf('missing-product-new')
        const first = await ecommerce.cart
          .addToCart({ productId: gone.id, quantity: 1, sessionId: emptySession })
          .catch((thrown) => thrown)
        expect(getOrderRejection(first)).toMatchObject({ reason: 'product_unavailable' })
        expect(await ecommerce.cart.getCart(undefined, emptySession)).toBeNull()
      })

      // Only MongoDB keeps a cart line whose product was deleted: Postgres and SQLite
      // clear the reference when the product goes.
      test.runIf(usesMongoDB)('createOrderFromCart rejects a cart whose product was deleted after it was added', async () => {
        const ecommerce = getEcommerce(payload)
        const sessionId = sessionOf('deleted-product')
        const product = await createVariantProduct()
        const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
        await payload.delete({ id: product.id, collection: 'products' })

        const rejection = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .catch((thrown) => thrown)
        expect(getOrderRejection(rejection)).toEqual({
          type: 'line',
          reason: 'product_unavailable',
          product: product.id,
        })
        // The rejection gave the cart back.
        expect((await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).checkoutClaimedAt ?? null).toBeNull()
      })

      test('a customer cannot save a cart line over REST with a variant name the product does not have', async () => {
        const product = await createVariantProduct()

        for (const variant of unknownNames) {
          const created = await rest('POST', 'carts', {
            body: { items: [{ product: product.id, quantity: 1, variant }], user: carol.id },
            user: carol,
          })
          expect(created.status, variant).toBe(400)
          expect(created.json.errors[0].name).toBe('ValidationError')
          expect(getOrderRejection(created.json.errors[0]), variant).toEqual({
            type: 'line',
            reason: 'unknown_variant',
            product: product.id,
            variant,
          })
        }
        expect((await payload.count({ collection: 'carts', where: { user: { equals: carol.id } } })).totalDocs).toBe(0)

        allowLinesWithoutVariant(payload)
        // The exact name is accepted and priced as that variant; so is no variant at all.
        const cart = await rest('POST', 'carts', {
          body: {
            items: [
              { product: product.id, quantity: 1, variant: 'Large' },
              { product: product.id, quantity: 1 },
            ],
            user: carol.id,
          },
          user: carol,
        })
        expect(cart.status).toBe(201)
        expect(cart.json.doc.subtotal).toBe(250)

        // Adding a line to the cart that exists is refused the same way and changes nothing.
        for (const variant of unknownNames) {
          const patched = await rest('PATCH', `carts/${cart.json.doc.id}`, {
            body: {
              items: [
                { product: product.id, quantity: 1, variant: 'Large' },
                { product: product.id, quantity: 1 },
                { product: product.id, quantity: 1, variant },
              ],
            },
            user: carol,
          })
          expect(patched.status, variant).toBe(400)
          expect(getOrderRejection(patched.json.errors[0]), variant).toMatchObject({ reason: 'unknown_variant' })
        }
        const stored = await payload.findByID({ id: cart.json.doc.id, collection: 'carts', depth: 0 })
        expect(stored.items).toHaveLength(2)
        expect(stored.subtotal).toBe(250)
      })

      test('addToCart refuses a variant name the product does not have', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createVariantProduct()
        const sessionId = sessionOf('helper-variant')

        for (const variant of unknownNames) {
          const rejection = await ecommerce.cart
            .addToCart({ productId: product.id, quantity: 1, sessionId, variant })
            .catch((thrown) => thrown)
          expect(rejection, variant).toBeInstanceOf(OrderRejectedError)
          expect(rejection.message).toBe(`"${product.title}" has no variant "${variant}"`)
          expect(getOrderRejection(rejection)).toEqual({
            type: 'line',
            reason: 'unknown_variant',
            product: product.id,
            variant,
          })
        }
        expect(await ecommerce.cart.getCart(undefined, sessionId)).toBeNull()

        // The same goes for a second line in a cart that already exists.
        const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
        await expect(
          ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'small' }),
        ).rejects.toThrow('has no variant "small"')
        expect((await ecommerce.cart.getCart(undefined, sessionId))?.items).toHaveLength(1)
        expect(cart.subtotal).toBe(100)
      })

      test('a line that names a variant of a product without variants is refused', async () => {
        const ecommerce = getEcommerce(payload)
        const plain = await createVariantProduct({ variants: [] })

        const viaRest = await rest('POST', 'carts', {
          body: { items: [{ product: plain.id, quantity: 1, variant: 'Large' }], user: carol.id },
          user: carol,
        })
        expect(viaRest.status).toBe(400)
        expect(getOrderRejection(viaRest.json.errors[0])).toEqual({
          type: 'line',
          reason: 'unknown_variant',
          product: plain.id,
          variant: 'Large',
        })

        await expect(
          ecommerce.cart.addToCart({ productId: plain.id, quantity: 1, sessionId: sessionOf('plain'), variant: 'Large' }),
        ).rejects.toThrow('has no variant "Large"')

        // An empty variant is no variant, as it is when cart lines are compared.
        const cart = await payload.create({
          collection: 'carts',
          data: {
            items: [{ product: plain.id, quantity: 2, variant: '' }],
            sessionId: sessionOf('plain-empty'),
          },
        })
        expect(cart.subtotal).toBe(200)
      })

      test('an order is refused for a variant name the product does not have and takes no stock', async () => {
        const product = await createVariantProduct()
        const before = await stockOf(product)
        const orderBody = (variant: string) => ({
          items: [{ price: 100, product: product.id, quantity: 1, total: 100, variant }],
          shippingAddress: address,
          subtotal: 100,
        })

        for (const variant of unknownNames) {
          const rejection = await payload
            .create({ collection: 'orders', data: orderBody(variant) })
            .catch((thrown) => thrown)
          expect(rejection, variant).toBeInstanceOf(OrderRejectedError)
          expect(getOrderRejection(rejection)).toEqual({
            type: 'line',
            reason: 'unknown_variant',
            product: product.id,
            variant,
          })

          const viaRest = await rest('POST', 'orders', { body: orderBody(variant), user: admin })
          expect(viaRest.status, variant).toBe(400)
          expect(getOrderRejection(viaRest.json.errors[0])).toMatchObject({ reason: 'unknown_variant', variant })
        }

        // An order that is created as cancelled holds no stock, and is checked all the same.
        await expect(
          payload.create({ collection: 'orders', data: { ...orderBody('large'), status: 'cancelled' } }),
        ).rejects.toThrow('has no variant "large"')

        expect(await ordersContaining(product)).toBe(0)
        expect(await stockOf(product)).toEqual(before)

        // The real names still work: "Large" is sold out, "Small" takes its own stock.
        await expect(payload.create({ collection: 'orders', data: orderBody('Large') })).rejects.toThrow(
          'Not enough stock',
        )
        await payload.create({ collection: 'orders', data: orderBody('Small') })
        expect(await stockOf(product)).toEqual({ ...before, Small: 2 })
      })

      test('a customer cannot put a draft or archived product in a cart', async () => {
        const ecommerce = getEcommerce(payload)

        for (const status of ['draft', 'archived']) {
          const hidden = await createVariantProduct({ price: 77725, status, variants: [] })

          const created = await rest('POST', 'carts', {
            body: { items: [{ product: hidden.id, quantity: 1 }], user: carol.id },
            user: carol,
          })
          expect(created.status, status).toBe(400)
          expect(getOrderRejection(created.json.errors[0]), status).toEqual({
            type: 'line',
            reason: 'product_unavailable',
            product: hidden.id,
          })
          // Neither the price nor the title of a product the customer cannot read leaks. The
          // price has a fraction so that it cannot occur by chance in a generated id, which
          // the body does contain (a MongoDB ObjectId is hexadecimal and has no dot).
          expect(JSON.stringify(created.json)).not.toContain('77725')
          expect(JSON.stringify(created.json)).not.toContain(hidden.title)

          const patched = await rest('PATCH', `carts/${aliceCart.id}`, {
            body: { items: [{ product: hidden.id, quantity: 1 }] },
            user: alice,
          })
          expect(patched.status, status).toBe(400)
          expect(JSON.stringify(patched.json)).not.toContain('77725')

          const rejection = await ecommerce.cart
            .addToCart({ productId: hidden.id, quantity: 1, sessionId: sessionOf(`hidden-${status}`) })
            .catch((thrown) => thrown)
          expect(rejection.message).toBe(`Product ${hidden.id} is not available`)
          expect(getOrderRejection(rejection)).toEqual({
            type: 'line',
            reason: 'product_unavailable',
            product: hidden.id,
          })
          expect(await ecommerce.cart.getCart(undefined, sessionOf(`hidden-${status}`))).toBeNull()
        }
      })

      test('a cart that holds a product which is no longer active stays usable and is refused at checkout', async () => {
        const ecommerce = getEcommerce(payload)
        const withdrawn = await createVariantProduct()
        const staying = await createVariantProduct()
        const sessionId = sessionOf('withdrawn')

        await ecommerce.cart.addToCart({ productId: withdrawn.id, quantity: 1, sessionId, variant: 'Small' })
        let cart = await ecommerce.cart.addToCart({ productId: staying.id, quantity: 1, sessionId, variant: 'Small' })
        await payload.update({ id: withdrawn.id, collection: 'products', data: { status: 'archived' } })
        const before = await stockOf(withdrawn)

        const rejection = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .catch((thrown) => thrown)
        expect(rejection).toBeInstanceOf(OrderRejectedError)
        expect(rejection.message).toBe(`Product ${withdrawn.id} is not available`)
        expect(getOrderRejection(rejection)).toEqual({
          type: 'line',
          reason: 'product_unavailable',
          product: withdrawn.id,
        })
        expect(await ordersContaining(withdrawn)).toBe(0)
        expect(await ordersContaining(staying)).toBe(0)
        expect(await stockOf(withdrawn)).toEqual(before)
        expect((await ecommerce.cart.getCart(undefined, sessionId))?.items).toHaveLength(2)

        // The line that was saved while the product was for sale does not block the cart:
        // other lines can be changed, and removing it makes the cart orderable again.
        cart = await ecommerce.cart.updateCartItem({
          cartId: cart.id,
          productId: staying.id,
          quantity: 2,
          variant: 'Small',
        })
        expect(cart.items).toHaveLength(2)
        // But it cannot be added again once it is gone, nor as another line.
        await expect(
          ecommerce.cart.addToCart({ productId: withdrawn.id, quantity: 1, sessionId }),
        ).rejects.toThrow(`Product ${withdrawn.id} is not available`)

        cart = await ecommerce.cart.removeFromCart({ cartId: cart.id, productId: withdrawn.id, variant: 'Small' })
        const order = await ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { shippingAddress: address },
        })
        expect(order.items).toHaveLength(1)
        expect(order.subtotal).toBe(200)
      })

      test('a cart line whose variant was renamed on the product afterwards is refused at checkout', async () => {
        const ecommerce = getEcommerce(payload)
        const product = await createVariantProduct()
        const sessionId = sessionOf('renamed')

        let cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
        expect(cart.subtotal).toBe(150)
        await payload.update({
          id: product.id,
          collection: 'products',
          data: { variants: [{ name: 'Extra Large', inventory: 0, price: 150 }, { name: 'Small', inventory: 3 }] },
        })

        // The stored line is left alone when the cart is saved for another reason.
        cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
        expect(cart.items).toHaveLength(2)

        const rejection = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .catch((thrown) => thrown)
        expect(getOrderRejection(rejection)).toEqual({
          type: 'line',
          reason: 'unknown_variant',
          product: product.id,
          variant: 'Large',
        })
        expect(await ordersContaining(product)).toBe(0)
        expect(await stockOf(product)).toEqual({ quantity: 5, 'Extra Large': 0, Small: 3 })
      })

      test('an order whose variant was renamed on the product afterwards can still be updated and cancelled', async () => {
        const product = await createVariantProduct()
        const order = await payload.create({
          collection: 'orders',
          data: {
            items: [{ price: 100, product: product.id, quantity: 1, total: 100, variant: 'Small' }],
            shippingAddress: address,
            subtotal: 100,
          },
        })
        await payload.update({
          id: product.id,
          collection: 'products',
          data: { variants: [{ name: 'S', inventory: 2 }] },
        })

        const shipped = await payload.update({ id: order.id, collection: 'orders', data: { status: 'shipped' } })
        expect(shipped.status).toBe('shipped')
        const cancelled = await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })
        expect(cancelled).toMatchObject({ inventoryReduced: false, status: 'cancelled' })
      })

      describe('a product that has variants is ordered as one of them', () => {
        /** What a refusal and a cart tell about the variants of `createVariantProduct`. */
        const variantChoices = [
          { name: 'Large', available: false, maxQuantity: 0, price: 150 },
          { name: 'Small', available: true, maxQuantity: 3, price: 100 },
        ]
        const variantRequired = (product: { id: number | string }) => ({
          type: 'line',
          reason: 'variant_required',
          product: product.id,
          variantChoices,
        })

        /** The cart of a guest that holds two units of `product` without a variant. */
        const storeLineWithoutVariant = async (product: { id: number | string }, sessionId: string) =>
          await withLinesWithoutVariant(payload, () =>
            payload.create({
              collection: 'carts',
              data: { items: [{ product: product.id, quantity: 2 }], sessionId },
              depth: 0,
            }),
          )

        test('addToCart refuses a line without a variant and names the variants to choose from', async () => {
          const ecommerce = getEcommerce(payload)
          const product = await createVariantProduct()
          const sessionId = sessionOf('variant-required-add')

          for (const variant of [undefined, null, '']) {
            const refused = await ecommerce.cart
              .addToCart({ productId: product.id, quantity: 1, sessionId, variant: variant as string | undefined })
              .catch((thrown) => thrown)
            expect(refused, String(variant)).toBeInstanceOf(OrderRejectedError)
            expect(refused.message).toBe(`"${product.title}" has variants and the line names none`)
            expect(getOrderRejection(refused)).toEqual(variantRequired(product))
          }
          expect(await ecommerce.cart.getCart(undefined, sessionId)).toBeNull()

          // Adding it to a cart that exists is refused the same way and leaves the cart alone.
          const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
          expect(cart.subtotal).toBe(100)
          const refused = await ecommerce.cart
            .addToCart({ productId: product.id, quantity: 1, sessionId })
            .catch((thrown) => thrown)
          expect(getOrderRejection(refused)).toEqual(variantRequired(product))
          const stored = await ecommerce.cart.getCart(undefined, sessionId)
          expect(stored?.items.map((line: any) => [line.variant?.name, line.quantity])).toEqual([['Small', 1]])

          // A product without variants is the only thing a line without one can be.
          const plain = await createVariantProduct({ variants: [] })
          const withPlain = await ecommerce.cart.addToCart({ productId: plain.id, quantity: 1, sessionId })
          expect(withPlain.items).toHaveLength(2)
          expect(withPlain.items[1]).toMatchObject({ availability: 'available', unitPrice: 100 })
          expect(withPlain.items[1]).not.toHaveProperty('variantChoices')
        })

        test('a cart saved directly refuses the line: Local API create and update, and REST', async () => {
          const product = await createVariantProduct()
          const sessionId = sessionOf('variant-required-save')

          const created = await payload
            .create({ collection: 'carts', data: { items: [{ product: product.id, quantity: 1 }], sessionId } })
            .catch((thrown) => thrown)
          expect(created).toBeInstanceOf(OrderRejectedError)
          expect(getOrderRejection(created)).toEqual(variantRequired(product))
          expect((await payload.count({ collection: 'carts', where: { sessionId: { equals: sessionId } } })).totalDocs).toBe(0)

          const cart = await payload.create({
            collection: 'carts',
            data: { items: [{ product: product.id, quantity: 1, variant: 'Small' }], sessionId },
          })
          const updated = await payload
            .update({
              id: cart.id,
              collection: 'carts',
              data: {
                items: [
                  { product: product.id, quantity: 1, variant: 'Small' },
                  { product: product.id, quantity: 1 },
                ],
              },
            })
            .catch((thrown) => thrown)
          expect(getOrderRejection(updated)).toEqual(variantRequired(product))
          const stored = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
          expect(stored.items).toHaveLength(1)
          expect(stored.subtotal).toBe(100)

          const cartsOfCarol = async () =>
            (await payload.count({ collection: 'carts', where: { user: { equals: carol.id } } })).totalDocs
          const before = await cartsOfCarol()
          const viaRest = await rest('POST', 'carts', {
            body: { items: [{ product: product.id, quantity: 1 }], user: carol.id },
            user: carol,
          })
          expect(viaRest.status).toBe(400)
          expect(getOrderRejection(viaRest.json.errors[0])).toEqual(variantRequired(product))
          expect(await cartsOfCarol()).toBe(before)
        })

        test('a line stored without a variant stays in the cart, marked variant_required with the choices', async () => {
          const ecommerce = getEcommerce(payload)
          const product = await createVariantProduct()
          const sessionId = sessionOf('variant-required-stored')
          const stored = await storeLineWithoutVariant(product, sessionId)
          expect(stored.subtotal).toBe(200)

          const cart = await ecommerce.cart.getCart(undefined, sessionId)
          expect(cart).toEqual({
            id: stored.id,
            items: [
              {
                id: expect.any(String),
                availability: 'variant_required',
                maxQuantity: 0,
                product: {
                  id: product.id,
                  available: true,
                  categories: [],
                  maxQuantity: 5,
                  price: 100,
                  slug: expect.any(String),
                  title: product.title,
                },
                quantity: 2,
                total: 0,
                unitPrice: 0,
                variantChoices,
              },
            ],
            subtotal: 0,
          })

          // The lookup UPGRADING.md gives for finding these carts after an upgrade.
          const plain = await createVariantProduct({ variants: [] })
          const withVariants = await payload.find({
            collection: 'products',
            depth: 0,
            pagination: false,
            where: { 'variants.name': { exists: true } },
          })
          const productIds = withVariants.docs.map((doc) => doc.id)
          expect(productIds).toContain(product.id)
          const candidates = await payload.find({
            collection: 'carts',
            depth: 0,
            pagination: false,
            where: { 'items.product': { in: productIds } },
          })
          const affected = candidates.docs.filter((doc) =>
            (doc.items ?? []).some((line: any) => !line.variant && productIds.some((id) => String(id) === String(line.product))),
          )
          expect(affected.map((doc) => doc.id)).toContain(stored.id)
          // A product without variants is not among them.
          expect(productIds).not.toContain(plain.id)

          // The rest of the cart still takes changes, and the line is not dropped by them.
          const withSmall = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
          expect(withSmall.items.map((line: any) => line.availability)).toEqual(['variant_required', 'available'])
          expect(withSmall.subtotal).toBe(100)
          // The line without a variant takes nothing from the stock number the other lines share.
          expect(withSmall.items[1].maxQuantity).toBe(3)

          // The line itself cannot grow or change: it can only be removed.
          for (const change of [
            () => ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId }),
            () => ecommerce.cart.updateCartItem({ cartId: stored.id, productId: product.id, quantity: 1 }),
          ]) {
            expect(getOrderRejection(await change().catch((thrown) => thrown))).toEqual(variantRequired(product))
          }
          const unchanged = await payload.findByID({ id: stored.id, collection: 'carts', depth: 0 })
          expect(unchanged.items.map((line: any) => [line.variant ?? null, line.quantity])).toEqual([
            [null, 2],
            ['Small', 1],
          ])

          const removed = await ecommerce.cart.removeFromCart({ cartId: stored.id, productId: product.id })
          expect(removed.items.map((line: any) => line.availability)).toEqual(['available'])
        })

        test('createOrderFromCart refuses a cart that holds such a line, and orders it once the line is removed', async () => {
          const ecommerce = getEcommerce(payload)
          const product = await createVariantProduct()
          const sessionId = sessionOf('variant-required-checkout')
          const cart = await storeLineWithoutVariant(product, sessionId)
          await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })

          const refused = await ecommerce.orders
            .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
            .catch((thrown) => thrown)
          expect(refused).toBeInstanceOf(OrderRejectedError)
          expect(refused.message).toBe(`"${product.title}" has variants and the line names none`)
          expect(getOrderRejection(refused)).toEqual(variantRequired(product))
          expect(await ordersContaining(product)).toBe(0)
          expect(await stockOf(product)).toEqual({ quantity: 5, Large: 0, Small: 3 })

          // The refusal released the cart, so the customer can take the line out with
          // quantity 0 and check out what is left.
          await ecommerce.cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 0 })
          const order = await ecommerce.orders.createOrderFromCart({
            cartId: cart.id,
            orderData: { shippingAddress: address },
          })
          expect(order.items).toHaveLength(1)
          expect(order.items[0]).toMatchObject({ price: 100, quantity: 1, variant: 'Small' })
          expect(await stockOf(product)).toEqual({ quantity: 5, Large: 0, Small: 2 })
        })

        test('an order created directly refuses the line, and tells nothing of a product that is not for sale', async () => {
          const product = await createVariantProduct()
          const orderFor = (target: { id: number | string }, variant?: string) => ({
            items: [{ price: 100, product: target.id, quantity: 1, total: 100, ...(variant ? { variant } : {}) }],
            shippingAddress: address,
            subtotal: 100,
          })

          const refused = await payload.create({ collection: 'orders', data: orderFor(product) }).catch((thrown) => thrown)
          expect(refused).toBeInstanceOf(OrderRejectedError)
          expect(getOrderRejection(refused)).toEqual(variantRequired(product))
          expect(await ordersContaining(product)).toBe(0)
          expect(await stockOf(product)).toEqual({ quantity: 5, Large: 0, Small: 3 })

          const order = await payload.create({ collection: 'orders', data: orderFor(product, 'Small') })
          expect(order.items[0].variant).toBe('Small')

          // A direct create is the one place a line for a draft gets this far.
          const draft = await createVariantProduct({ status: 'draft' })
          const refusedDraft = await payload
            .create({ collection: 'orders', data: orderFor(draft) })
            .catch((thrown) => thrown)
          expect(refusedDraft.message).toBe(`Product ${draft.id} has variants and the line names none`)
          expect(getOrderRejection(refusedDraft)).toEqual({
            type: 'line',
            reason: 'variant_required',
            product: draft.id,
            variantChoices: [],
          })
        })

        test('with allowLinesWithoutVariant the line is the product itself, in the cart and in the order', async () => {
          const ecommerce = getEcommerce(payload)
          const product = await createVariantProduct()
          const sessionId = sessionOf('variant-required-allowed')
          const stored = await storeLineWithoutVariant(product, sessionId)

          expect((await ecommerce.cart.getCart(undefined, sessionId))?.items[0].availability).toBe('variant_required')

          allowLinesWithoutVariant(payload)
          const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId })
          expect(cart.items).toHaveLength(1)
          expect(cart.items[0]).toMatchObject({ availability: 'available', maxQuantity: 5, quantity: 3, total: 300, unitPrice: 100 })
          expect(cart.items[0]).not.toHaveProperty('variantChoices')

          const order = await ecommerce.orders.createOrderFromCart({
            cartId: stored.id,
            orderData: { shippingAddress: address },
          })
          expect(order.subtotal).toBe(300)
          expect(await stockOf(product)).toEqual({ quantity: 2, Large: 0, Small: 3 })
        })
      })
    })
  })

  describe('the highest quantity a cart line can be ordered in (maxQuantity)', () => {
    const run = `${Date.now()}-${randomInt(1e6)}`
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }
    let seq = 0

    const createProduct = async (data: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Max Quantity ${run} ${(seq += 1)}`, ...data } as any,
      })

    const newSession = () => `max-quantity-${run}-${(seq += 1)}`

    /** Orders the cart and returns the order, or the rejection when it was refused. */
    const checkout = async (cartId: number | string) => {
      const result = await getEcommerce(payload)
        .orders.createOrderFromCart({ cartId, orderData: { shippingAddress: address } })
        .catch((thrown) => thrown)

      return { order: result instanceof Error ? undefined : result, rejection: getOrderRejection(result) }
    }

    /** The plugin's helpers on the test database, as a shop with another `maxQuantityCap` has them. */
    const withCap = (maxQuantityCap: false | number) =>
      getEcommerce(
        Object.create(payload, {
          config: {
            value: {
              ...payload.config,
              custom: {
                ...payload.config.custom,
                [ECOMMERCE_CUSTOM_KEY]: { ...payload.config.custom?.[ECOMMERCE_CUSTOM_KEY], maxQuantityCap },
              },
            },
          },
        }) as Payload,
      )

    test('stock below the cap is the maximum: that many can be ordered and one more is refused', async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct({ inventory: { quantity: 3, trackQuantity: true } })

      const sessionId = newSession()
      let cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(cart.items[0]).toMatchObject({ availability: 'available', maxQuantity: 3, product: { maxQuantity: 3 } })

      // The line's own quantity does not lower its maximum.
      cart = await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: cart.items[0].maxQuantity! })
      expect(cart.items[0]).toMatchObject({ availability: 'available', maxQuantity: 3, quantity: 3 })

      // One more than the maximum is what the order refuses. The cart itself takes any
      // quantity, as before: maxQuantity is information for the storefront.
      const overSession = newSession()
      const over = await carts.addToCart({ productId: product.id, quantity: 4, sessionId: overSession })
      expect(over.items[0]).toMatchObject({ availability: 'insufficient_stock', maxQuantity: 3, quantity: 4 })
      expect((await checkout(over.id)).rejection).toMatchObject({ type: 'stock', available: 3, requested: 4 })

      expect((await checkout(cart.id)).order).toMatchObject({ items: [{ quantity: 3 }] })
      // Sold out now: nothing can be ordered from the cart that was refused.
      const after = await carts.getCart(undefined, overSession)
      expect(after?.items[0]).toMatchObject({
        availability: 'out_of_stock',
        maxQuantity: 0,
        product: { available: false, maxQuantity: 0 },
      })
    })

    test('stock above the cap and stock that is not tracked both report the cap, which limits no order', async () => {
      const { cart: carts } = getEcommerce(payload)
      expect(DEFAULT_MAX_QUANTITY_CAP).toBe(10)
      const plenty = await createProduct({ inventory: { quantity: 25, trackQuantity: true } })
      const untracked = await createProduct({ inventory: { trackQuantity: false } })
      const exact = await createProduct({ inventory: { quantity: 10, trackQuantity: true } })
      const sessionId = newSession()

      await carts.addToCart({ productId: plenty.id, quantity: 11, sessionId })
      await carts.addToCart({ productId: untracked.id, quantity: 40, sessionId })
      const cart = await carts.addToCart({ productId: exact.id, quantity: 1, sessionId })
      expect(cart.items.map((line) => [line.availability, line.maxQuantity, line.product.maxQuantity])).toEqual([
        ['available', 10, 10],
        ['available', 10, 10],
        ['available', 10, 10],
      ])

      // 11 and 40 units are above the cap and are ordered all the same.
      const { order } = await checkout(cart.id)
      expect(order?.items.map((line: any) => line.quantity)).toEqual([11, 40, 1])
    })

    test("a variant's own number is the maximum of its line, whatever the product tracks", async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct({
        inventory: { trackQuantity: false },
        variants: [{ name: 'Small', inventory: 2 }, { name: 'Gone', inventory: 0 }, { name: 'Open' }],
      })
      const sessionId = newSession()

      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Small' })
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Gone' })
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Open' })
      allowLinesWithoutVariant(payload)
      const cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(cart.items.map((line) => [line.variant?.name, line.maxQuantity, line.variant?.maxQuantity])).toEqual([
        ['Small', 2, 2],
        ['Gone', 0, 0],
        ['Open', 10, 10],
        [undefined, 10, undefined],
      ])
      // The product itself is not tracked, so every line reports the cap for it.
      expect(cart.items.map((line) => line.product.maxQuantity)).toEqual([10, 10, 10, 10])

      const three = await carts.addToCart({ productId: product.id, quantity: 3, sessionId: newSession(), variant: 'Small' })
      expect((await checkout(three.id)).rejection).toMatchObject({ type: 'stock', available: 2, requested: 3, variant: 'Small' })
      const two = await carts.addToCart({ productId: product.id, quantity: 2, sessionId: newSession(), variant: 'Small' })
      expect(two.items[0].maxQuantity).toBe(2)
      expect((await checkout(two.id)).order).toBeDefined()
    })

    test('lines that draw from the same stock number leave each other what the others do not take', async () => {
      const { cart: carts } = getEcommerce(payload)
      // "Boxed" has no number of its own and draws from the product's 5, like the line
      // without a variant. "Signed" has its own 4.
      const product = await createProduct({
        inventory: { quantity: 5, trackQuantity: true },
        variants: [{ name: 'Boxed' }, { name: 'Signed', inventory: 4 }],
      })
      const sessionId = newSession()

      allowLinesWithoutVariant(payload)
      await carts.addToCart({ productId: product.id, quantity: 2, sessionId })
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Boxed' })
      let cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Signed' })
      const maxima = (view: typeof cart) =>
        view.items.map((line) => [line.variant?.name ?? 'none', line.quantity, line.maxQuantity])
      // 5 − 1 Boxed leaves 4 for the plain line, 5 − 2 plain leaves 3 for Boxed.
      expect(maxima(cart)).toEqual([
        ['none', 2, 4],
        ['Boxed', 1, 3],
        ['Signed', 1, 4],
      ])
      // The product and the variant say what an empty cart could order.
      expect(cart.items[1]).toMatchObject({ product: { maxQuantity: 5 }, variant: { maxQuantity: 5 } })

      // One more than the plain line's maximum, and the two lines ask for 6 of the 5.
      cart = await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 5 })
      expect(maxima(cart)).toEqual([
        ['none', 5, 4],
        ['Boxed', 1, 0],
        ['Signed', 1, 4],
      ])
      // Both shared lines ask for more than they can have next to the other one, so neither
      // is available, although each fits in the 5 on its own.
      expect(cart.items.map((line) => line.availability)).toEqual(['insufficient_stock', 'insufficient_stock', 'available'])
      expect((await checkout(cart.id)).rejection).toMatchObject({ type: 'stock', available: 5, requested: 6 })

      // At the maximum of each line the order is accepted.
      cart = await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 4 })
      cart = await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 4, variant: 'Signed' })
      expect(maxima(cart)).toEqual([
        ['none', 4, 4],
        ['Boxed', 1, 1],
        ['Signed', 4, 4],
      ])
      expect(cart.items.map((line) => line.availability)).toEqual(['available', 'available', 'available'])
      const { order } = await checkout(cart.id)
      expect(order?.items.map((line: any) => line.quantity)).toEqual([4, 1, 4])
    })

    test('a line that cannot be ordered reports 0 and takes nothing from the other lines', async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct({
        inventory: { quantity: 4, trackQuantity: true },
        variants: [{ name: 'Old' }],
      })
      const archived = await createProduct({ inventory: { quantity: 4, trackQuantity: true } })
      const sessionId = newSession()

      allowLinesWithoutVariant(payload)
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      await carts.addToCart({ productId: product.id, quantity: 3, sessionId, variant: 'Old' })
      await carts.addToCart({ productId: archived.id, quantity: 1, sessionId })
      await payload.update({ id: product.id, collection: 'products', data: { variants: [{ name: 'New' }] } })
      await payload.update({ id: archived.id, collection: 'products', data: { status: 'archived' } })

      const cart = await carts.getCart(undefined, sessionId)
      expect(cart?.items).toMatchObject([
        // The 3 units of the variant that no longer exists are not counted against this line.
        { availability: 'available', maxQuantity: 4, product: { maxQuantity: 4 } },
        { availability: 'unavailable', maxQuantity: 0, product: { maxQuantity: 4 }, variant: { maxQuantity: 0 } },
        { availability: 'unavailable', maxQuantity: 0, product: { available: false, maxQuantity: 0 } },
      ])
    })

    test('the cap is the maxQuantityCap option, and false leaves the field out', async () => {
      const product = await createProduct({
        inventory: { quantity: 8, trackQuantity: true },
        variants: [{ name: 'Large', inventory: 2 }],
      })
      const archived = await createProduct()
      const sessionId = newSession()
      const { cart: carts } = getEcommerce(payload)
      allowLinesWithoutVariant(payload)
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
      await carts.addToCart({ productId: archived.id, quantity: 1, sessionId })
      await payload.update({ id: archived.id, collection: 'products', data: { status: 'archived' } })

      const numbers = (cart: Awaited<ReturnType<typeof carts.getCart>>) =>
        cart?.items.map((line) => [line.maxQuantity, line.product.maxQuantity, line.variant?.maxQuantity])
      expect(numbers(await carts.getCart(undefined, sessionId))).toEqual([
        [8, 8, undefined],
        [2, 8, 2],
        [0, 0, undefined],
      ])
      expect(numbers(await withCap(5).cart.getCart(undefined, sessionId))).toEqual([
        [5, 5, undefined],
        [2, 5, 2],
        [0, 0, undefined],
      ])

      const without = await withCap(false).cart.getCart(undefined, sessionId)
      expect(without?.items).toHaveLength(3)
      expect(JSON.stringify(without)).not.toContain('maxQuantity')
      for (const line of without?.items ?? []) {
        expect('maxQuantity' in line).toBe(false)
        expect('maxQuantity' in line.product).toBe(false)
      }
    })

    test('the option is checked when the config is built', () => {
      const recorded = (options: Parameters<typeof payloadEcommerce>[0]) =>
        (payloadEcommerce(options)({} as any).custom as any)[ECOMMERCE_CUSTOM_KEY].maxQuantityCap

      expect(recorded({})).toBe(10)
      expect(recorded({ maxQuantityCap: undefined })).toBe(10)
      expect(recorded({ maxQuantityCap: 1 })).toBe(1)
      expect(recorded({ maxQuantityCap: 250 })).toBe(250)
      expect(recorded({ maxQuantityCap: false })).toBe(false)
      expect(recorded({ disabled: true, maxQuantityCap: 3 })).toBe(3)
      expect(recorded({ allowFractionalQuantities: true, maxQuantityCap: 2.5 })).toBe(2.5)

      for (const maxQuantityCap of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '5', true, null]) {
        expect(() => payloadEcommerce({ maxQuantityCap: maxQuantityCap as never })({} as any), String(maxQuantityCap)).toThrow(
          /maxQuantityCap is .* has to be a whole number of at least 1, or false/,
        )
      }
      expect(() =>
        payloadEcommerce({ allowFractionalQuantities: true, maxQuantityCap: 0.0000001 })({} as any),
      ).toThrow(/maxQuantityCap is .* a number above 0 with at most 6 decimals/)
    })

    test('isSameCartLine takes a line of the cart the helpers return', async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct({ variants: [{ name: 'Large' }, { name: 'Small' }] })
      const sessionId = newSession()
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
      allowLinesWithoutVariant(payload)
      const cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      const [large, plain] = cart.items

      expect(isSameCartLine(large, product.id, 'Large')).toBe(true)
      expect(isSameCartLine(large, String(product.id), large.variant?.name)).toBe(true)
      expect(isSameCartLine(large, product.id, 'Small')).toBe(false)
      expect(isSameCartLine(large, product.id)).toBe(false)
      expect(isSameCartLine(plain, product.id)).toBe(true)
      expect(isSameCartLine(plain, product.id, null)).toBe(true)
      expect(isSameCartLine(plain, product.id, 'Large')).toBe(false)
      expect(cart.items.find((line) => isSameCartLine(line, product.id, 'Large'))).toBe(large)

      // The same line as the cart document holds it still matches.
      expect(isSameCartLine({ product: { id: product.id }, variant: 'Large' }, product.id, 'Large')).toBe(true)
      // A variant object without a usable name is a line without a variant.
      expect(isSameCartLine({ product: product.id, variant: {} }, product.id)).toBe(true)
      expect(isSameCartLine({ product: product.id, variant: { name: null } }, product.id, 'Large')).toBe(false)
    })

    test('an order result names the code of its coupon and nothing else of the coupon', async () => {
      const ecommerce = getEcommerce(payload)
      const product = await createProduct({ price: 50 })
      const code = `MAXQ${run.replace(/\D/g, '')}`
      const coupon = await payload.create({
        collection: 'coupons',
        data: {
          code,
          description: 'Internal remark on the max quantity coupon',
          status: 'active',
          type: 'percentage',
          usageLimit: 77,
          value: 10,
        },
      })
      const customer = await payload.create({
        collection: 'users',
        data: { email: `max-quantity-${run}@example.com`, password: 'max-quantity-password', role: 'customer' },
      })

      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, userId: customer.id })
      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        // Entered in lower case; the result has the code as the coupon stores it.
        orderData: { couponCode: code.toLowerCase(), shippingAddress: address },
      })
      expect(order).toMatchObject({ coupon: coupon.id, couponCode: code, discount: 5 })

      const plainCart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, userId: customer.id })
      const plain = await ecommerce.orders.createOrderFromCart({
        cartId: plainCart.id,
        orderData: { shippingAddress: address },
      })
      expect('couponCode' in plain).toBe(false)

      const asCustomer = getEcommerce(payload, { overrideAccess: false, user: { ...customer, collection: 'users' } })
      const token = (await payload.findByID({ id: order.id, collection: 'orders', showHiddenFields: true })).accessToken
      const results = [
        await ecommerce.orders.getOrder(order.id),
        // A customer cannot read the coupons collection and still sees the code of their own order.
        await asCustomer.orders.getOrder(order.id),
        await ecommerce.orders.getOrderByToken({ orderId: order.id, token }),
        await ecommerce.orders.updateOrderStatus({ orderId: order.id, status: 'processing' }),
        (await asCustomer.orders.getUserOrders(customer.id)).docs.find((doc) => doc.id === order.id),
      ]
      for (const result of results) {
        expect(result).toMatchObject({ coupon: coupon.id, couponCode: code })
        const text = JSON.stringify(result)
        expect(text).not.toContain('Internal remark')
        expect(text).not.toContain('usageLimit')
      }
      const listed = (await asCustomer.orders.getUserOrders(customer.id)).docs.find((doc) => doc.id === plain.id)
      expect(listed && 'couponCode' in listed).toBe(false)

      // A coupon that was deleted leaves the order without a code.
      await payload.delete({ id: coupon.id, collection: 'coupons' })
      const afterDelete = await ecommerce.orders.getOrder(order.id)
      expect(afterDelete.couponCode).toBeUndefined()
    })
  })

  describe('a cart line keeps the title of its product', () => {
    const run = `${Date.now()}-${randomInt(1e6)}`
    let seq = 0

    const createProduct = async (data: Record<string, unknown> = {}) =>
      await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Line Title ${run} ${(seq += 1)}`, ...data } as any,
      })
    const newSession = () => `line-title-${run}-${(seq += 1)}`
    const storedTitles = async (cartId: number | string) =>
      ((await payload.findByID({ id: cartId, collection: 'carts', depth: 0 })).items ?? []).map((line: any) => line.title ?? null)

    test('the title is stored when a product is added, kept when the quantity changes, and shown once the product is no longer for sale', async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct({ variants: [{ name: 'Large' }] })
      const sessionId = newSession()

      await carts.addToCart({ productId: product.id, quantity: 1, sessionId, variant: 'Large' })
      allowLinesWithoutVariant(payload)
      let cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(await storedTitles(cart.id)).toEqual([product.title, product.title])
      // A line whose product is for sale shows the product's title, as before.
      expect(cart.items.map((line) => line.product.title)).toEqual([product.title, product.title])

      cart = await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 3, variant: 'Large' })
      expect(await storedTitles(cart.id)).toEqual([product.title, product.title])

      // Archived, and renamed afterwards: the customer never saw the new name.
      await payload.update({
        id: product.id,
        collection: 'products',
        data: { status: 'archived', title: `Withdrawn ${run}` },
      })
      const view = await carts.getCart(undefined, sessionId)
      expect(view?.items).toEqual([
        {
          id: expect.any(String),
          availability: 'unavailable',
          maxQuantity: 0,
          product: { id: product.id, available: false, maxQuantity: 0, title: product.title },
          quantity: 3,
          total: 0,
          unitPrice: 0,
          variant: { name: 'Large', available: false, maxQuantity: 0 },
        },
        {
          id: expect.any(String),
          availability: 'unavailable',
          maxQuantity: 0,
          product: { id: product.id, available: false, maxQuantity: 0, title: product.title },
          quantity: 1,
          total: 0,
          unitPrice: 0,
        },
      ])
      expect(JSON.stringify(view)).not.toContain('Withdrawn')

      // Saving the cart again, here by removing one line, does not take the new name either.
      const left = await carts.removeFromCart({ cartId: cart.id, productId: product.id })
      expect(left.items[0].product).toEqual({ id: product.id, available: false, maxQuantity: 0, title: product.title })
      expect(await storedTitles(cart.id)).toEqual([product.title])
    })

    test('the title comes from the product, whatever a write of the cart says', async () => {
      const product = await createProduct()
      const other = await createProduct()
      const customer = await payload.create({
        collection: 'users',
        data: { email: `line-title-${run}@example.com`, password: 'line-title-password', role: 'customer' },
      })
      const asCustomer = { overrideAccess: false, user: { ...customer, collection: 'users' as const } }

      // A customer creates and changes their own cart through the API with a title of their own.
      const created = await payload.create({
        ...asCustomer,
        collection: 'carts',
        data: { items: [{ product: product.id, quantity: 1, title: 'Free gift' }], user: customer.id } as any,
      })
      expect(await storedTitles(created.id)).toEqual([product.title])

      await payload.update({
        ...asCustomer,
        id: created.id,
        collection: 'carts',
        data: {
          items: [
            { product: product.id, quantity: 2, title: 'Still a free gift' },
            { product: other.id, quantity: 1, title: 'Another one' },
          ],
        } as any,
      })
      expect(await storedTitles(created.id)).toEqual([product.title, other.title])

      // Once the product is no longer for sale the stored title stays as it was: it is
      // not replaced by text from the request, and not by the product's later name.
      await payload.update({ id: product.id, collection: 'products', data: { status: 'archived', title: `Renamed ${run}` } })
      await payload.update({
        ...asCustomer,
        id: created.id,
        collection: 'carts',
        data: {
          items: [
            { product: product.id, quantity: 2, title: 'Made up' },
            { product: other.id, quantity: 1 },
          ],
        } as any,
      })
      expect(await storedTitles(created.id)).toEqual([product.title, other.title])

      // A product that was renamed while it is for sale gives the line its new name at the next save.
      const renamed = await payload.update({ id: other.id, collection: 'products', data: { title: `Line Title New ${run}` } })
      const view = await getEcommerce(payload).cart.updateCartItem({ cartId: created.id, productId: other.id, quantity: 2 })
      expect(await storedTitles(created.id)).toEqual([product.title, renamed.title])
      expect(view.items.map((line) => line.product.title)).toEqual([product.title, renamed.title])
    })

    test('a line stored without a title gets one at the next save while its product is for sale, and stays nameless otherwise', async () => {
      const { cart: carts } = getEcommerce(payload)
      const product = await createProduct()
      const gone = await createProduct()
      const sessionId = newSession()
      await carts.addToCart({ productId: product.id, quantity: 1, sessionId })
      const cart = await carts.addToCart({ productId: gone.id, quantity: 1, sessionId })

      // The lines as a release without the field stored them: written past the hooks.
      const stored = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
      await payload.db.updateOne({
        collection: 'carts',
        data: { items: (stored.items ?? []).map((line: JsonObject) => ({ ...line, title: null })) },
        where: { id: { equals: cart.id } },
      })
      expect(await storedTitles(cart.id)).toEqual([null, null])
      await payload.update({ id: gone.id, collection: 'products', data: { status: 'archived' } })

      const view = await carts.getCart(undefined, sessionId)
      expect(view?.items[1].product).toEqual({ id: gone.id, available: false, maxQuantity: 0 })

      await carts.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 2 })
      expect(await storedTitles(cart.id)).toEqual([product.title, null])
    })
  })

  describe('product helpers', () => {
    const run = `${Date.now()}-${randomInt(1e6)}`
    let category: any
    let shirt: any
    let mug: any
    let draft: any

    beforeAll(async () => {
      category = await payload.create({ collection: 'categories', data: { name: `Helper Category ${run}` } })
      const createProduct = async (data: Record<string, unknown>) =>
        await payload.create({ collection: 'products', data: { status: 'active', ...data } as any })

      shirt = await createProduct({
        categories: [category.id],
        description: 'Soft cotton',
        price: 20,
        sku: `SHIRT-${run}`,
        title: `Helper Shirt ${run}`,
      })
      mug = await createProduct({ price: 8, sku: `MUG-${run}`, title: `Helper Mug ${run}` })
      draft = await createProduct({ price: 20, status: 'draft', title: `Helper Draft ${run}` })
    })

    const titles = (result: { docs: JsonObject[] }): string[] => result.docs.map((doc) => doc.title).sort()

    test('getProducts returns active products, and another status only with allowAnyStatus', async () => {
      const { products } = getEcommerce(payload)

      expect(titles(await products.getProducts({ limit: 100, search: run }))).toEqual([mug.title, shirt.title])
      expect(titles(await products.getProducts({ search: run, status: 'active' }))).toEqual([mug.title, shirt.title])
      expect(titles(await products.getProducts({ allowAnyStatus: true, search: run, status: 'draft' }))).toEqual([
        draft.title,
      ])
      // Without a status the flag changes nothing.
      expect(titles(await products.getProducts({ allowAnyStatus: true, search: run }))).toEqual([
        mug.title,
        shirt.title,
      ])
    })

    test('getProducts sorts by the given field and reads at the given depth', async () => {
      const { products } = getEcommerce(payload)

      const byPrice = await products.getProducts({ search: run, sort: 'price' })
      expect(byPrice.docs.map((doc: any) => doc.title)).toEqual([mug.title, shirt.title])
      const byPriceDescending = await products.getProducts({ search: run, sort: '-price' })
      expect(byPriceDescending.docs.map((doc: any) => doc.title)).toEqual([shirt.title, mug.title])

      // The sort applies before paging, so page 2 of one holds the second product.
      const second = await products.getProducts({ limit: 1, page: 2, search: run, sort: 'price' })
      expect(second.docs.map((doc: any) => doc.title)).toEqual([shirt.title])

      // depth 0 leaves relationships as ids; the default (2) populates them.
      const flat = await products.getProducts({ depth: 0, search: run, sort: '-price' })
      expect(flat.docs[0].categories).toEqual([category.id])
      const populated = await products.getProducts({ search: run, sort: '-price' })
      expect((populated.docs[0].categories as any[])[0]).toMatchObject({ id: category.id })
    })

    // What a listing route does that passes its query string on: `?status=draft`, and
    // `?status=draft&allowAnyStatus=true`, whose values are all text.
    test('getProducts refuses a status other than active that comes without the flag set to true', async () => {
      const { products } = getEcommerce(payload)
      const refusal = 'only returned with allowAnyStatus: true'

      await expect(products.getProducts({ search: run, status: 'draft' } as any)).rejects.toThrow(refusal)
      await expect(products.getProducts({ search: run, status: 'archived' } as any)).rejects.toThrow(refusal)
      for (const flag of ['true', 1, 'on', {}]) {
        await expect(
          products.getProducts({ allowAnyStatus: flag, search: run, status: 'draft' } as any),
        ).rejects.toThrow(refusal)
      }
      // A where clause in place of a status name is refused as well.
      await expect(products.getProducts({ search: run, status: { not_equals: 'active' } } as any)).rejects.toThrow(
        refusal,
      )
    })

    test('getProduct returns an active product, and a draft or archived one only with allowAnyStatus', async () => {
      const { products } = getEcommerce(payload)
      const archived = await payload.create({
        collection: 'products',
        data: { price: 20, status: 'archived', title: `Helper Archived ${run}` },
      })
      const gone = await payload.create({
        collection: 'products',
        data: { price: 20, status: 'active', title: `Helper Gone ${run}` },
      })
      await payload.delete({ id: gone.id, collection: 'products' })
      const failure = async (promise: Promise<unknown>) =>
        await promise.then(
          () => undefined,
          (reason: any) => ({ message: reason.message, name: reason.name, status: reason.status }),
        )

      expect((await products.getProduct(shirt.id)).title).toBe(shirt.title)
      expect((await products.getProduct(String(shirt.id))).title).toBe(shirt.title)

      // A product that is not for sale is answered exactly like one that does not exist,
      // so an id from a URL cannot be used to find out what is being prepared.
      const missing = await failure(products.getProduct(gone.id))
      expect(missing).toMatchObject({ name: 'NotFound', status: 404 })
      expect(await failure(products.getProduct(draft.id))).toEqual(missing)
      expect(await failure(products.getProduct(archived.id))).toEqual(missing)
      expect(await failure(products.getProduct(draft.id, { allowAnyStatus: 'true' } as any))).toEqual(missing)

      expect((await products.getProduct(draft.id, { allowAnyStatus: true })).title).toBe(draft.title)
      expect((await products.getProduct(archived.id, { allowAnyStatus: true })).title).toBe(archived.title)
      expect(await failure(products.getProduct(gone.id, { allowAnyStatus: true }))).toEqual(missing)
    })

    test('getProducts filters by category, price range and search text', async () => {
      const { products } = getEcommerce(payload)

      const inCategory = await products.getProducts({ category: String(category.id) })
      expect(titles(inCategory)).toEqual([shirt.title])
      // Relationships are populated.
      expect(inCategory.docs[0].categories[0].name).toBe(category.name)

      expect(titles(await products.getProducts({ maxPrice: 8, search: run }))).toEqual([mug.title])
      expect(titles(await products.getProducts({ minPrice: 8.01, search: run }))).toEqual([shirt.title])
      expect(titles(await products.getProducts({ maxPrice: 20, minPrice: 8, search: run }))).toEqual([
        mug.title,
        shirt.title,
      ])
      // The search looks in the title, the SKU and the text of the description, whatever
      // the case of the letters.
      expect(titles(await products.getProducts({ search: `MUG-${run}` }))).toEqual([mug.title])
      expect(titles(await products.getProducts({ search: `helper shirt ${run}` }))).toEqual([shirt.title])
      expect(titles(await products.getProducts({ category: category.id, search: 'COTTON' }))).toEqual([shirt.title])
    })

    describe('the plain-text copy of the description', () => {
      // Not `run`: the tests around this block count the products a search for it finds.
      const token = `copy${randomInt(1e9)}`
      const word = `zebrawood${token}`
      /** A description as the admin's editor stores it: a heading, a paragraph with a link, a list. */
      const richDescription = {
        root: {
          type: 'root',
          children: [
            {
              type: 'heading',
              children: [{ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: 'Carving board', version: 1 }],
              direction: 'ltr',
              format: '',
              indent: 0,
              tag: 'h2',
              version: 1,
            },
            {
              type: 'paragraph',
              children: [
                { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: 'Cut from ', version: 1 },
                {
                  type: 'link',
                  children: [{ type: 'text', detail: 0, format: 1, mode: 'normal', style: '', text: word, version: 1 }],
                  direction: 'ltr',
                  fields: { linkType: 'custom', newTab: false, url: 'https://example.com/wood' },
                  format: '',
                  indent: 0,
                  version: 3,
                },
                { type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: '.', version: 1 },
              ],
              direction: 'ltr',
              format: '',
              indent: 0,
              textFormat: 0,
              textStyle: '',
              version: 1,
            },
            {
              type: 'list',
              children: [
                {
                  type: 'listitem',
                  children: [{ type: 'text', detail: 0, format: 0, mode: 'normal', style: '', text: 'Oiled', version: 1 }],
                  direction: 'ltr',
                  format: '',
                  indent: 0,
                  value: 1,
                  version: 1,
                },
              ],
              direction: 'ltr',
              format: '',
              indent: 0,
              listType: 'bullet',
              start: 1,
              tag: 'ul',
              version: 1,
            },
          ],
          direction: 'ltr',
          format: '',
          indent: 0,
          version: 1,
        },
      }
      const boardText = `Carving board Cut from ${word}. Oiled`
      let board: any

      const forgetText = (id: number | string) => forgetDescriptionText(payload, id)

      beforeAll(async () => {
        board = await payload.create({
          collection: 'products',
          data: {
            description: richDescription,
            price: 30,
            status: 'active',
            title: `Carving Board ${token}`,
            variants: [{ name: 'Large', inventory: 2 }],
          } as any,
        })
      })

      test('a save stores the text of the description without its structure', async () => {
        expect(board.descriptionText).toBe(boardText)
        expect((await payload.findByID({ id: board.id, collection: 'products' })).descriptionText).toBe(boardText)
        expect(mug.descriptionText).toBe('')
      })

      test('getProducts finds a product by a word that only its description has', async () => {
        const { products } = getEcommerce(payload)

        expect(titles(await products.getProducts({ search: word }))).toEqual([board.title])
        expect(titles(await products.getProducts({ search: word.toUpperCase() }))).toEqual([board.title])
        expect(titles(await products.getProducts({ search: `cut from ${word}. oiled` }))).toEqual([board.title])
        // The same for a visitor, with the access rules applied.
        const visitor = getEcommerce(payload, { overrideAccess: false }).products
        expect(titles(await visitor.getProducts({ search: word }))).toEqual([board.title])
      })

      test('words of the rich text structure and the URL of a link do not match', async () => {
        const { products } = getEcommerce(payload)
        const found = async (search: string) =>
          titles(await products.getProducts({ limit: 100, search })).filter((title) => title === board.title)

        for (const search of ['paragraph', 'listitem', 'children', 'ltr', 'example.com', '"text"']) {
          expect(await found(search), search).toEqual([])
        }
      })

      test('a value a client sends for the copy is replaced on create and on update', async () => {
        const created = await payload.create({
          collection: 'products',
          data: {
            description: richDescription,
            descriptionText: `forged${token}`,
            price: 1,
            status: 'active',
            title: `Forged ${token}`,
          } as any,
        })
        expect(created.descriptionText).toBe(boardText)

        const updated = await payload.update({
          id: created.id,
          collection: 'products',
          data: { descriptionText: `forged${token}` } as any,
        })
        expect(updated.descriptionText).toBe(boardText)

        const cleared = await payload.update({
          id: created.id,
          collection: 'products',
          data: { description: null, descriptionText: `forged${token}` } as any,
        })
        expect(cleared.descriptionText).toBe('')
        expect(titles(await getEcommerce(payload).products.getProducts({ search: `forged${token}` }))).toEqual([])
        await payload.delete({ id: created.id, collection: 'products' })
      })

      test('a product saved before the copy existed is found by its title, and by its description after its next save', async () => {
        const { products } = getEcommerce(payload)
        await forgetText(board.id)

        expect(titles(await products.getProducts({ search: word }))).toEqual([])
        expect(titles(await products.getProducts({ search: `carving board ${token}` }))).toEqual([board.title])

        // An update that does not name the description.
        await payload.update({ id: board.id, collection: 'products', data: { price: 31 } })
        expect(titles(await products.getProducts({ search: word }))).toEqual([board.title])
      })

      test('backfillProductDescriptionText fills the copy and changes nothing else', async () => {
        const { products } = getEcommerce(payload)
        await forgetText(board.id)
        await forgetText(shirt.id)
        const before = await payload.findByID({ id: board.id, collection: 'products', depth: 0 })
        expect(before.descriptionText ?? null).toBeNull()
        await new Promise((resolve) => setTimeout(resolve, 20))

        const first = await backfillProductDescriptionText(payload, { batchSize: 3 })
        expect(first.updated).toBeGreaterThanOrEqual(2)
        expect(first.checked).toBe((await payload.count({ collection: 'products' })).totalDocs)

        const after = await payload.findByID({ id: board.id, collection: 'products', depth: 0 })
        expect(after).toEqual({
          ...before,
          descriptionText: boardText,
          updatedAt: adapterKeepsUpdatedAt ? before.updatedAt : expect.any(String),
        })
        // The shirt's description is a plain string, as older data can hold.
        expect((await payload.findByID({ id: shirt.id, collection: 'products' })).descriptionText).toBe('Soft cotton')
        expect(titles(await products.getProducts({ search: word }))).toEqual([board.title])

        expect(await backfillProductDescriptionText(payload)).toEqual({ checked: first.checked, updated: 0 })
        await expect(backfillProductDescriptionText(payload, { batchSize: 0 })).rejects.toThrow(/batchSize/)
      })

      test('the demo seed stores the copy', async () => {
        const { docs } = await payload.find({
          collection: 'products',
          limit: 1,
          where: { slug: { equals: 'hooded-sweatshirt' } },
        })

        expect(docs[0].descriptionText).toBe('Comfortable hoodie perfect for casual wear.')
      })
    })

    test('getProducts pages through the results', async () => {
      const { products } = getEcommerce(payload)

      const first = await products.getProducts({ limit: 1, page: 1, search: run })
      const second = await products.getProducts({ limit: 1, page: 2, search: run })

      expect(first.totalDocs).toBe(2)
      expect(first.docs).toHaveLength(1)
      expect(second.docs).toHaveLength(1)
      expect(titles({ docs: [...first.docs, ...second.docs] })).toEqual([mug.title, shirt.title])
    })

    test('a product that does not track its quantity is always available and its stock is left alone', async () => {
      const { products } = getEcommerce(payload)

      expect(await products.checkInventory(mug.id, 1000)).toEqual({ available: true, quantity: Infinity })
      expect((await products.reduceInventory(mug.id, 5)).id).toBe(mug.id)
      expect((await products.restoreInventory(mug.id, 5)).id).toBe(mug.id)
      expect((await products.getProduct(mug.id)).inventory?.quantity ?? 0).toBe(0)
    })

    test('the inventory helpers work on a variant with its own stock and say when stock is short', async () => {
      const { products } = getEcommerce(payload)
      const product = await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 5, trackQuantity: true },
          price: 10,
          status: 'active',
          title: `Helper Variant Stock ${run}`,
          variants: [{ name: 'Small', inventory: 2 }],
        },
      })
      const smallStock = (doc: any) => doc.variants.find((variant: any) => variant.name === 'Small').inventory

      expect(await products.checkInventory(product.id, 3, 'Small')).toEqual({ available: false, quantity: 2 })
      expect(await products.checkInventory(product.id, 3)).toEqual({ available: true, quantity: 5 })

      expect(smallStock(await products.reduceInventory(product.id, 2, 'Small'))).toBe(0)
      await expect(products.reduceInventory(product.id, 1, 'Small')).rejects.toThrow(
        `Not enough stock for "Helper Variant Stock ${run}" (variant "Small"): 1 requested, 0 available`,
      )
      const restored = await products.restoreInventory(product.id, 1, 'Small')
      expect(smallStock(restored)).toBe(1)
      expect(restored.inventory.quantity).toBe(5)
    })

    test('the inventory helpers throw for a product that does not exist', async () => {
      const { products } = getEcommerce(payload)
      const gone = await payload.create({
        collection: 'products',
        data: { price: 1, status: 'active', title: `Helper Deleted ${run}` },
      })
      await payload.delete({ id: gone.id, collection: 'products' })

      await expect(products.checkInventory(gone.id, 1)).rejects.toThrow(`Product not found: ${gone.id}`)
      await expect(products.reduceInventory(gone.id, 1)).rejects.toThrow('Product not found')
      await expect(products.restoreInventory(gone.id, 1)).rejects.toThrow('Product not found')
    })

    describe('checkLine', () => {
      // What addToCart refuses a new line with, as the rejection of its error.
      const addToCartRejection = async (productId: number | string, variant?: string, quantity = 1) =>
        getOrderRejection(
          await getEcommerce(payload)
            .cart.addToCart({ productId, quantity, sessionId: `check-line-${Date.now()}-${randomInt(1e6)}`, variant })
            .then(() => undefined, (caught: unknown) => caught),
        ) ?? null

      const productWithVariants = () =>
        payload.create({
          collection: 'products',
          data: {
            inventory: { quantity: 0, trackQuantity: true },
            price: 10,
            status: 'active',
            title: `Check Line ${run}-${randomInt(1e6)}`,
            variants: [{ name: 'Small', inventory: 3 }],
          },
        })

      test('gives the rejection addToCart gives for a line it refuses, and null for one it takes', async () => {
        const { products } = getEcommerce(payload)
        const product = await productWithVariants()

        const missing = await products.checkLine(product.id)
        expect(missing).toMatchObject({ type: 'line', reason: 'variant_required', product: product.id })
        expect(missing).toEqual(await addToCartRejection(product.id))

        const unknown = await products.checkLine(product.id, 'Large')
        expect(unknown).toEqual({ type: 'line', reason: 'unknown_variant', product: product.id, variant: 'Large' })
        expect(unknown).toEqual(await addToCartRejection(product.id, 'Large'))

        expect(await products.checkLine(product.id, 'Small')).toBeNull()
        expect(await addToCartRejection(product.id, 'Small')).toBeNull()
      })

      test('refuses a product that is not for sale or does not exist', async () => {
        const { products } = getEcommerce(payload)
        const draft = await payload.create({ collection: 'products', data: { price: 1, status: 'draft', title: `Check Line Draft ${run}` } })
        expect(await products.checkLine(draft.id)).toEqual({ type: 'line', reason: 'product_unavailable', product: draft.id })
        expect(await products.checkLine(draft.id)).toEqual(await addToCartRejection(draft.id))

        await payload.delete({ id: draft.id, collection: 'products' })
        expect(await products.checkLine(draft.id)).toEqual({ type: 'line', reason: 'product_unavailable', product: draft.id })
      })

      test('checks a quantity when one is given, and never the stock', async () => {
        const { products } = getEcommerce(payload)
        const product = await productWithVariants()

        expect(await products.checkLine(product.id, 'Small', { quantity: 1.5 })).toEqual(
          await addToCartRejection(product.id, 'Small', 1.5),
        )
        expect(await products.checkLine(product.id, 'Small', { quantity: 1.5 })).toMatchObject({ reason: 'invalid_quantity' })
        expect(await products.checkLine(product.id, 'Small', { quantity: 100 })).toBeNull()
      })

      test('accepts a line without a variant in a shop with allowLinesWithoutVariant', async () => {
        allowLinesWithoutVariant(payload)
        const product = await productWithVariants()

        expect(await getEcommerce(payload).products.checkLine(product.id)).toBeNull()
      })
    })
  })

  describe('coupon and order helpers', () => {
    const run = `${Date.now()}`.slice(-8) + randomInt(1e4)

    test('incrementCouponUsage counts a use up to the limit and decrementCouponUsage never goes below zero', async () => {
      const { coupons } = getEcommerce(payload)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: `HELPERCOUNT${run}`, status: 'active', type: 'fixed', usageLimit: 2, value: 1 },
      })

      // The id as text, as it arrives from a request.
      expect((await coupons.incrementCouponUsage(String(coupon.id))).usageCount).toBe(1)
      expect((await coupons.incrementCouponUsage(coupon.id)).usageCount).toBe(2)
      await expect(coupons.incrementCouponUsage(coupon.id)).rejects.toThrow(
        'Coupon not found or its usage limit is reached',
      )

      expect((await coupons.decrementCouponUsage(coupon.id)).usageCount).toBe(1)
      expect((await coupons.decrementCouponUsage(String(coupon.id))).usageCount).toBe(0)
      expect((await coupons.decrementCouponUsage(coupon.id)).usageCount).toBe(0)
    })

    test('incrementCouponUsage throws for a coupon that does not exist', async () => {
      const { coupons } = getEcommerce(payload)
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: `HELPERGONE${run}`, status: 'active', type: 'fixed', value: 1 },
      })
      await payload.delete({ id: coupon.id, collection: 'coupons' })

      await expect(coupons.incrementCouponUsage(coupon.id)).rejects.toThrow(
        'Coupon not found or its usage limit is reached',
      )
    })

    test('applyCoupon is validateCoupon with positional arguments', async () => {
      const { coupons } = getEcommerce(payload)
      const product = await payload.create({
        collection: 'products',
        data: { price: 40, status: 'active', title: `Helper Apply Product ${run}` },
      })
      await payload.create({
        collection: 'coupons',
        data: {
          appliesToProducts: [product.id],
          code: `HELPERAPPLY${run}`,
          status: 'active',
          type: 'percentage',
          value: 25,
        },
      })

      expect(await coupons.applyCoupon(`helperapply${run}`, 40, undefined, [product.id])).toMatchObject({
        discount: 10,
        valid: true,
      })
      expect(await coupons.applyCoupon(`helperapply${run}`, 40)).toMatchObject({
        reason: 'not_applicable',
        valid: false,
      })
    })

    test('updateOrderStatus stores the tracking number and URL when they are given', async () => {
      const { orders } = getEcommerce(payload)
      const product = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Helper Tracking Product ${run}` },
      })
      const order = await payload.create({
        collection: 'orders',
        data: {
          items: [{ price: 10, product: product.id, quantity: 1, total: 10 }],
          shippingAddress: {
            address1: '1 Main Street',
            city: 'Amsterdam',
            country: 'NL',
            firstName: 'Test',
            lastName: 'Customer',
          },
          subtotal: 10,
        },
      })

      const shipped = await orders.updateOrderStatus({
        orderId: order.id,
        status: 'shipped',
        trackingNumber: '3SABCD123',
        trackingUrl: 'https://carrier.example/3SABCD123',
      })
      expect(shipped).toMatchObject({
        status: 'shipped',
        trackingNumber: '3SABCD123',
        trackingUrl: 'https://carrier.example/3SABCD123',
      })

      // A later status change without tracking details keeps the stored ones.
      const delivered = await orders.updateOrderStatus({ orderId: order.id, status: 'delivered' })
      expect(delivered).toMatchObject({ status: 'delivered', trackingNumber: '3SABCD123' })
    })

    test('createOrderFromCart refuses a cart that does not exist or is empty', async () => {
      const { cart: carts, orders } = getEcommerce(payload)
      const shippingAddress = {
        address1: '1 Main Street',
        city: 'Amsterdam',
        country: 'NL',
        firstName: 'Test',
        lastName: 'Customer',
      }
      const product = await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Helper Empty Cart Product ${run}` },
      })
      const cart = await carts.addToCart({ productId: product.id, quantity: 1, sessionId: `helper-empty-${run}` })
      await carts.clearCart(cart.id)

      await expect(orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress } })).rejects.toThrow(
        'Cart is empty or not found',
      )

      await payload.delete({ id: cart.id, collection: 'carts' })
      await expect(orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress } })).rejects.toThrow(
        'Cart is empty or not found',
      )
    })
  })

  // The demo's route handlers are called the way Next.js calls them, without a browser:
  // the same storefront flow a visitor clicks through, from an empty cart to the page
  // that shows the placed order.
  describe('demo storefront routes', () => {
    const run = `${Date.now()}-${randomInt(1e6)}`
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
      postalCode: '1000 AA',
      state: 'NH',
    }

    /**
     * One visitor's browser: calls the route handlers and keeps the cookies they set, so
     * later calls carry the visitor's cart session the way a browser would send it.
     */
    const createVisitor = () => {
      const cookies = new Map<string, string>()

      const call = async (
        handler: (request: Request) => Promise<Response>,
        body?: unknown,
      ): Promise<{ json: any; setCookie: string[]; status: number }> => {
        const response = await handler(
          new Request('http://localhost:3000/api/demo', {
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: {
              'Content-Type': 'application/json',
              ...(cookies.size > 0
                ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
                : {}),
            },
            method: body === undefined ? 'GET' : 'POST',
          }),
        )

        const setCookie = response.headers.getSetCookie()
        for (const cookie of setCookie) {
          const [pair] = cookie.split(';')
          cookies.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1))
        }

        return { json: await response.json(), setCookie, status: response.status }
      }

      return { call, cookies }
    }

    test('a visitor fills a cart, previews a coupon, checks out and can open the order with its token', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { GET: readCart } = await import('./app/api/cart/me/route.js')
      const { POST: validateCoupon } = await import('./app/api/coupons/validate/route.js')
      const { POST: createOrder } = await import('./app/api/checkout/create-order/route.js')
      const { call, cookies } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 3, trackQuantity: true },
          price: 2500,
          status: 'active',
          title: `Demo Route Product ${run}`,
        },
      })
      await payload.create({
        collection: 'coupons',
        data: {
          code: `DEMOROUTE${run.replace(/\D/g, '')}`,
          description: 'Internal note',
          status: 'active',
          type: 'percentage',
          value: 10,
        },
      })
      const code = `demoroute${run.replace(/\D/g, '')}`

      expect((await call(readCart)).json).toEqual({ items: [], subtotal: 0 })
      expect((await call(addToCart, {})).status).toBe(400)

      const added = await call(addToCart, { productId: product.id, quantity: 2 })
      expect(added.status).toBe(200)
      expect(added.json.cart.subtotal).toBe(5000)
      expect((await call(readCart)).json.subtotal).toBe(5000)

      const preview = await call(validateCoupon, { cartTotal: 5000, code, productIds: [product.id] })
      expect(preview.json).toEqual({
        code: code.toUpperCase(),
        discount: 500,
        freeShipping: false,
        type: 'percentage',
        valid: true,
        value: 10,
      })
      expect((await call(validateCoupon, { cartTotal: 5000 })).status).toBe(400)

      expect((await call(createOrder, { couponCode: code })).status).toBe(400)
      const checkout = await call(createOrder, {
        billingAddress: address,
        couponCode: code,
        shippingAddress: address,
      })
      expect(checkout.status).toBe(200)
      expect((await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity).toBe(1)

      // Shipping is 1000 below a subtotal of 10000, and the dev config taxes 10% of 5000 − 500.
      const order = await payload.findByID({ id: checkout.json.orderId, collection: 'orders' })
      expect(order).toMatchObject({ discount: 500, shipping: 1000, subtotal: 5000, tax: 450, total: 5950 })

      // The browser gets the few values the checkout page uses, not the order document.
      expect(Object.keys(checkout.json).sort()).toEqual([
        'confirmationUrl',
        'orderId',
        'orderNumber',
        'payment',
        'redirectUrl',
        'success',
        'total',
      ])
      expect(checkout.json.total).toBe(5950)
      expect(checkout.json.confirmationUrl).toBe(`/orders/${order.id}/confirmation?token=${order.accessToken}`)

      // The link the customer is sent back to carries the order's access token, and that
      // token is what opens the order on the public confirmation page.
      expect(decodeURIComponent(checkout.json.redirectUrl)).toContain(
        `/orders/${order.id}/confirmation?token=${order.accessToken}`,
      )
      const { orders } = getEcommerce(payload)
      expect((await orders.getOrderByToken({ orderId: String(order.id), token: order.accessToken }))?.id).toBe(order.id)

      // The order history pages show the orders named in the visitor's httpOnly cookie:
      // the checkout adds the new order and its token to it, and to nobody else's.
      const { GUEST_ORDERS_COOKIE, parseGuestOrders } = await import('./lib/guestOrders.js')
      const orderCookie = checkout.setCookie.find((cookie) => cookie.startsWith(`${GUEST_ORDERS_COOKIE}=`))
      expect(orderCookie).toContain('HttpOnly')
      expect(parseGuestOrders(cookies.get(GUEST_ORDERS_COOKIE))).toEqual([
        { id: String(order.id), token: order.accessToken },
      ])
      expect(createVisitor().cookies.has(GUEST_ORDERS_COOKIE)).toBe(false)
      expect(parseGuestOrders(`${order.id}:`)).toEqual([])
    })

    test('the seed stores the product descriptions as Lexical documents, which the admin editor can open', async () => {
      const { docs } = await payload.find({
        collection: 'products',
        limit: 1,
        where: { slug: { equals: 'hooded-sweatshirt' } },
      })

      expect(docs[0].description.root.children[0]).toMatchObject({
        type: 'paragraph',
        children: [{ type: 'text', text: 'Comfortable hoodie perfect for casual wear.' }],
      })
    })

    // The route has no check of its own: the plugin refuses the line, and the route passes
    // the reason on with the variants the storefront can offer.
    test('adding a product that has variants needs a variant, and the cart stays as it was', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { GET: readCart } = await import('./app/api/cart/me/route.js')
      const { call } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: {
          price: 25,
          status: 'active',
          title: `Demo Route Variants ${run}`,
          variants: [{ name: 'Small' }, { name: 'Large', price: 30 }],
        },
      })

      for (const body of [
        { productId: product.id, quantity: 1 },
        { productId: product.id, quantity: 1, variant: '' },
        { productId: product.id, quantity: 1, variant: null },
      ]) {
        const refused = await call(addToCart, body)
        expect(refused.status).toBe(400)
        expect(refused.json).toEqual({
          error: `"Demo Route Variants ${run}" has variants and the line names none`,
          rejection: {
            type: 'line',
            reason: 'variant_required',
            product: product.id,
            variantChoices: [
              { name: 'Small', available: true, maxQuantity: 10, price: 25 },
              { name: 'Large', available: true, maxQuantity: 10, price: 30 },
            ],
          },
        })
      }
      expect((await call(readCart)).json).toEqual({ items: [], subtotal: 0 })

      const added = await call(addToCart, { productId: product.id, quantity: 1, variant: 'Large' })
      expect(added.status).toBe(200)
      expect(added.json.cart.subtotal).toBe(30)
      expect(added.json.cart.items[0].variant.name).toBe('Large')

      // A product without variants is still added without one.
      const plain = await payload.create({
        collection: 'products',
        data: { price: 5, status: 'active', title: `Demo Route No Variants ${run}` },
      })
      expect((await call(addToCart, { productId: plain.id, quantity: 1 })).status).toBe(200)
    })

    test('checkout answers 409 with the cause when the stock ran out after the cart was filled', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { POST: createOrder } = await import('./app/api/checkout/create-order/route.js')
      const { call } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 1, trackQuantity: true },
          price: 25,
          status: 'active',
          title: `Demo Route Last One ${run}`,
        },
      })
      expect((await call(addToCart, { productId: product.id, quantity: 1 })).status).toBe(200)
      // Someone else buys the last one.
      await getEcommerce(payload).products.reduceInventory(product.id, 1)

      const checkout = await call(createOrder, { billingAddress: address, shippingAddress: address })

      expect(checkout.status).toBe(409)
      expect(checkout.json.rejection).toEqual({
        type: 'stock',
        reason: 'out_of_stock',
        product: product.id,
        requested: 1,
        available: 0,
      })
    })

    test('every visitor gets a cart session of their own in an httpOnly cookie', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { GET: readCart } = await import('./app/api/cart/me/route.js')
      const { POST: removeFromCart } = await import('./app/api/cart/remove/route.js')
      const { POST: createOrder } = await import('./app/api/checkout/create-order/route.js')
      const first = createVisitor()
      const second = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: { price: 25, status: 'active', title: `Demo Route Session Product ${run}` },
      })

      // Reading a cart does not start a session; adding to one does.
      expect((await first.call(readCart)).setCookie).toEqual([])
      const added = await first.call(addToCart, { productId: product.id, quantity: 1 })
      expect(added.setCookie).toHaveLength(1)
      expect(added.setCookie[0]).toMatch(
        /^cart-session=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax/,
      )
      const cartsOfSession = async (sessionId: string | undefined) =>
        (await payload.count({ collection: 'carts', where: { sessionId: { equals: sessionId } } })).totalDocs
      expect(await cartsOfSession(first.cookies.get('cart-session'))).toBe(1)

      // The same visitor keeps the session: no second cookie, and the line is added up.
      const again = await first.call(addToCart, { productId: product.id, quantity: 1 })
      expect(again.setCookie).toEqual([])
      expect((await first.call(readCart)).json.subtotal).toBe(50)

      // Another visitor sees nothing of that cart and cannot change it or check it out.
      expect((await second.call(readCart)).json).toEqual({ items: [], subtotal: 0 })
      expect((await second.call(removeFromCart, { productId: product.id })).status).toBe(404)
      expect((await second.call(createOrder, { billingAddress: address, shippingAddress: address })).status).toBe(404)
      await second.call(addToCart, { productId: product.id, quantity: 1 })
      expect(second.cookies.get('cart-session')).not.toBe(first.cookies.get('cart-session'))
      expect((await second.call(readCart)).json.subtotal).toBe(25)
      expect((await first.call(readCart)).json.subtotal).toBe(50)

      // A session id the visitor made up is not used: it could be one that others pick too.
      const guesser = createVisitor()
      guesser.cookies.set('cart-session', 'demo-session')
      const guessed = await guesser.call(addToCart, { productId: product.id, quantity: 1 })
      expect(guessed.setCookie).toHaveLength(1)
      expect(guesser.cookies.get('cart-session')).not.toBe('demo-session')
      expect(await cartsOfSession('demo-session')).toBe(0)
    })

    test('the cart routes send picked fields, not the cart and product documents', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { GET: readCart } = await import('./app/api/cart/me/route.js')
      const { POST: removeFromCart } = await import('./app/api/cart/remove/route.js')
      const { POST: updateCart } = await import('./app/api/cart/update/route.js')
      const { call, cookies } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: {
          barcode: `BARCODE-${run}`,
          compareAtPrice: 40,
          inventory: { lowStockThreshold: 2, quantity: 7, trackQuantity: true },
          price: 25,
          sku: `SECRET-SKU-${run}`,
          status: 'active',
          title: `Demo Route Picked Fields ${run}`,
          variants: [{ name: 'Large', inventory: 3, price: 30, sku: `SECRET-VARIANT-SKU-${run}` }],
        },
      })
      const other = await payload.create({
        collection: 'products',
        data: { price: 5, status: 'active', title: `Demo Route Picked Fields Other ${run}` },
      })
      const line = {
        id: expect.any(String),
        availability: 'available',
        // The Large variant has 3 in stock and the product 7, both below the cap of 10.
        maxQuantity: 3,
        product: {
          id: product.id,
          available: true,
          categories: [],
          maxQuantity: 7,
          price: 25,
          slug: product.slug,
          title: product.title,
        },
        quantity: 2,
        total: 60,
        unitPrice: 30,
        variant: { name: 'Large', available: true, maxQuantity: 3, price: 30 },
      }
      const otherLine = {
        id: expect.any(String),
        availability: 'available',
        // Stock that is not tracked reports the cap.
        maxQuantity: 10,
        product: {
          id: other.id,
          available: true,
          categories: [],
          maxQuantity: 10,
          price: 5,
          slug: other.slug,
          title: other.title,
        },
        quantity: 1,
        total: 5,
        unitPrice: 5,
      }

      const added = await call(addToCart, { productId: product.id, quantity: 2, variant: 'Large' })
      const id = added.json.cart.id
      expect(added.json).toEqual({ cart: { id, items: [line], subtotal: 60 }, success: true })
      await call(addToCart, { productId: other.id, quantity: 1 })

      const responses = [
        await call(readCart),
        await call(updateCart, { productId: product.id, quantity: 3, variant: 'Large' }),
        await call(removeFromCart, { productId: other.id }),
      ]
      expect(responses[0].json).toEqual({ id, items: [line, otherLine], subtotal: 65 })
      expect(responses[1].json).toEqual({
        id,
        items: [{ ...line, quantity: 3, total: 90 }, otherLine],
        subtotal: 95,
      })
      expect(responses[2].json).toEqual({ id, items: [{ ...line, quantity: 3, total: 90 }], subtotal: 90 })

      // Nothing of the product document beyond the picked fields, and not the session id
      // that is the key to the cart. The cart's id is no key: no route takes one.
      const sessionId = cookies.get('cart-session') as string
      const storedCart = (await payload.find({ collection: 'carts', where: { sessionId: { equals: sessionId } } })).docs[0]
      for (const { json } of [added, ...responses]) {
        const text = JSON.stringify(json)
        for (const secret of ['SECRET-', 'BARCODE-', 'inventory', 'variants', 'compareAtPrice', 'status', sessionId]) {
          expect(text).not.toContain(secret)
        }
        expect(Object.keys(json.cart ?? json).sort()).toEqual(['id', 'items', 'subtotal'])
      }
      expect(storedCart.id).toBe(id)
      expect(storedCart.items).toHaveLength(1)

      // A product that was archived while it sat in the cart is one visitors can no
      // longer read: its line stays, marked as unavailable, with the product's id and the
      // title the line kept from when the product was for sale.
      await payload.update({ id: product.id, collection: 'products', data: { status: 'archived' } })
      const afterArchive = await call(readCart)
      expect(afterArchive.json).toEqual({
        id,
        items: [
          {
            id: expect.any(String),
            availability: 'unavailable',
            maxQuantity: 0,
            // The title is the one the cart line stored while the product was for sale.
            product: { id: product.id, available: false, maxQuantity: 0, title: product.title },
            quantity: 3,
            total: 0,
            unitPrice: 0,
            variant: { name: 'Large', available: false, maxQuantity: 0 },
          },
        ],
        subtotal: 0,
      })
    })

    test('a checkout request that is sent twice is answered 409 and creates no second order', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { GET: readCart } = await import('./app/api/cart/me/route.js')
      const { POST: createOrder } = await import('./app/api/checkout/create-order/route.js')
      const { call, cookies } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 5, trackQuantity: true },
          price: 25,
          status: 'active',
          title: `Demo Route Double Submit ${run}`,
        },
      })
      const stock = async () => (await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity
      const body = { billingAddress: address, shippingAddress: address }

      // A visitor with a cart nobody put anything in is told so, not that an order exists.
      expect((await call(createOrder, body)).status).toBe(404)

      await call(addToCart, { productId: product.id, quantity: 2 })
      const cart = (
        await payload.find({ collection: 'carts', where: { sessionId: { equals: cookies.get('cart-session') } } })
      ).docs[0]

      // While another request for the same cart is still making its order.
      await payload.update({ id: cart.id, collection: 'carts', data: { checkoutClaimedAt: new Date().toISOString() } })
      const during = await call(createOrder, body)
      expect(during.status).toBe(409)
      expect(during.json.rejection).toEqual({ type: 'cart', reason: 'checkout_in_progress' })
      expect(await stock()).toBe(5)
      await payload.update({ id: cart.id, collection: 'carts', data: { checkoutClaimedAt: null } })

      expect((await call(createOrder, body)).status).toBe(200)
      expect(await stock()).toBe(3)

      // After that request made the order.
      const after = await call(createOrder, body)
      expect(after.status).toBe(409)
      expect(after.json.rejection).toEqual({ type: 'cart', reason: 'already_ordered' })
      expect(await stock()).toBe(3)
      expect(
        (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } })).totalDocs,
      ).toBe(1)

      // The visitor keeps the cart, now empty, and can fill it again.
      expect((await call(readCart)).json).toEqual({ id: cart.id, items: [], subtotal: 0 })
      expect((await call(addToCart, { productId: product.id, quantity: 1 })).status).toBe(200)
      expect((await call(createOrder, body)).status).toBe(200)
      expect(await stock()).toBe(2)
    })

    test('checkout charges the current price when it changed after the cart was filled', async () => {
      const { POST: addToCart } = await import('./app/api/cart/add/route.js')
      const { POST: createOrder } = await import('./app/api/checkout/create-order/route.js')
      const { call } = createVisitor()

      const product = await payload.create({
        collection: 'products',
        data: { price: 2500, status: 'active', title: `Demo Route Repriced Product ${run}` },
      })
      expect((await call(addToCart, { productId: product.id, quantity: 2 })).status).toBe(200)
      await payload.update({ id: product.id, collection: 'products', data: { price: 6000 } })

      const checkout = await call(createOrder, { billingAddress: address, shippingAddress: address })

      expect(checkout.status).toBe(200)
      // Two units at 6000 cents: free shipping from 10000, and 10% tax.
      const order = await payload.findByID({ id: checkout.json.orderId, collection: 'orders' })
      expect(order).toMatchObject({ shipping: 0, subtotal: 12000, tax: 1200, total: 13200 })
    })
  })

  describe('demo seed', () => {
    test('product pictures are drawn locally, so seeding needs no network', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch')

      try {
        const image = await createPlaceholderImage('Classic <White> T-Shirt & "Co"')
        const metadata = await (await import('sharp')).default(image).metadata()

        expect(metadata).toMatchObject({
          format: 'jpeg',
          height: PLACEHOLDER_IMAGE_HEIGHT,
          width: PLACEHOLDER_IMAGE_WIDTH,
        })
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
      }

      expect(JSON.stringify(productsSeedData)).not.toMatch(/https?:\/\//)
    })

    test('a drawn picture is accepted as an upload, the way the seed stores it', async () => {
      const image = await createPlaceholderImage('Seed Upload Check')
      const media = await payload.create({
        collection: 'media',
        data: { alt: 'Seed Upload Check' },
        file: {
          name: `seed-upload-check-${Date.now()}.jpg`,
          data: image,
          mimetype: 'image/jpeg',
          size: image.length,
        },
      })

      try {
        expect(media).toMatchObject({
          height: PLACEHOLDER_IMAGE_HEIGHT,
          mimeType: 'image/jpeg',
          width: PLACEHOLDER_IMAGE_WIDTH,
        })
      } finally {
        // Deleting the document also removes the file from dev/media.
        await payload.delete({ id: media.id, collection: 'media' })
      }
    })

    test('the seeded variants have the stock of their own that the seed data gives them', async () => {
      const seeded = productsSeedData.find((product) => product.variants?.length)!
      const { docs } = await payload.find({
        collection: 'products',
        where: { slug: { equals: seeded.slug } },
      })

      expect(docs[0].variants.map((variant: any) => variant.inventory)).toEqual(
        seeded.variants!.map((variant) => variant.quantity),
      )
    })
  })

  describe('money rounding', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }

    test('calculateOrderTotal applies the rounding it is given', () => {
      const parts = { discount: 199.5, shipping: 0, subtotal: 1995, tax: 0.2 }

      expect(calculateOrderTotal(parts)).toBe(1795.7)
      expect(calculateOrderTotal(parts, Math.round)).toBe(1796)
      expect(calculateOrderTotal({ discount: 50, subtotal: 10 }, Math.round)).toBe(0)
    })

    test('a percentage discount, tax and total are whole cents, rounded with Math.round', async () => {
      const ecommerce = getEcommerce(payload)
      const code = `ROUND${Date.now()}`
      const product = await payload.create({
        collection: 'products',
        data: { price: 3333, status: 'active', title: `Rounding Product ${code}` },
      })
      await payload.create({
        collection: 'coupons',
        // A percentage stays a percentage and may have decimals.
        data: { code, status: 'active', type: 'percentage', value: 12.5 },
      })

      // 12.5% of 3333 is 416.625 cents.
      expect((await ecommerce.coupons.validateCoupon({ cartTotal: 3333, code })).discount).toBe(417)

      const cart = await ecommerce.cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: `rounding-${code}`,
      })
      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { couponCode: code, shippingAddress: address },
      })

      // The dev config taxes 10% of (3333 − 417) = 291.6 cents.
      expect(order).toMatchObject({ discount: 417, subtotal: 3333, tax: 292, total: 3208 })
      expect(ecommerce.orders.calculateTotal({ discount: 417, subtotal: 3333, tax: 291.6 })).toBe(3208)
    })

    test('a cart subtotal and the line totals of its order are whole cents', async () => {
      const ecommerce = getEcommerce(payload)
      const run = `${Date.now()}-${randomInt(1e6)}`
      const createProduct = async (price: number) =>
        await payload.create({
          collection: 'products',
          data: { price, status: 'active', title: `Cents Product ${price} ${run}` },
        })
      const dime = await createProduct(10)
      const seventy = await createProduct(70)
      const sessionId = `cents-${run}`

      await ecommerce.cart.addToCart({ productId: dime.id, quantity: 3, sessionId })
      await ecommerce.cart.addToCart({ productId: seventy.id, quantity: 1, sessionId })
      const cart = await ecommerce.cart.addToCart({ productId: dime.id, quantity: 1, sessionId })
      expect(cart.subtotal).toBe(110)

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: { shippingAddress: address },
      })
      expect(order.items.map((item: { total: number }) => item.total)).toEqual([40, 70])
      expect(order.subtotal).toBe(110)
    })

    test('every money field refuses an amount with a fraction, naming the field and the unit', async () => {
      const refusal = async (write: Promise<unknown>) => {
        const error: any = await write.then(
          () => null,
          (thrown) => thrown,
        )
        expect(error?.name).toBe('ValidationError')
        return error.data.errors.map((entry: { message: string; path: string }) => [entry.path, entry.message])
      }
      const cents = expect.stringMatching(/has to be a whole number of cents: amounts are stored in cents, so 19\.99 is 1999/)
      const run = `${Date.now()}-${randomInt(1e6)}`

      expect(
        await refusal(
          payload.create({
            collection: 'products',
            data: { compareAtPrice: 24.99, price: 19.99, status: 'active', title: `Decimal ${run}`, variants: [{ name: 'A', price: 1.5 }] },
          }),
        ),
      ).toEqual(expect.arrayContaining([['price', cents], ['compareAtPrice', cents], ['variants.0.price', cents]]))

      const product = await payload.create({ collection: 'products', data: { price: 1999, status: 'active', title: `Cents ${run}` } })
      expect(product.price).toBe(1999)
      expect(await refusal(payload.update({ collection: 'products', data: { price: 19.99 }, id: product.id }))).toEqual([['price', cents]])

      expect(
        await refusal(payload.create({ collection: 'coupons', data: { code: `FIX${run}`, minPurchase: 10.5, type: 'fixed', value: 5.5 } })),
      ).toEqual(expect.arrayContaining([['value', cents], ['minPurchase', cents]]))
      expect(
        await refusal(payload.create({ collection: 'coupons', data: { code: `CAP${run}`, maxDiscount: 0.5, type: 'percentage', value: 10 } })),
      ).toEqual([['maxDiscount', cents]])
      // The value of a percentage coupon is a percentage, not an amount.
      const percentage = await payload.create({ collection: 'coupons', data: { code: `PCT${run}`, type: 'percentage', value: 7.5 } })
      expect(percentage.value).toBe(7.5)

      expect(
        await refusal(
          payload.create({
            collection: 'orders',
            data: {
              discount: 0.5,
              items: [{ price: 19.99, product: product.id, quantity: 1, total: 19.99 }],
              shipping: 4.95,
              shippingAddress: address,
              subtotal: 19.99,
            },
          }),
        ),
      ).toEqual(
        expect.arrayContaining([
          ['items.0.price', cents],
          ['items.0.total', cents],
          ['subtotal', cents],
          ['shipping', cents],
          ['discount', cents],
        ]),
      )
    })

    test('a roundMoney option that returns a fraction is refused when it is used', () => {
      const config = payloadEcommerce({ roundMoney: roundToTwoDecimals })(partialConfig({ collections: [] }))
      const roundMoney = (config.custom?.[ECOMMERCE_CUSTOM_KEY] as { roundMoney: (amount: number) => number }).roundMoney
      expect(() => roundMoney(1.234)).toThrow(/roundMoney option returned 1\.23 for 1\.234.*integer cents/)
      expect(roundMoney(2)).toBe(2)

      const halfEven = (amount: number) => (Math.abs(amount % 1) === 0.5 ? 2 * Math.round(amount / 2) : Math.round(amount))
      const custom = payloadEcommerce({ roundMoney: halfEven })(partialConfig({ collections: [] }))
      expect((custom.custom?.[ECOMMERCE_CUSTOM_KEY] as { roundMoney: (amount: number) => number }).roundMoney(2.5)).toBe(2)
    })
  })

  describe('ids that arrive as text', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }

    test('toDocumentId converts to the id type of the collection', () => {
      if (usesMongoDB) {
        expect(toDocumentId(payload, 'products', 12)).toBe('12')
        expect(toDocumentId(payload, 'products', '6650f0c0a1b2c3d4e5f60718')).toBe('6650f0c0a1b2c3d4e5f60718')
      } else {
        expect(toDocumentId(payload, 'products', '12')).toBe(12)
        expect(toDocumentId(payload, 'products', 12)).toBe(12)
        // Not a numeric id: left alone, for Payload to reject.
        expect(toDocumentId(payload, 'products', '12abc')).toBe('12abc')
        expect(toDocumentId(payload, 'products', '1.5')).toBe('1.5')
      }
      expect(toDocumentId(payload, 'products', undefined)).toBeUndefined()
      expect(toDocumentId(payload, 'products', null)).toBeNull()
    })

    // On SQLite and Postgres every id below is a numeric string such as '12', the form in
    // which an id arrives from a URL parameter or a form; on MongoDB String() changes nothing.
    test('cart, order, coupon and product helpers accept ids as strings', async () => {
      const ecommerce = getEcommerce(payload)
      const run = `${Date.now()}`
      const user = await payload.create({
        collection: 'users',
        data: { email: `string-ids-${run}@example.com`, password: 'string-ids-password', role: 'customer' },
      })
      const product = await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 10, trackQuantity: true },
          price: 10,
          status: 'active',
          title: `String Id Product ${run}`,
        },
      })
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: `STRINGID${run}`, customerLimit: 1, status: 'active', type: 'fixed', value: 5 },
      })

      const productId = String(product.id)
      const userId = String(user.id)

      const cart = await ecommerce.cart.addToCart({ productId, quantity: 1, userId }, { fullDocument: true })
      expect(getRelationshipId(cart.user)).toBe(user.id)
      expect(getRelationshipId(cart.items[0].product)).toBe(product.id)
      const cartId = String(cart.id)

      // Adding again finds the cart and the line instead of creating second ones.
      const again = await ecommerce.cart.addToCart({ productId, quantity: 1, userId })
      expect(again.id).toBe(cart.id)
      expect(again.items).toHaveLength(1)
      expect(again.items[0].quantity).toBe(2)

      expect((await ecommerce.cart.getCart(userId))?.id).toBe(cart.id)
      expect((await ecommerce.cart.updateCartItem({ cartId, productId, quantity: 3 })).items[0].quantity).toBe(3)
      expect((await ecommerce.cart.removeFromCart({ cartId, productId })).items).toHaveLength(0)
      await ecommerce.cart.addToCart({ productId, quantity: 2, userId })
      expect((await ecommerce.cart.clearCart(cartId)).items).toHaveLength(0)
      await ecommerce.cart.addToCart({ productId, quantity: 2, userId })

      expect((await ecommerce.products.getProduct(productId)).id).toBe(product.id)
      expect((await ecommerce.products.checkInventory(productId, 10)).available).toBe(true)
      expect((await ecommerce.products.reduceInventory(productId, 1)).inventory.quantity).toBe(9)
      expect((await ecommerce.products.restoreInventory(productId, 1)).inventory.quantity).toBe(10)

      const order = await ecommerce.orders.createOrderFromCart({
        cartId,
        orderData: { coupon: String(coupon.id), shippingAddress: address },
      })
      expect(getRelationshipId(order.coupon)).toBe(coupon.id)
      expect(order.discount).toBe(5)
      const orderId = String(order.id)

      expect((await ecommerce.orders.getOrder(orderId)).id).toBe(order.id)
      expect((await ecommerce.orders.getUserOrders(userId)).docs.map((doc) => doc.id)).toEqual([order.id])
      // The customer's earlier order is found, so the per-customer limit applies.
      expect(
        await ecommerce.coupons.validateCoupon({ cartTotal: 20, code: coupon.code, userId }),
      ).toMatchObject({ error: 'Customer usage limit reached', reason: 'customer_limit', valid: false })

      const cancelled = await ecommerce.orders.updateOrderStatus({ orderId, status: 'cancelled' })
      expect(cancelled.status).toBe('cancelled')
      expect((await ecommerce.products.getProduct(productId)).inventory.quantity).toBe(10)
    })
  })

  describe('addresses and guest orders', () => {
    const product = async () =>
      await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Address Product ${Date.now()}-${randomInt(1e9)}` },
      })

    // No state or province and no postal code, as in an address in Hong Kong.
    const addressWithoutStateOrPostalCode = {
      address1: '1 Queen\'s Road Central',
      city: 'Hong Kong',
      country: 'HK',
      firstName: 'Test',
      lastName: 'Customer',
    }

    test('an order needs no state, postal code or billing address', async () => {
      const { id } = await product()
      const order = await payload.create({
        collection: 'orders',
        data: {
          items: [{ price: 10, product: id, quantity: 1, total: 10 }],
          shippingAddress: addressWithoutStateOrPostalCode,
          subtotal: 10,
        },
      })

      expect(order.shippingAddress).toMatchObject(addressWithoutStateOrPostalCode)
      expect(order.shippingAddress.state ?? null).toBeNull()
      expect(order.billingAddress?.address1 ?? null).toBeNull()
    })

    test.each(['firstName', 'lastName', 'address1', 'city', 'country'])(
      'a shipping address without %s is rejected',
      async (field) => {
        const { id } = await product()
        const { [field]: _removed, ...incomplete } = addressWithoutStateOrPostalCode as Record<string, string>

        await expect(
          payload.create({
            collection: 'orders',
            data: {
              items: [{ price: 10, product: id, quantity: 1, total: 10 }],
              shippingAddress: incomplete,
              subtotal: 10,
            },
          }),
        ).rejects.toThrow(/invalid/i)
      },
    )

    test('a guest cart becomes an order without a user that carries the customer email', async () => {
      const ecommerce = getEcommerce(payload)
      const { id } = await product()
      const sessionId = `guest-order-${Date.now()}`

      const cart = await ecommerce.cart.addToCart({ productId: id, quantity: 2, sessionId })
      // The cart the helper returns is a view without the owner, so the stored cart is read.
      const storedCart = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
      expect(storedCart.user ?? null).toBeNull()

      const order = await ecommerce.orders.createOrderFromCart({
        cartId: cart.id,
        orderData: {
          customerEmail: 'guest@example.com',
          shippingAddress: addressWithoutStateOrPostalCode,
        },
      })

      expect(order.user ?? null).toBeNull()
      expect(order.customerEmail).toBe('guest@example.com')
      expect(order.subtotal).toBe(20)
      // The billing address defaults to the shipping address.
      expect(order.billingAddress).toMatchObject(addressWithoutStateOrPostalCode)
      expect((await ecommerce.cart.getCart(undefined, sessionId))?.items).toEqual([])
    })

    test('an order with something that is not an email address as customerEmail is rejected', async () => {
      const ecommerce = getEcommerce(payload)
      const { id } = await product()
      const cart = await ecommerce.cart.addToCart({
        productId: id,
        quantity: 1,
        sessionId: `guest-bad-email-${Date.now()}`,
      })

      await expect(
        ecommerce.orders.createOrderFromCart({
          cartId: cart.id,
          orderData: { customerEmail: 'not an email', shippingAddress: addressWithoutStateOrPostalCode },
        }),
      ).rejects.toThrow(/invalid/i)
    })
  })

  // The atomic statements use parts of the database adapters that are not public API
  // (Drizzle's `execute` and table map, the Mongoose models and sessions). When a Payload
  // release changes them the plugin falls back to read-then-write, and every other test
  // would still pass, because the fallback is correct without concurrency. These tests
  // fail instead.
  // A checkout page that is submitted twice, or a client that retries a slow request,
  // calls createOrderFromCart several times for one cart. The cart is claimed first, so
  // one call makes the order and the others are refused.
  describe('checkout claims the cart', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }
    const run = `${Date.now()}-${randomInt(1e6)}`
    let sequence = 0

    const createProduct = async (label: string, { stock = 10, trackQuantity = true } = {}) => {
      sequence += 1
      return await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: stock, trackQuantity },
          price: 10,
          status: 'active',
          title: `Claim ${label} ${run} ${sequence}`,
        },
      })
    }

    /** A product with `stock` units and a guest cart that holds `quantity` of it. */
    const createCartFixture = async (label: string, { quantity = 2, stock = 10, trackQuantity = true } = {}) => {
      const product = await createProduct(label, { stock, trackQuantity })
      const sessionId = `claim-${label}-${run}-${sequence}`
      const cart = await getEcommerce(payload).cart.addToCart({ productId: product.id, quantity, sessionId })

      return { cart, product, sessionId }
    }

    const stockOf = async (product: { id: number | string }) =>
      (await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity

    const ordersContaining = async (product: { id: number | string }) =>
      (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } }))
        .totalDocs

    const storedCart = async (cart: { id: number | string }) =>
      await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })

    const checkout = (
      cart: { id: number | string },
      orderData: Record<string, unknown> = {},
      ecommerce = getEcommerce(payload),
    ) => ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address, ...orderData } })

    /** Writes the claim the way a checkout that stopped halfway leaves it behind. */
    const leaveClaim = async (cart: { id: number | string }, minutesAgo: number) =>
      await payload.update({
        id: cart.id,
        collection: 'carts',
        data: { checkoutClaimedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() },
      })

    const rejectionOf = async (promise: Promise<unknown>) => {
      const error = await promise.then(
        () => undefined,
        (reason: unknown) => reason,
      )
      return getOrderRejection(error)
    }

    test('of several simultaneous calls for one cart, one creates the order and takes stock once', async () => {
      const { cart, product } = await createCartFixture('simultaneous')

      const results = await settleConcurrently(Array.from({ length: 5 }, () => () => checkout(cart)))

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(await ordersContaining(product)).toBe(1)
      expect(await stockOf(product)).toBe(8)
      expect((await storedCart(cart)).items).toEqual([])

      // Every other call is told that the cart is, or was, being ordered. Which of the two
      // depends on whether the winner had finished when the call looked.
      for (const result of results) {
        if (result.status === 'rejected') {
          expect(result.reason).toBeInstanceOf(OrderRejectedError)
          expect(result.reason.name).toBe('ValidationError')
          expect(getOrderRejection(result.reason)?.type).toBe('cart')
          expect(['already_ordered', 'checkout_in_progress']).toContain(getOrderRejection(result.reason)?.reason)
        }
      }
    })

    // Without tracked stock the calls share no write but the cart's own, so on MongoDB no
    // write conflict on the product holds the later calls back until the cart is empty.
    test('simultaneous calls create one order when the product does not track stock', async () => {
      const { cart, product } = await createCartFixture('untracked', { trackQuantity: false })

      const results = await settleConcurrently(Array.from({ length: 5 }, () => () => checkout(cart)))

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(await ordersContaining(product)).toBe(1)
      expect((await storedCart(cart)).items).toEqual([])
    })

    test('a call after the order is rejected as already ordered, until the cart gets new lines', async () => {
      const { cart, product, sessionId } = await createCartFixture('repeat')
      const first = await checkout(cart)

      const repeated = checkout(cart)
      await expect(repeated).rejects.toThrow('An order was already made from this cart')
      expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'already_ordered' })
      expect(await ordersContaining(product)).toBe(1)

      // The same customer shops on: the cart is theirs again and its next order holds
      // only what was added after the first one.
      const refilled = await getEcommerce(payload).cart.addToCart({ productId: product.id, quantity: 1, sessionId })
      expect(refilled.id).toBe(cart.id)
      expect((await storedCart(cart)).checkoutClaimedAt ?? null).toBeNull()

      const second = await checkout(cart)
      expect(second.id).not.toBe(first.id)
      expect(second.items.map((item: { quantity: number }) => item.quantity)).toEqual([1])
      expect(await stockOf(product)).toBe(7)
    })

    test('an empty cart that was not just ordered is still reported as empty', async () => {
      const { cart } = await createCartFixture('empty')
      await getEcommerce(payload).cart.clearCart(cart.id)
      await expect(checkout(cart)).rejects.toThrow('Cart is empty or not found')
      expect(await rejectionOf(checkout(cart))).toBeUndefined()

      // The mark of an order is read for as long as a claim is honoured, not forever.
      const { cart: ordered } = await createCartFixture('empty-old')
      await checkout(ordered)
      await leaveClaim(ordered, 16)
      await expect(checkout(ordered)).rejects.toThrow('Cart is empty or not found')
    })

    describe('a call that makes no order gives the cart back', () => {
      const expectFree = async (cart: { id: number | string }, lines = 1) => {
        const stored = await storedCart(cart)
        expect(stored.checkoutClaimedAt ?? null).toBeNull()
        expect(stored.items).toHaveLength(lines)
      }

      test('after a rejection for stock', async () => {
        const { cart, product } = await createCartFixture('stock', { quantity: 3, stock: 2 })

        expect(await rejectionOf(checkout(cart))).toMatchObject({ type: 'stock', reason: 'out_of_stock' })
        await expectFree(cart)

        // The customer lowers the quantity and orders.
        await getEcommerce(payload).cart.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 2 })
        const order = await checkout(cart)
        expect(order.items[0].quantity).toBe(2)
        expect(await stockOf(product)).toBe(0)
      })

      test('after a rejection for the coupon, the subtotal or a line', async () => {
        const { cart, product } = await createCartFixture('refusals')

        expect(await rejectionOf(checkout(cart, { couponCode: `NO-SUCH-${run}` }))).toMatchObject({
          type: 'coupon',
          reason: 'not_found',
        })
        await expectFree(cart)

        expect(await rejectionOf(checkout(cart, { subtotal: 1 }))).toMatchObject({ reason: 'subtotal_mismatch' })
        await expectFree(cart)

        await payload.update({ id: product.id, collection: 'products', data: { status: 'archived' } })
        expect(await rejectionOf(checkout(cart))).toMatchObject({ reason: 'product_unavailable' })
        await expectFree(cart)

        await payload.update({ id: product.id, collection: 'products', data: { status: 'active' } })
        await expect(checkout(cart)).resolves.toMatchObject({ subtotal: 20 })
        expect(await ordersContaining(product)).toBe(1)
      })

      test('after a failed validation and after hooks that throw', async () => {
        const { cart, product } = await createCartFixture('hooks')

        // The dev config's calculateTax and afterCreateOrder hooks throw on these values.
        await expect(checkout(cart, { shippingAddress: { ...address, city: undefined } })).rejects.toThrow()
        await expectFree(cart)
        await expect(
          checkout(cart, { shippingAddress: { ...address, address2: 'test: fail in calculateTax' } }),
        ).rejects.toThrow()
        await expectFree(cart)
        await expect(checkout(cart, { notes: 'test: fail in afterCreateOrder' })).rejects.toThrow()
        await expectFree(cart)
        expect(await ordersContaining(product)).toBe(0)
        expect(await stockOf(product)).toBe(10)

        await expect(checkout(cart)).resolves.toMatchObject({ subtotal: 20 })
        expect(await stockOf(product)).toBe(8)
      })
    })

    // What a process that died between the claim and the order leaves behind. On a
    // database without transactions nothing rolls the claim back, and with them the claim
    // is committed on its own unless the caller brought a transaction.
    describe('a claim that was never released', () => {
      test('holds the cart while it is younger than CHECKOUT_CLAIM_MINUTES', async () => {
        expect(CHECKOUT_CLAIM_MINUTES).toBe(15)
        const { cart, product, sessionId } = await createCartFixture('abandoned')
        await leaveClaim(cart, 14)

        await expect(checkout(cart)).rejects.toThrow('An order is already being made from this cart')
        expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'checkout_in_progress' })
        expect(await ordersContaining(product)).toBe(0)

        // The lines cannot be changed either, through any of the helpers.
        const { cart: cartHelpers } = getEcommerce(payload)
        const changes = [
          () => cartHelpers.addToCart({ productId: product.id, quantity: 1, sessionId }),
          () => cartHelpers.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 5 }),
        ]
        for (const change of changes) {
          expect(await rejectionOf(change())).toEqual({ type: 'cart', reason: 'checkout_in_progress' })
        }
        const stored = await storedCart(cart)
        expect(stored.items).toHaveLength(1)
        expect(stored.items[0].quantity).toBe(2)
        expect(stored.checkoutClaimedAt).toBeTruthy()

        // A save that leaves the lines as they are is not a change to them.
        await payload.update({ id: cart.id, collection: 'carts', data: { items: stored.items } })
        expect((await storedCart(cart)).checkoutClaimedAt).toBeTruthy()
      })

      test('is taken over by the next checkout once it is older', async () => {
        const { cart, product } = await createCartFixture('lapsed')
        await leaveClaim(cart, 16)

        const results = await settleConcurrently(Array.from({ length: 4 }, () => () => checkout(cart)))

        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
        expect(await ordersContaining(product)).toBe(1)
        expect(await stockOf(product)).toBe(8)
      })

      test('is dropped when the lines of the cart change after it lapsed', async () => {
        const { cart, product, sessionId } = await createCartFixture('lapsed-change')
        await leaveClaim(cart, 16)

        await getEcommerce(payload).cart.addToCart({ productId: product.id, quantity: 1, sessionId })
        const stored = await storedCart(cart)
        expect(stored.checkoutClaimedAt ?? null).toBeNull()
        expect(stored.items[0].quantity).toBe(3)

        await expect(checkout(cart)).resolves.toMatchObject({ subtotal: 30 })
      })
    })

    test('a change to the cart during the checkout is refused, and the order holds the lines that were priced', async () => {
      const { cart, product, sessionId } = await createCartFixture('during')
      const other = await createProduct('during-other')
      const { cart: cartHelpers } = getEcommerce(payload)

      // The moment the order is written is after the claim and after the lines were
      // priced, and before the cart is emptied.
      const create = payload.create.bind(payload)
      const attempts: Array<ReturnType<typeof getOrderRejection>> = []
      const spy = vi.spyOn(payload, 'create').mockImplementation(async (args: any) => {
        if (args.collection === 'orders') {
          attempts.push(await rejectionOf(cartHelpers.addToCart({ productId: other.id, quantity: 1, sessionId })))
          attempts.push(
            await rejectionOf(cartHelpers.updateCartItem({ cartId: cart.id, productId: product.id, quantity: 9 })),
          )
        }
        return await create(args)
      })

      let order
      try {
        order = await checkout(cart)
      } finally {
        spy.mockRestore()
      }

      expect(attempts).toEqual([
        { type: 'cart', reason: 'checkout_in_progress' },
        { type: 'cart', reason: 'checkout_in_progress' },
      ])
      expect(order.items).toHaveLength(1)
      expect(order.items[0]).toMatchObject({ quantity: 2, total: 20 })
      expect(order.subtotal).toBe(20)
      expect(await stockOf(product)).toBe(8)
      expect(await stockOf(other)).toBe(10)
      expect((await storedCart(cart)).items).toEqual([])

      // Once the order is made the customer can add the product after all.
      const refilled = await cartHelpers.addToCart({ productId: other.id, quantity: 1, sessionId })
      expect(refilled.id).toBe(cart.id)
      expect(refilled.items).toHaveLength(1)
    })

    test('a change saved before the claim is part of the order', async () => {
      const { cart, product } = await createCartFixture('before')

      // The caller read the cart with two units, and the customer made it three before
      // the checkout claimed it. The lines are read again after the claim.
      const findByID = payload.findByID.bind(payload)
      let changed = false
      const spy = vi.spyOn(payload, 'findByID').mockImplementation(async (args: any) => {
        const found = await findByID(args)
        if (args.collection === 'carts' && !changed) {
          changed = true
          await payload.update({
            id: cart.id,
            collection: 'carts',
            data: { items: [{ product: product.id, quantity: 3 }] },
          })
        }
        return found
      })

      let order
      try {
        order = await checkout(cart)
      } finally {
        spy.mockRestore()
      }

      expect(order.items[0]).toMatchObject({ quantity: 3, total: 30 })
      expect(await stockOf(product)).toBe(7)
    })

    // Payload reads a document, runs the hooks and writes the whole document back. A
    // checkout that claims the cart between that read and that write must keep its claim.
    test('a cart save that was reading when the claim was made does not remove the claim', async () => {
      const { cart, product } = await createCartFixture('overwrite')
      const claimedAt = new Date().toISOString()

      const updateOne = payload.db.updateOne
      let claimed = false
      payload.db.updateOne = async (args: any) => {
        if (args.collection === 'carts' && !claimed) {
          claimed = true
          // The claim lands after the save has read the cart. It is written the way
          // createOrderFromCart writes it: straight to the database.
          const { claimUpdate } = await import('@xtr-dev/payload-tx')
          expect(
            await claimUpdate(payload, {
              id: cart.id,
              collection: 'carts',
              onlyIf: { checkoutClaimedAt: null },
              req: args.req,
              set: { checkoutClaimedAt: new Date(claimedAt) },
            }),
          ).toBe(true)
        }
        return await updateOne.call(payload.db, args)
      }

      try {
        await payload.update({
          id: cart.id,
          collection: 'carts',
          data: { items: [{ product: product.id, quantity: 4 }] },
        })
      } finally {
        payload.db.updateOne = updateOne
      }

      expect(claimed).toBe(true)
      const stored = await storedCart(cart)
      expect(new Date(stored.checkoutClaimedAt).toISOString()).toBe(claimedAt)
      expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'checkout_in_progress' })
    })

    describe('when the cart cannot be emptied after the order was created', () => {
      /** Makes the next update of a cart fail, the way a throwing hook of the host would. */
      const failNextCartUpdate = (before?: (args: any) => Promise<void>) => {
        // `payload.update` is overloaded (one document by id, or many by a query) and the
        // spy passes every call through as it came, so the original is typed by neither.
        const update: (args: any) => Promise<any> = payload.update.bind(payload)
        let failed = false
        return vi.spyOn(payload, 'update').mockImplementation(async (args: any) => {
          if (args.collection === 'carts' && !failed) {
            failed = true
            await before?.(args)
            throw new Error('cart update failed')
          }
          return await update(args)
        })
      }

      test('the order is returned, the failure is logged and the cart cannot be ordered again', async () => {
        const { cart, product } = await createCartFixture('not-emptied')
        const logged = vi.spyOn(payload.logger, 'error').mockImplementation(() => undefined)
        const spy = failNextCartUpdate()

        let order
        try {
          order = await checkout(cart)
        } finally {
          spy.mockRestore()
        }
        const messages = logged.mock.calls.map(([message]) => String(message))
        logged.mockRestore()

        expect(order.orderNumber).toBeTruthy()
        expect(order.accessToken).toBeTruthy()
        expect(order.subtotal).toBe(20)
        expect((await payload.findByID({ id: order.id, collection: 'orders' })).id).toBe(order.id)
        expect(messages).toEqual([
          expect.stringContaining(
            `[payload-ecommerce] Order ${order.id} was created, but its cart ${cart.id} could not be emptied`,
          ),
        ])
        expect(messages[0]).toContain('cart update failed')

        // The cart still holds the lines and the claim, so a repeated request makes no
        // second order.
        const stored = await storedCart(cart)
        expect(stored.items).toHaveLength(1)
        expect(stored.checkoutClaimedAt).toBeTruthy()
        expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'checkout_in_progress' })
        expect(await ordersContaining(product)).toBe(1)
        expect(await stockOf(product)).toBe(8)

        // Emptying is the one change such a cart takes. It then reads as ordered, and is
        // an ordinary cart again as soon as it gets a line.
        await getEcommerce(payload).cart.clearCart(cart.id)
        expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'already_ordered' })
        await payload.update({ id: cart.id, collection: 'carts', data: { items: [{ product: product.id, quantity: 1 }] } })
        await expect(checkout(cart)).resolves.toMatchObject({ subtotal: 10 })
      })

      // Payload rolls the transaction of a request back when an operation on it fails,
      // and the order was written in that transaction.
      test.runIf(usesTransactions)(
        'inside the transaction of the caller the failure is thrown, because the order is rolled back',
        async () => {
          const { cart, product } = await createCartFixture('not-emptied-tx')
          const req = await createLocalReq({}, payload)
          await initTransaction(req)
          const spy = failNextCartUpdate(async (args) => await killTransaction(args.req))

          try {
            await expect(checkout(cart, {}, getEcommerce(payload, { req }))).rejects.toThrow('cart update failed')
          } finally {
            spy.mockRestore()
            await killTransaction(req)
          }

          expect(await ordersContaining(product)).toBe(0)
          expect(await stockOf(product)).toBe(10)
          const stored = await storedCart(cart)
          expect(stored.items).toHaveLength(1)
          expect(stored.checkoutClaimedAt ?? null).toBeNull()
          await expect(checkout(cart)).resolves.toMatchObject({ subtotal: 20 })
        },
      )
    })

    describe('with a request of the caller', () => {
      test('a request without a transaction works like no request', async () => {
        const { cart, product } = await createCartFixture('plain-req')
        const req = await createLocalReq({}, payload)
        const ecommerce = getEcommerce(payload, { req })

        expect(await rejectionOf(checkout(cart, { couponCode: `NO-SUCH-${run}` }, ecommerce))).toMatchObject({
          reason: 'not_found',
        })
        await expect(checkout(cart, {}, ecommerce)).resolves.toMatchObject({ subtotal: 20 })
        expect(await rejectionOf(checkout(cart, {}, ecommerce))).toEqual({ type: 'cart', reason: 'already_ordered' })
        expect(await ordersContaining(product)).toBe(1)
      })

      test.runIf(usesTransactions)(
        'the claim, the order and the emptied cart are committed or rolled back with its transaction',
        async () => {
          const { cart, product } = await createCartFixture('caller-tx')

          const rolledBack = await createLocalReq({}, payload)
          await initTransaction(rolledBack)
          try {
            const order = await checkout(cart, {}, getEcommerce(payload, { req: rolledBack }))
            expect(order.subtotal).toBe(20)
            // Nobody else sees the claim, the order or the empty cart before the commit.
            expect((await storedCart(cart)).checkoutClaimedAt ?? null).toBeNull()
            expect(await ordersContaining(product)).toBe(0)
          } finally {
            await killTransaction(rolledBack)
          }
          expect(await ordersContaining(product)).toBe(0)
          expect(await stockOf(product)).toBe(10)
          const untouched = await storedCart(cart)
          expect(untouched.items).toHaveLength(1)
          expect(untouched.checkoutClaimedAt ?? null).toBeNull()

          // A rejection that this code throws itself leaves the transaction usable, and
          // the claim it made inside the transaction is released there.
          const committed = await createLocalReq({}, payload)
          await initTransaction(committed)
          try {
            const ecommerce = getEcommerce(payload, { req: committed })
            expect(await rejectionOf(checkout(cart, { subtotal: 1 }, ecommerce))).toMatchObject({
              reason: 'subtotal_mismatch',
            })
            expect(await hasActiveTransaction(payload, committed)).toBe(true)
            await checkout(cart, {}, ecommerce)
            await commitTransaction(committed)
          } catch (error) {
            await killTransaction(committed)
            throw error
          }
          expect(await ordersContaining(product)).toBe(1)
          expect(await stockOf(product)).toBe(8)
          expect((await storedCart(cart)).items).toEqual([])
          expect(await rejectionOf(checkout(cart))).toEqual({ type: 'cart', reason: 'already_ordered' })
        },
      )

      test.runIf(usesTransactions)(
        'simultaneous calls that each bring a transaction create one order',
        async () => {
          const { cart, product } = await createCartFixture('caller-tx-race')

          const inOwnTransaction = async () => {
            const req = await createLocalReq({}, payload)
            await initTransaction(req)
            try {
              const order = await checkout(cart, {}, getEcommerce(payload, { req }))
              await commitTransaction(req)
              return order
            } catch (error) {
              await killTransaction(req)
              throw error
            }
          }

          const results = await settleConcurrently(Array.from({ length: 4 }, () => inOwnTransaction))

          expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
          for (const result of results) {
            if (result.status === 'rejected') {
              expect(getOrderRejection(result.reason)?.type).toBe('cart')
            }
          }
          expect(await ordersContaining(product)).toBe(1)
          expect(await stockOf(product)).toBe(8)
        },
      )
    })

    test('getOrderRejection reads the cart rejection from a REST error entry', () => {
      const rejection = { type: 'cart', reason: 'checkout_in_progress' }
      expect(getOrderRejection({ name: 'ValidationError', data: { rejection } })).toEqual(rejection)
    })
  })

  describe('order numbers', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }
    const run = `${Date.now()}-${randomInt(1e6)}`
    let sequence = 0

    const createProduct = async () => {
      sequence += 1
      return await payload.create({
        collection: 'products',
        data: {
          inventory: { quantity: 10, trackQuantity: true },
          price: 10,
          status: 'active',
          title: `Order Number ${run} ${sequence}`,
        },
      })
    }

    const orderData = (product: { id: number | string }, extra: Record<string, unknown> = {}) => ({
      items: [{ price: 10, product: product.id, quantity: 1, total: 10 }],
      shippingAddress: address,
      subtotal: 10,
      ...extra,
    })

    const stockOf = async (product: { id: number | string }) =>
      (await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity

    /**
     * Makes the clock stand still and the random digits come out as given, one value per
     * generated number, so the test decides which order numbers the plugin generates.
     * Returns the function that restores both.
     */
    const fixOrderNumbers = (moment: number, digits: number[]) => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(moment)
      const random = vi.spyOn(Math, 'random')
      for (const value of digits) {
        random.mockReturnValueOnce(value / 1_000_000)
      }
      return () => {
        now.mockRestore()
        random.mockRestore()
      }
    }

    /**
     * Stores an order with the same number as the next order the plugin writes, between
     * the plugin's own look at the numbers in use and its write: what a second server
     * that generated the same number at the same moment does. Only the first order
     * written is raced, so a new attempt gets through.
     */
    const raceNextOrderNumber = () => {
      const create = payload.db.create.bind(payload.db)
      let raced = false
      return vi.spyOn(payload.db, 'create').mockImplementation(async (args: any) => {
        if (args.collection === 'orders' && !raced) {
          raced = true
          // Without `req`, so the competing order is committed whatever transaction the
          // order under test is written in.
          await create({
            collection: 'orders',
            data: { ...args.data, accessToken: undefined, coupon: undefined, items: [] },
          })
        }
        return await create(args)
      })
    }

    test('a refused order number is recognised in every form a database reports it, and nothing else is', () => {
      const validation = (...paths: string[]) => ({
        name: 'ValidationError',
        data: { errors: paths.map((path) => ({ message: 'Value must be unique', path })) },
      })

      expect(isOrderNumberCollision(validation('orderNumber'))).toBe(true)
      // SQLite's own error, as it is and as the cause of the failed query.
      expect(isOrderNumberCollision(new Error('UNIQUE constraint failed: orders.order_number'))).toBe(true)
      expect(
        isOrderNumberCollision(
          new Error('Failed query: insert into "orders"', {
            cause: new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed: shop_orders.order_number'),
          }),
        ),
      ).toBe(true)
      // MongoDB's duplicate key error.
      expect(isOrderNumberCollision({ code: 11000, keyPattern: { orderNumber: 1 }, name: 'MongoServerError' })).toBe(true)

      expect(isOrderNumberCollision(validation('shippingAddress.city'))).toBe(false)
      expect(isOrderNumberCollision(validation('orderNumber', 'customerEmail'))).toBe(false)
      expect(isOrderNumberCollision(validation())).toBe(false)
      expect(isOrderNumberCollision(new Error('UNIQUE constraint failed: orders_items.id'))).toBe(false)
      expect(isOrderNumberCollision(new Error('UNIQUE constraint failed: coupons.code'))).toBe(false)
      expect(isOrderNumberCollision({ code: 11000, keyPattern: { code: 1 } })).toBe(false)
      expect(isOrderNumberCollision({ code: 112, message: 'WriteConflict' })).toBe(false)
      expect(isOrderNumberCollision(new Error('connection refused'))).toBe(false)
      expect(isOrderNumberCollision(undefined)).toBe(false)
    })

    test('the write conflict that createOrderFromCart repeats is recognised by code or label, also as a cause', () => {
      expect(isWriteConflictForRetry({ code: 112, name: 'MongoServerError' })).toBe(true)
      expect(isWriteConflictForRetry({ errorLabels: ['TransientTransactionError'], name: 'MongoServerError' })).toBe(true)
      expect(isWriteConflictForRetry(new Error('Failed', { cause: { code: 112 } }))).toBe(true)

      // A duplicate key, a message that only mentions a conflict, and other labels.
      expect(isWriteConflictForRetry({ code: 11000, keyPattern: { orderNumber: 1 } })).toBe(false)
      expect(isWriteConflictForRetry(new Error('write conflict'))).toBe(false)
      expect(isWriteConflictForRetry({ errorLabels: ['RetryableWriteError'] })).toBe(false)
      expect(isWriteConflictForRetry({ code: '112' })).toBe(false)
      expect(isWriteConflictForRetry(undefined)).toBe(false)
    })

    test('a generated number is ORD-, the time in milliseconds and six digits', async () => {
      const product = await createProduct()
      const order = await payload.create({ collection: 'orders', data: orderData(product) })

      expect(order.orderNumber).toMatch(/^ORD-\d{13}-\d{6}$/)
    })

    test('the digits of a generated number are drawn from a million values', async () => {
      const product = await createProduct()
      const moment = Date.now() + 3_000_000 + randomInt(1e9)

      const restore = fixOrderNumbers(moment, [999_999, 42])
      let numbers
      try {
        numbers = [
          (await payload.create({ collection: 'orders', data: orderData(product) })).orderNumber,
          (await payload.create({ collection: 'orders', data: orderData(product) })).orderNumber,
        ]
      } finally {
        restore()
      }

      expect(numbers).toEqual([`ORD-${moment}-999999`, `ORD-${moment}-000042`])
    })

    // A hook cannot repeat the write it is part of, so the plugin has no place to catch
    // this for a direct create. What it guarantees is that the failed create left nothing
    // behind, which makes repeating the call safe.
    test('a direct create whose number another server stored first fails, stores nothing and can be repeated', async () => {
      const product = await createProduct()
      const create = () => payload.create({ collection: 'orders', data: orderData(product) })

      const spy = raceNextOrderNumber()
      let error: unknown
      try {
        error = await create().then(
          () => undefined,
          (reason: unknown) => reason,
        )
      } finally {
        spy.mockRestore()
      }

      // With transactions on MongoDB the order that was committed first makes this one's
      // transaction abort with a write conflict; everywhere else the unique index answers.
      if (usesMongoDB) {
        expect(isWriteConflictForRetry(error)).toBe(true)
      } else {
        expect(isOrderNumberCollision(error)).toBe(true)
      }
      expect(await stockOf(product)).toBe(10)
      expect(
        (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } })).totalDocs,
      ).toBe(0)

      await expect(create()).resolves.toMatchObject({ subtotal: 10 })
      expect(await stockOf(product)).toBe(9)
    })

    test('a direct create gets a new number when the generated one belongs to a stored order', async () => {
      const product = await createProduct()
      const moment = Date.now() + 1_000_000 + randomInt(1e9)
      const taken = `ORD-${moment}-000123`
      await payload.create({ collection: 'orders', data: orderData(product, { orderNumber: taken }) })

      const restore = fixOrderNumbers(moment, [123, 123, 456])
      let order
      try {
        order = await payload.create({ collection: 'orders', data: orderData(product) })
      } finally {
        restore()
      }

      expect(order.orderNumber).toBe(`ORD-${moment}-000456`)
      expect(await stockOf(product)).toBe(8)
    })

    test('orders created in the same millisecond by this server never get the same number', async () => {
      const product = await createProduct()
      const moment = Date.now() + 2_000_000 + randomInt(1e9)

      // Both creates draw 7 first. Each has looked for a stored order with its number
      // before the other one is written, so only the generator can keep them apart.
      const restore = fixOrderNumbers(moment, [7, 7, 8, 9])
      let results
      try {
        results = await settleConcurrently([
          () => payload.create({ collection: 'orders', data: orderData(product) }),
          () => payload.create({ collection: 'orders', data: orderData(product) }),
        ])
      } finally {
        restore()
      }

      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
      const numbers = results.map((result) => (result as PromiseFulfilledResult<any>).value.orderNumber)
      expect(new Set(numbers).size).toBe(2)
    })

    test('a number the caller passes is stored as given, and one that is in use is still refused', async () => {
      const product = await createProduct()
      const orderNumber = `CUSTOM-${run}`
      const first = await payload.create({ collection: 'orders', data: orderData(product, { orderNumber }) })
      expect(first.orderNumber).toBe(orderNumber)

      const error = await payload
        .create({ collection: 'orders', data: orderData(product, { orderNumber }) })
        .then(
          () => undefined,
          (reason: any) => reason,
        )

      // Payload reports the unique index as a ValidationError on the field; releases
      // before its SQLite adapter did so pass the database's own error on.
      expect(isOrderNumberCollision(error)).toBe(true)
      expect(getOrderRejection(error)).toBeUndefined()
      expect(await stockOf(product)).toBe(9)
    })

    // With transactions on MongoDB the database does not report a duplicate number here:
    // an order committed after this order's transaction began makes it abort with a write
    // conflict instead. Both are answered with a new attempt.
    test('createOrderFromCart tries again when another order got the same number first', async () => {
      const product = await createProduct()
      const ecommerce = getEcommerce(payload)
      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId: `number-${run}` })

      const spy = raceNextOrderNumber()
      let order
      try {
        order = await ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
      } finally {
        spy.mockRestore()
      }

      expect(order.orderNumber).toMatch(/^ORD-\d{13}-\d{6}$/)
      expect(order.subtotal).toBe(20)
      // One order for the customer, stock taken once, and the cart emptied.
      expect(await stockOf(product)).toBe(8)
      expect(
        (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } })).totalDocs,
      ).toBe(1)
      expect((await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).items).toEqual([])
    })

    test('createOrderFromCart gives up after a few collisions and gives the cart back', async () => {
      const product = await createProduct()
      const ecommerce = getEcommerce(payload)
      const cart = await ecommerce.cart.addToCart({ productId: product.id, quantity: 2, sessionId: `number-stuck-${run}` })

      // Every attempt fails the way the unique index on the order number refuses a write.
      const create = payload.db.create.bind(payload.db)
      let attempts = 0
      const spy = vi.spyOn(payload.db, 'create').mockImplementation(async (args: any) => {
        if (args.collection !== 'orders') {
          return await create(args)
        }
        attempts += 1
        await create({ collection: 'orders', data: { ...args.data, accessToken: undefined, items: [] } })
        return await create(args)
      })

      let error: any
      try {
        error = await ecommerce.orders
          .createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
          .then(
            () => undefined,
            (reason: unknown) => reason,
          )
      } finally {
        spy.mockRestore()
      }

      // The last attempt's error is thrown: the unique index's, or on MongoDB with
      // transactions the write conflict that stands for it.
      expect(usesMongoDB ? isWriteConflictForRetry(error) : isOrderNumberCollision(error)).toBe(true)
      expect(getOrderRejection(error)).toBeUndefined()
      expect(attempts).toBe(5)
      expect(await stockOf(product)).toBe(10)

      // The cart is free again, so the customer's next attempt succeeds.
      const stored = await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })
      expect(stored.items).toHaveLength(1)
      expect(stored.checkoutClaimedAt ?? null).toBeNull()
      await expect(
        ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } }),
      ).resolves.toMatchObject({ subtotal: 20 })
    })

    // Orders that take stock of one product at the same moment write the same product
    // document. On MongoDB with transactions all but one of them are aborted with a write
    // conflict although the stock is there, and createOrderFromCart repeats those itself.
    // The calls are not repeated by the test, so on MongoDB this fails without that.
    test('simultaneous checkouts of different carts for one product all make their order', async () => {
      const product = await createProduct()
      const ecommerce = getEcommerce(payload)
      const carts = []
      for (const name of ['a', 'b', 'c']) {
        carts.push(await ecommerce.cart.addToCart({ productId: product.id, quantity: 1, sessionId: `together-${name}-${run}` }))
      }

      const results = await Promise.allSettled(
        carts.map((cart) =>
          ecommerce.orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } }),
        ),
      )

      expect(results.map((result) => (result.status === 'rejected' ? String(result.reason) : result.status))).toEqual([
        'fulfilled',
        'fulfilled',
        'fulfilled',
      ])
      expect(await stockOf(product)).toBe(7)
      expect(
        (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } })).totalDocs,
      ).toBe(3)
    })

    // Payload ends the transaction of a request when an operation on it fails, so a new
    // attempt would write the order outside the transaction the caller asked for.
    test.runIf(usesTransactions)(
      'inside the transaction of the caller a collision is thrown and nothing is written',
      async () => {
        const product = await createProduct()
        const cart = await getEcommerce(payload).cart.addToCart({
          productId: product.id,
          quantity: 2,
          sessionId: `number-tx-${run}`,
        })
        const req = await createLocalReq({}, payload)
        await initTransaction(req)
        const spy = raceNextOrderNumber()

        let error: any
        try {
          error = await getEcommerce(payload, { req })
            .orders.createOrderFromCart({ cartId: cart.id, orderData: { shippingAddress: address } })
            .then(
              () => undefined,
              (reason: unknown) => reason,
            )
        } finally {
          spy.mockRestore()
          await killTransaction(req)
        }

        expect(usesMongoDB ? isWriteConflictForRetry(error) : isOrderNumberCollision(error)).toBe(true)
        expect(await stockOf(product)).toBe(10)
        expect(
          (await payload.count({ collection: 'orders', where: { 'items.product': { equals: product.id } } })).totalDocs,
        ).toBe(0)
      },
    )
  })

  describe('row ids of copied lines', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }
    const run = `${Date.now()}-${randomInt(1e6)}`
    let sequence = 0

    const createProduct = async () => {
      sequence += 1
      return await payload.create({
        collection: 'products',
        data: { price: 10, status: 'active', title: `Row Ids ${run} ${sequence}` },
      })
    }

    const rowIds = (doc: JsonObject): unknown[] => (doc.items ?? []).map((item: JsonObject) => item.id)

    test('an order created with the lines of another order, row ids included, gets row ids of its own', async () => {
      const product = await createProduct()
      const first = await payload.create({
        collection: 'orders',
        data: {
          items: [
            { price: 10, product: product.id, quantity: 1, total: 10 },
            { price: 10, product: product.id, quantity: 2, total: 20 },
          ],
          shippingAddress: address,
          subtotal: 30,
        },
        depth: 0,
      })

      const copy = await payload.create({
        collection: 'orders',
        data: { items: first.items, shippingAddress: address, subtotal: first.subtotal },
        depth: 0,
      })

      expect(copy.items.map(({ quantity }: { quantity: number }) => quantity)).toEqual([1, 2])
      expect(rowIds(copy).every((id) => typeof id === 'string' && id !== '')).toBe(true)
      for (const id of rowIds(copy)) {
        expect(rowIds(first)).not.toContain(id)
      }
      // The first order keeps its lines.
      const stored = await payload.findByID({ id: first.id, collection: 'orders', depth: 0 })
      expect(rowIds(stored)).toEqual(rowIds(first))
    })

    test('a cart created with the lines of another cart, row ids included, gets row ids of its own', async () => {
      const product = await createProduct()
      const guest = await getEcommerce(payload).cart.addToCart({
        productId: product.id,
        quantity: 2,
        sessionId: `row-ids-${run}`,
      })
      const guestLines = (await payload.findByID({ id: guest.id, collection: 'carts', depth: 0 })).items

      const copy = await payload.create({
        collection: 'carts',
        data: { items: guestLines, sessionId: `row-ids-copy-${run}` },
        depth: 0,
      })

      expect(copy.items).toHaveLength(1)
      expect(copy.subtotal).toBe(20)
      expect(rowIds(copy)[0]).not.toBe(guestLines[0].id)
      expect((await payload.findByID({ id: guest.id, collection: 'carts', depth: 0 })).items).toHaveLength(1)
    })

    // What a shop does at sign-in: the lines of the guest cart go into the customer's cart.
    test('a cart updated with the lines of another cart keeps its own row ids and renews the copied ones', async () => {
      const ownProduct = await createProduct()
      const guestProduct = await createProduct()
      const { cart: carts } = getEcommerce(payload)
      const own = await carts.addToCart({ productId: ownProduct.id, quantity: 1, sessionId: `row-ids-own-${run}` })
      const guest = await carts.addToCart({ productId: guestProduct.id, quantity: 3, sessionId: `row-ids-guest-${run}` })
      const read = async (cart: { id: number | string }) =>
        (await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).items

      const ownLines = await read(own)
      const guestLines = await read(guest)
      const merged = await payload.update({
        id: own.id,
        collection: 'carts',
        data: { items: [...ownLines, ...guestLines] },
        depth: 0,
      })

      expect(merged.items.map(({ quantity }: { quantity: number }) => quantity)).toEqual([1, 3])
      expect(merged.subtotal).toBe(40)
      expect(rowIds(merged)[0]).toBe(ownLines[0].id)
      expect(rowIds(merged)[1]).not.toBe(guestLines[0].id)
      expect(rowIds({ items: await read(guest) })).toEqual(rowIds({ items: guestLines }))
    })

    test('an update keeps the row ids of the lines the document already has', async () => {
      const product = await createProduct()
      const order = await payload.create({
        collection: 'orders',
        data: {
          items: [{ price: 10, product: product.id, quantity: 1, total: 10 }],
          shippingAddress: address,
          subtotal: 10,
        },
        depth: 0,
      })

      const updated = await payload.update({
        id: order.id,
        collection: 'orders',
        data: { items: order.items, notes: 'Leave at the door' },
        depth: 0,
      })

      expect(rowIds(updated)).toEqual(rowIds(order))
    })
  })

  describe('atomic updates', () => {
    const address = {
      address1: '1 Main Street',
      city: 'Amsterdam',
      country: 'NL',
      firstName: 'Test',
      lastName: 'Customer',
    }

    const fallbackWarnings = (warn: { mock: { calls: unknown[][] } }) =>
      warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('No atomic'))

    const createFixtures = async (label: string) => {
      const run = `${label}-${Date.now()}`
      const product = await payload.create({
        collection: 'products',
        data: {
          // One more than the tests take: the order created below holds one unit.
          inventory: { quantity: 6, trackQuantity: true },
          price: 10,
          status: 'active',
          title: `Atomic Product ${run}`,
          variants: [{ name: 'Large', inventory: 2 }],
        },
      })
      const coupon = await payload.create({
        collection: 'coupons',
        data: { code: `ATOMIC${run}`, status: 'active', type: 'fixed', usageLimit: 1, value: 1 },
      })
      allowLinesWithoutVariant(payload)
      const order = await payload.create({
        collection: 'orders',
        data: {
          items: [{ price: 10, product: product.id, quantity: 1, total: 10 }],
          shippingAddress: address,
          subtotal: 10,
        },
      })

      return { coupon, order, product }
    }

    /**
     * Spies on the adapter's own statement entry points: `execute` on SQL. On MongoDB the
     * models' `updateOne` for stock and coupon use, and the orders model's
     * `findOneAndUpdate`, which is the one command the flag claim is sent as.
     */
    const spyOnNativeStatements = () => {
      const db = payload.db as any
      return usesMongoDB
        ? [
            ...['products', 'coupons'].map((slug) => vi.spyOn(db.collections[slug], 'updateOne')),
            vi.spyOn(db.collections.orders, 'findOneAndUpdate'),
          ]
        : [vi.spyOn(db, 'execute')]
    }

    test(`stock, coupon use and order release each run as one ${usesMongoDB ? 'MongoDB command' : 'SQL statement'}, not as the fallback`, async () => {
      const { coupon, order, product } = await createFixtures('native')

      const warn = vi.spyOn(payload.logger, 'warn')
      const update = vi.spyOn(payload, 'update')
      const findByID = vi.spyOn(payload, 'findByID')
      const dbUpdateOne = vi.spyOn(payload.db, 'updateOne')
      const native = spyOnNativeStatements()
      const nativeCalls = () => native.reduce((sum, spy) => sum + spy.mock.calls.length, 0)

      try {
        expect(await adjustStock(payload, { delta: -5, productId: product.id, productsSlug: 'products' })).toBe(true)
        expect(nativeCalls()).toBe(1)
        // Fewer units left than asked for: refused by the same single statement.
        expect(await adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products' })).toBe(false)
        expect(nativeCalls()).toBe(2)

        expect(
          await adjustStock(payload, { delta: -2, productId: product.id, productsSlug: 'products', variant: 'Large' }),
        ).toBe(true)
        expect(nativeCalls()).toBe(3)

        expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'coupons', delta: 1 })).toBe(true)
        expect(nativeCalls()).toBe(4)
        expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'coupons', delta: 1 })).toBe(false)

        const beforeClaim = nativeCalls()
        expect(
          await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders' }),
        ).toBe(true)
        expect(nativeCalls()).toBe(beforeClaim + 1)
        expect(
          await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders' }),
        ).toBe(false)

        // The fallback reads and writes through Payload and logs a warning. None of that happened.
        expect(update).not.toHaveBeenCalled()
        expect(findByID).not.toHaveBeenCalled()
        // On MongoDB the claim is the adapter's `updateOne` with the condition in its
        // `where`, once per claim; the fallback's write has no `where`. On SQL the
        // adapter's `updateOne` (a read followed by a write) is not used at all.
        expect(dbUpdateOne.mock.calls.map(([args]) => Boolean(args.where))).toEqual(usesMongoDB ? [true, true] : [])
        expect(fallbackWarnings(warn)).toEqual([])
      } finally {
        for (const spy of [warn, update, findByID, dbUpdateOne, ...native]) {
          spy.mockRestore()
        }
      }

      const stored = await payload.findByID({ id: product.id, collection: 'products' })
      expect(stored.inventory.quantity).toBe(0)
      expect(stored.variants[0].inventory).toBe(0)
      expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(1)
      expect((await payload.findByID({ id: order.id, collection: 'orders' })).inventoryReduced).toBe(false)
    })

    // On SQLite's default setup there is no transaction to join, so this runs on MongoDB
    // and Postgres only. It is what catches a statement sent on another connection than the
    // request's: such a statement would be visible outside the transaction straight away and
    // would survive the rollback.
    test.runIf(usesTransactions)(
      'statements given the request of an open transaction are part of it and are rolled back with it',
      async () => {
        const { coupon, order, product } = await createFixtures('transaction')

        const readOutside = async () => ({
          inventoryReduced: (await payload.findByID({ id: order.id, collection: 'orders' })).inventoryReduced,
          stock: (await payload.findByID({ id: product.id, collection: 'products' })).inventory.quantity,
          usageCount: (await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount ?? 0,
        })
        const before = { inventoryReduced: true, stock: 5, usageCount: 0 }
        expect(await readOutside()).toEqual(before)

        const req = await createLocalReq({}, payload)
        await initTransaction(req)
        try {
          expect(await hasActiveTransaction(payload, req)).toBe(true)

          expect(await adjustStock(payload, { delta: -5, productId: product.id, productsSlug: 'products', req })).toBe(true)
          expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'coupons', delta: 1, req })).toBe(true)
          expect(
            await claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders', req }),
          ).toBe(true)

          // The transaction sees its own writes; nobody else does until it commits.
          const inside = await payload.findByID({ id: product.id, collection: 'products', req })
          expect(inside.inventory.quantity).toBe(0)
          expect(await readOutside()).toEqual(before)
        } finally {
          await killTransaction(req)
        }

        expect(await readOutside()).toEqual(before)

        // The same statements in a transaction that commits are kept.
        const committing = await createLocalReq({}, payload)
        await initTransaction(committing)
        try {
          expect(
            await adjustStock(payload, { delta: -5, productId: product.id, productsSlug: 'products', req: committing }),
          ).toBe(true)
          await commitTransaction(committing)
        } catch (error) {
          await killTransaction(committing)
          throw error
        }
        expect(await readOutside()).toEqual({ ...before, stock: 0 })
      },
    )

    // On Postgres a failed statement leaves its transaction unable to do anything but roll
    // back, and answers the eventual COMMIT with a rollback, without an error. A host that
    // catches the failure and carries on would lose everything the transaction wrote. The
    // statement that fails here compares the numeric id column with text that is no number.
    test.runIf(usesPostgres)(
      'a statement the database refuses leaves the transaction of the request usable',
      async () => {
        const { coupon, product } = await createFixtures('refused')
        const refused = () =>
          adjustCouponUsage(payload, { couponId: 'not-a-number', couponsSlug: 'coupons', delta: 1, req })

        const req = await createLocalReq({}, payload)
        await initTransaction(req)
        try {
          expect(await adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products', req })).toBe(true)
          await expect(refused()).rejects.toThrow(/not-a-number/)

          // What the transaction did before the failure is kept, and it takes more work.
          expect(await adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products', req })).toBe(true)
          expect(await adjustCouponUsage(payload, { couponId: coupon.id, couponsSlug: 'coupons', delta: 1, req })).toBe(true)
          await payload.update({ id: product.id, collection: 'products', data: { price: 12 }, req })

          // Statements sent at the same time on one transaction each succeed or fail on
          // their own: undoing a refused one must not take a successful one with it.
          const take = () => adjustStock(payload, { delta: -1, productId: product.id, productsSlug: 'products', req })
          const outcomes = await Promise.allSettled([take(), refused(), take(), refused(), take()])
          expect(outcomes.map((outcome) => outcome.status)).toEqual([
            'fulfilled',
            'rejected',
            'fulfilled',
            'rejected',
            'fulfilled',
          ])

          await commitTransaction(req)
        } catch (error) {
          await killTransaction(req)
          throw error
        }

        // Five units of the fixture's five are taken: nothing was silently rolled back.
        const stored = await payload.findByID({ id: product.id, collection: 'products' })
        expect(stored).toMatchObject({ inventory: { quantity: 0 }, price: 12 })
        expect((await payload.findByID({ id: coupon.id, collection: 'coupons' })).usageCount).toBe(1)
      },
    )

    test('an order holds its stock and coupon through the atomic statements', async () => {
      const { coupon, product } = await createFixtures('order')
      const warn = vi.spyOn(payload.logger, 'warn')
      const native = spyOnNativeStatements()

      try {
        const order = await payload.create({
          collection: 'orders',
          data: {
            coupon: coupon.id,
            items: [{ price: 10, product: product.id, quantity: 2, total: 20 }],
            shippingAddress: address,
            subtotal: 20,
          },
        })
        await payload.update({ id: order.id, collection: 'orders', data: { status: 'cancelled' } })

        // Take stock, count the coupon, then on cancel: claim both flags, restore stock, give the coupon back.
        expect(native.reduce((sum, spy) => sum + spy.mock.calls.length, 0)).toBeGreaterThanOrEqual(6)
        expect(fallbackWarnings(warn)).toEqual([])
      } finally {
        for (const spy of [warn, ...native]) {
          spy.mockRestore()
        }
      }
    })

    test('without the adapter internals the fallback is used and says so once', async () => {
      const { product } = await createFixtures('fallback')
      const db = payload.db as any
      const warn = vi.spyOn(payload.logger, 'warn')

      // Makes the adapter look like one the plugin has no statement for: an unknown
      // adapter name on MongoDB, a missing `execute` on SQL.
      const original = usesMongoDB ? db.name : db.execute
      if (usesMongoDB) {
        db.name = 'unsupported-adapter'
      } else {
        db.execute = undefined
      }

      try {
        expect(await adjustStock(payload, { delta: -2, productId: product.id, productsSlug: 'products' })).toBe(true)
        expect(await adjustStock(payload, { delta: -2, productId: product.id, productsSlug: 'products' })).toBe(true)
        expect(await adjustStock(payload, { delta: -2, productId: product.id, productsSlug: 'products' })).toBe(false)

        const warnings = fallbackWarnings(warn)
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('No atomic stock update for collection "products"')
        expect(warnings[0]).toContain('read-then-write')
      } finally {
        if (usesMongoDB) {
          db.name = original
        } else {
          db.execute = original
        }
        warn.mockRestore()
      }

      const stored = await payload.findByID({ id: product.id, collection: 'products' })
      expect(stored.inventory.quantity).toBe(1)
    })

    test('without the adapter internals an order flag is still cleared once, by the fallback, which says so once', async () => {
      const { order } = await createFixtures('claim-fallback')
      const db = payload.db as any
      const warn = vi.spyOn(payload.logger, 'warn')
      const claim = () => claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders' })

      const original = usesMongoDB ? db.name : db.execute
      if (usesMongoDB) {
        db.name = 'unsupported-adapter'
      } else {
        db.execute = undefined
      }

      try {
        expect(await claim()).toBe(true)
        expect(await claim()).toBe(false)

        const warnings = fallbackWarnings(warn)
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toContain('No atomic order inventoryReduced update for collection "orders"')
      } finally {
        if (usesMongoDB) {
          db.name = original
        } else {
          db.execute = original
        }
        warn.mockRestore()
      }

      const stored = await payload.findByID({ id: order.id, collection: 'orders' })
      expect(stored).toMatchObject({ couponUsageCounted: false, inventoryReduced: false, status: 'pending' })
    })

    // A failure other than "there is no atomic statement here" must reach the caller. Were
    // it taken for a reason to fall back, a refused claim would be answered by a read and
    // a write that can tell two callers they both won.
    test('a claim the database refuses fails instead of falling back', async () => {
      const { order } = await createFixtures('claim-refused')
      const warn = vi.spyOn(payload.logger, 'warn')
      const refusal = new Error('the database is unavailable')
      const db = payload.db as any
      const statement = usesMongoDB
        ? vi.spyOn(db.collections.orders, 'findOneAndUpdate').mockRejectedValue(refusal)
        : vi.spyOn(db, 'execute').mockRejectedValue(refusal)

      try {
        await expect(
          claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders' }),
        ).rejects.toThrow(/the database is unavailable/)
        expect(fallbackWarnings(warn)).toEqual([])
      } finally {
        statement.mockRestore()
        warn.mockRestore()
      }

      expect((await payload.findByID({ id: order.id, collection: 'orders' })).inventoryReduced).toBe(true)
    })
  })

  describe('startup check for database transactions', () => {
    const SILENCE = 'PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING'

    /** The least of a Payload instance the check uses: an adapter that opens transactions, and a logger. */
    const fakePayload = (beginTransaction: () => Promise<null | string>) => ({
      db: { name: 'sqlite', beginTransaction, rollbackTransaction: vi.fn(async () => undefined) },
      logger: { debug: vi.fn(), warn: vi.fn() },
    })

    const initWith = async (instance: ReturnType<typeof fakePayload>, options: Parameters<typeof payloadEcommerce>[0] = {}) => {
      const hostOnInit = vi.fn(async () => undefined)
      const built = payloadEcommerce(options)({ collections: [], onInit: hostOnInit } as any)
      await built.onInit?.(instance as any)
      return hostOnInit
    }

    test('this test database runs with or without transactions as the setup says', async () => {
      await expectTransactions(payload)
    })

    test('a database without transactions is reported once at startup, after the host onInit ran', async () => {
      const silenced = process.env[SILENCE]
      delete process.env[SILENCE]
      try {
        const instance = fakePayload(async () => null)
        const hostOnInit = await initWith(instance)
        await initWith(instance)

        expect(hostOnInit).toHaveBeenCalledWith(instance)
        expect(instance.logger.warn).toHaveBeenCalledTimes(1)
        expect(instance.logger.warn.mock.calls[0][0]).toContain('not atomic')
        expect(instance.logger.warn.mock.calls[0][0]).toContain('Reported for: @xtr-dev/payload-ecommerce')
        expect(instance.logger.warn.mock.calls[0][0]).toContain(`${SILENCE}=true`)
      } finally {
        if (silenced !== undefined) {
          process.env[SILENCE] = silenced
        }
      }
    })

    test('the environment variable silences the report', async () => {
      const silenced = process.env[SILENCE]
      process.env[SILENCE] = 'true'
      try {
        const instance = fakePayload(async () => null)
        await initWith(instance)
        expect(instance.logger.warn).not.toHaveBeenCalled()
      } finally {
        if (silenced === undefined) {
          delete process.env[SILENCE]
        } else {
          process.env[SILENCE] = silenced
        }
      }
    })

    test('a database with transactions is not reported, and the transaction opened to find out is rolled back', async () => {
      const instance = fakePayload(async () => 'transaction-1')
      await initWith(instance)

      expect(instance.logger.warn).not.toHaveBeenCalled()
      expect(instance.db.rollbackTransaction).toHaveBeenCalledWith('transaction-1')
    })

    test('a check that fails is logged at debug level and does not fail startup', async () => {
      const instance = fakePayload(async () => {
        throw new Error('connection refused')
      })
      const hostOnInit = await initWith(instance)

      expect(hostOnInit).toHaveBeenCalled()
      expect(instance.logger.warn).not.toHaveBeenCalled()
      expect(instance.logger.debug).toHaveBeenCalledTimes(1)
      expect(instance.logger.debug.mock.calls[0][0]).toContain('connection refused')
    })

    test('a disabled plugin leaves onInit to the host', async () => {
      const instance = fakePayload(async () => null)
      const hostOnInit = await initWith(instance, { disabled: true })

      expect(hostOnInit).toHaveBeenCalled()
      expect(instance.logger.warn).not.toHaveBeenCalled()
    })
  })

  // The checkout claim on a cart and the release of a cancelled order are statements
  // written straight to the document's row (claimUpdate), which a collection with drafts
  // does not read from, and claimUpdate refuses such a collection on every call.
  describe('collections the plugin claims on must not have drafts', () => {
    const build = (options: Parameters<typeof payloadEcommerce>[0]) =>
      payloadEcommerce(options)({ collections: [] } as any)

    const withDrafts =
      (versions: unknown) =>
      (collection: any): any => ({ ...collection, versions })

    test.each([
      ['versions: { drafts: true }', { drafts: true }],
      ['versions: { drafts: { autosave: true } }', { drafts: { autosave: true } }],
    ])('the config is refused when carts or orders have %s', (_label, versions) => {
      expect(() => build({ collections: { carts: withDrafts(versions) } })).toThrow(
        /@xtr-dev\/payload-ecommerce: collection "carts" has drafts enabled \(versions\.drafts\).*createOrderFromCart claims a cart.*Remove `versions\.drafts` from "carts"/s,
      )
      expect(() => build({ collections: { orders: withDrafts(versions) } })).toThrow(
        /collection "orders" has drafts enabled \(versions\.drafts\).*gives its stock and coupon use back exactly once.*Remove `versions\.drafts` from "orders"/s,
      )
    })

    test('the error names a renamed collection by its own slug', () => {
      expect(() =>
        build({ collections: { carts: (cart) => ({ ...cart, slug: 'baskets', versions: { drafts: true } }) } }),
      ).toThrow(/collection "baskets" has drafts enabled/)
    })

    test.each([
      ['versions: true', true],
      ['versions: { drafts: false }', { drafts: false }],
      ['versions: { maxPerDoc: 5 }', { maxPerDoc: 5 }],
    ])('%s, which keeps versions without drafts, is accepted', (_label, versions) => {
      expect(() =>
        build({ collections: { carts: withDrafts(versions), orders: withDrafts(versions) } }),
      ).not.toThrow()
    })

    test('drafts on products, categories and coupons are accepted: nothing is claimed there', () => {
      const drafts = withDrafts({ drafts: true })
      expect(() => build({ collections: { categories: drafts, coupons: drafts, products: drafts } })).not.toThrow()
    })

    test('a disabled plugin still refuses drafts on carts, which createOrderFromCart claims, and accepts them on orders', () => {
      const drafts = withDrafts({ drafts: true })
      expect(() => build({ collections: { carts: drafts }, disabled: true })).toThrow(
        /collection "carts" has drafts enabled/,
      )
      expect(() => build({ collections: { orders: drafts }, disabled: true })).not.toThrow()
    })

    // A plugin listed after this one sees the collections and can still turn drafts on.
    test.each([
      ['carts', false],
      ['orders', false],
      ['carts', true],
    ])('startup is refused when %s got drafts after the plugin was applied (disabled: %s), before the host onInit runs', async (slug, disabled) => {
      const hostOnInit = vi.fn(async () => undefined)
      const built = payloadEcommerce({ disabled })({ collections: [], onInit: hostOnInit } as any)
      const instance = {
        collections: { [slug]: { config: { versions: { drafts: { autosave: false }, maxPerDoc: 100 } } } },
        db: { name: 'sqlite', beginTransaction: async () => 'transaction', rollbackTransaction: async () => undefined },
        logger: { debug: vi.fn(), warn: vi.fn() },
      }

      await expect(built.onInit?.(instance as any)).rejects.toThrow(
        new RegExp(`collection "${slug}" has drafts enabled \\(versions\\.drafts\\)`),
      )
      expect(hostOnInit).not.toHaveBeenCalled()
    })

    // claimUpdate's refusal is a plain Error. Taken for "no atomic statement for this
    // database", it would send the claim down the read-then-write path, which is the
    // one thing that must not happen silently on a collection where it cannot work.
    test('a refused claim is thrown as it is, not answered with the read-then-write fallback', async () => {
      const product = await payload.create({
        collection: 'products',
        data: { inventory: { quantity: 3, trackQuantity: true }, price: 5, status: 'active', title: `Drafts ${Date.now()}` },
      })
      const cart = await getEcommerce(payload).cart.addToCart({
        productId: product.id,
        quantity: 1,
        sessionId: `drafts-${Date.now()}`,
      })
      const order = await payload.create({
        collection: 'orders',
        data: {
          items: [{ price: 5, product: product.id, quantity: 1, total: 5 }],
          shippingAddress: { address1: '1 Main Street', city: 'Amsterdam', country: 'NL', firstName: 'A', lastName: 'B' },
          subtotal: 5,
        },
      })
      const warn = vi.spyOn(payload.logger, 'warn').mockImplementation(() => undefined)
      const configs = [payload.collections.carts.config, payload.collections.orders.config] as any[]
      const stored = configs.map((collection) => collection.versions)

      try {
        for (const collection of configs) {
          collection.versions = { drafts: { autosave: false }, maxPerDoc: 100 }
        }

        await expect(claimCartForCheckout(payload, { cartId: cart.id, cartsSlug: 'carts' })).rejects.toThrow(
          /collection "carts" has drafts enabled/,
        )
        await expect(
          claimOrderRelease(payload, { flag: 'inventoryReduced', orderId: order.id, ordersSlug: 'orders' }),
        ).rejects.toThrow(/collection "orders" has drafts enabled/)
        expect(warn.mock.calls.map(([message]) => String(message)).filter((message) => message.includes('No atomic'))).toEqual([])
      } finally {
        configs.forEach((collection, index) => {
          collection.versions = stored[index]
        })
        warn.mockRestore()
      }

      // Nothing was written by either refused claim.
      expect((await payload.findByID({ id: cart.id, collection: 'carts', depth: 0 })).checkoutClaimedAt ?? null).toBeNull()
      expect((await payload.findByID({ id: order.id, collection: 'orders', depth: 0 })).inventoryReduced).toBe(true)
    })
  })
})
