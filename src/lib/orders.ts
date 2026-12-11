import type { PaginatedDocs, Payload } from 'payload'

import type { HelperAccessOptions } from './access.js'
import type { UntypedDocument } from './documents.js'
import type { CartOwner } from './cart.js'
import type { OrderResult } from './orderResult.js'
import type { DocumentId } from './relationships.js'
import type { EcommerceSlugs } from './slugs.js'
import type { PricedProduct } from './pricing.js'
import type { OrderTotalParts } from './totals.js'

import { resolveLocalApiAccess } from './access.js'
import { isCartOwnedBy } from './cart.js'
import { isCartExpired } from './cartExpiry.js'
import { createCouponHelpers } from './coupons.js'
import { toDocumentId } from './ids.js'
import { getRoundMoney } from './money.js'
import { matchesOrderAccessToken } from './orderAccessToken.js'
import { OrderRejectedError } from './orderRejection.js'
import { toOrderResults } from './orderResult.js'
import { resolveUnitPrice } from './pricing.js'
import { findLineProblem } from './products.js'
import { getRelationshipId } from './relationships.js'
import { calculateOrderTotal } from './totals.js'

/** An order's shipping or billing address. */
export interface OrderAddress {
  firstName: string
  lastName: string
  address1: string
  address2?: string
  city: string
  /** State or province; leave out for countries that do not use one. */
  state?: string
  /** Leave out for countries without postal codes. */
  postalCode?: string
  country: string
  phone?: string
}

export interface CreateOrderFromCartParams {
  cartId: DocumentId
  /**
   * Whose cart this must be. When given, a cart that belongs to another user or guest
   * session is refused like a cart that does not exist (`Cart is empty or not found`).
   * Pass it whenever `cartId` comes from a request. Without it the cart is not checked.
   */
  owner?: CartOwner
  /**
   * The order's address, amounts and statuses. Build it in server code. Only the lines
   * are protected against a wrong value: they are priced from the products, and a
   * `subtotal` that disagrees with them is refused. `tax`, `shipping`, `discount`,
   * `status` and `paymentStatus` are stored as passed, so a value copied from a request
   * body lets the visitor choose what they pay or mark their own order as paid.
   */
  orderData: {
    shippingAddress: OrderAddress
    /** Defaults to the shipping address. */
    billingAddress?: OrderAddress
    /**
     * Email address to reach the customer at, stored on the order as `customerEmail`.
     * Pass it for a guest cart, whose order has no user to look an address up from.
     */
    customerEmail?: string
    paymentMethod?: string
    notes?: string
    /**
     * Leave it out: the subtotal is always the sum of the cart's lines at the products'
     * current prices. A value is only compared with that sum (both rounded with the
     * plugin's `roundMoney`), and the order is rejected when they differ, which tells a
     * checkout that the amount it showed or charged is out of date.
     */
    subtotal?: number
    /**
     * Tax amount, used when the plugin has no `calculateTax` hook. Stored as passed:
     * compute it on the server, never take it from the client.
     */
    tax?: number
    /** Shipping cost. Stored as passed: compute it on the server, never take it from the client. */
    shipping?: number
    /**
     * Manual discount amount, lowered to the subtotal when it is larger. Ignored when a
     * coupon is given: the coupon sets the discount. Decide it on the server, never take
     * it from the client.
     */
    discount?: number
    /** Id of the coupon to apply. The order is rejected when the coupon is not valid for it. */
    coupon?: DocumentId
    /** Code of the coupon to apply, as an alternative to `coupon`. */
    couponCode?: string
    /**
     * Order status, `pending` by default. Stored as passed, so it must never come from
     * the client.
     */
    status?: string
    /**
     * Payment status, `pending` by default. Stored as passed: set `paid` only from your
     * own record of the payment, never from the client.
     */
    paymentStatus?: string
  }
}

export interface UpdateOrderStatusParams {
  orderId: DocumentId
  status: 'pending' | 'processing' | 'shipped' | 'delivered' | 'cancelled' | 'refunded'
  trackingNumber?: string
  trackingUrl?: string
}

/**
 * Which order a visitor asks for and the access token they present for it. Give exactly
 * one of `orderId` and `orderNumber`; both usually come straight from a URL, so any value
 * is accepted and one that cannot belong to an order simply finds nothing.
 */
export interface GetOrderByTokenParams {
  orderId?: unknown
  orderNumber?: unknown
  /** The token from the visitor's link. */
  token: unknown
}

/**
 * The helpers of `getEcommerce(payload).orders`. `TOrder` is the type of an order document.
 *
 * Every helper that returns an order returns an `OrderResult`: the order's own fields,
 * `user` and `coupon` as ids, and per line a short product (id, title, slug, SKU and
 * pictures). The user document, the coupon document and the products' prices, variants
 * and stock are never part of it, so the result can be sent to the order's customer. To
 * get the full documents, read the order yourself:
 * `payload.findByID({ collection: 'orders', id, depth: 2 })`.
 */
export interface OrderHelpers<TOrder = UntypedDocument> {
  /**
   * The total an order with these amounts will get: subtotal − discount + tax + shipping,
   * never negative, rounded with the plugin's `roundMoney` option. Use it to show a total
   * before the order exists, for example on a cart or checkout page.
   */
  calculateTotal: (parts: OrderTotalParts) => number
  /**
   * Creates an order from a cart and empties the cart. Throws when the cart is missing,
   * expired or empty, and when the order is rejected: for its stock, for its coupon, or
   * for a line whose product is no longer `active` or whose variant the product does not
   * have, or for an `orderData.subtotal` that is not the subtotal of the cart's lines.
   * Such a rejection is an `OrderRejectedError`; `getOrderRejection(error)` returns its
   * cause.
   *
   * The lines are priced from the products and the total is computed, but
   * `orderData.tax`, `shipping`, `discount`, `status` and `paymentStatus` are stored as
   * passed. They are for your server code to decide and must never be copied from a
   * request.
   *
   * The returned order includes its `accessToken`, also when the helpers were created
   * with `overrideAccess: false`: the caller is the server code that just placed the
   * order, and needs the token to build the customer's link to it (see `getOrderByToken`).
   * Leave the token out of anything you send to a browser other than that link.
   */
  createOrderFromCart: (params: CreateOrderFromCartParams) => Promise<OrderResult<TOrder>>
  /**
   * Returns the order with this id or order number when `token` is its `accessToken`, and
   * `null` otherwise. A wrong token, an order that does not exist and an order without a
   * token all give `null`, so ids and order numbers cannot be probed. The token is
   * compared in constant time.
   *
   * This is how a guest reaches their order: the token is on the order
   * `createOrderFromCart` returns, and goes into the link you give the customer. It always
   * reads with full access, also for helpers created with `overrideAccess: false`,
   * because presenting the token is the permission.
   */
  getOrderByToken: (params: GetOrderByTokenParams) => Promise<null | OrderResult<TOrder>>
  /** Returns the order. Throws when it does not exist. */
  getOrder: (orderId: DocumentId) => Promise<OrderResult<TOrder>>
  /** Returns a page of the customer's orders, newest first. */
  getUserOrders: (userId: DocumentId) => Promise<PaginatedDocs<OrderResult<TOrder>>>
  /** Sets the order's status and, when given, its tracking number and URL. */
  updateOrderStatus: (params: UpdateOrderStatusParams) => Promise<OrderResult<TOrder>>
}

export const createOrderHelpers = <TOrder = UntypedDocument>(
  payload: Payload,
  slugs: EcommerceSlugs,
  accessOptions: HelperAccessOptions = {},
): OrderHelpers<TOrder> => {
  const { carts: cartsSlug, orders: ordersSlug, products: productsSlug } = slugs
  const { caller, trusted } = resolveLocalApiAccess(accessOptions)

  // Orders are read and written at depth 0 below and shaped here, so no helper returns a
  // populated user, coupon or product (see toOrderResults).
  const toResults = async (orders: UntypedDocument[]) =>
    await toOrderResults(payload, productsSlug, trusted, orders)
  const toResult = async (order: UntypedDocument) => (await toResults([order]))[0]

  /**
   * Creates an order from a cart and empties the cart.
   *
   * The cart is read on behalf of the caller, so with `overrideAccess: false` a user can
   * only check out their own cart. Everything after that is the plugin's own work and
   * bypasses access control: pricing the lines from the products, looking up the coupon,
   * creating the order (the default access rules let nobody but an admin create one
   * through the API) and emptying the cart.
   */
  const createOrderFromCart = async (params: CreateOrderFromCartParams) => {
    const { orderData } = params
    // Ids may arrive as text (from a URL or a JSON body); see toDocumentId.
    const cartId = toDocumentId(payload, cartsSlug, params.cartId)

    // `orderData` is required by the type, but callers written in JavaScript, or for a
    // release that took the address next to `cartId`, can still arrive without it. They
    // get told where the address goes instead of a failed field validation later on.
    const { billingAddress, notes, paymentMethod, shippingAddress } = (orderData ?? {}) as Partial<
      CreateOrderFromCartParams['orderData']
    >

    if (!shippingAddress) {
      throw new Error('Shipping address is required: pass it as orderData.shippingAddress')
    }

    const cart = await payload.findByID({
      ...caller,
      collection: cartsSlug,
      id: cartId,
      depth: 2,
      disableErrors: true,
    })

    // An expired cart is treated as absent everywhere, but gets its own message here so a
    // checkout can tell the customer why the order was not placed.
    if (cart && isCartExpired(cart)) {
      throw new Error('Cart has expired')
    }

    // A cart of someone else is answered like a missing one, so a cart id cannot be
    // probed for whether it exists.
    if (
      !cart ||
      !cart.items ||
      cart.items.length === 0 ||
      (params.owner !== undefined && !isCartOwnedBy(payload, slugs, cart, params.owner))
    ) {
      throw new Error('Cart is empty or not found')
    }

    // Line totals and their sum are rounded like the cart's subtotal (see the carts
    // collection), so the order matches the cart it was made from.
    const roundMoney = getRoundMoney(payload)
    const items = []
    let calculatedSubtotal = 0

    for (const item of cart.items) {
      const productId = getRelationshipId(item.product)

      if (productId === undefined) {
        throw new Error('Cart contains an item without a product')
      }

      // The product is read again here, in full and with the plugin's own access, even
      // though the cart was read with depth 2: what was populated there is what the
      // caller may see of the product, which can lack the status, variants or price (a
      // customer cannot read a draft at all), and those decide whether and at what price
      // the line is sold.
      const product = await payload.findByID({
        ...trusted,
        collection: productsSlug,
        id: productId,
        depth: 0,
        disableErrors: true,
      })

      if (!product) {
        throw new Error(`Product not found: ${productId}`)
      }

      // The cart refuses such lines when they are added, but a product can be archived
      // and a variant renamed or removed while it sits in a cart. The order is refused
      // rather than created without the line, so the customer sees what changed.
      const problem = findLineProblem(product, productId, item.variant, { requireActive: true })
      if (problem) {
        throw new OrderRejectedError({
          collection: ordersSlug,
          message: problem.message,
          path: 'items',
          rejection: problem.rejection,
          req: trusted.req,
        })
      }

      // The same function prices the cart's subtotal, so a variant's own price is used here too.
      const price = resolveUnitPrice(product as PricedProduct, item.variant)
      const total = roundMoney(price * item.quantity)

      items.push({
        product: productId,
        variant: item.variant,
        quantity: item.quantity,
        price,
        total,
      })

      calculatedSubtotal += total
    }

    const subtotal = roundMoney(calculatedSubtotal)

    // The subtotal is never taken from the caller. One that is passed anyway is compared
    // with the lines as priced above, and a difference refuses the order: the caller
    // showed or charged an amount that is no longer right (a price changed after the cart
    // was saved), or forwarded a value from a request. Both sides are rounded the same
    // way, so a sum that only differs by floating point noise is not a mismatch.
    const passedSubtotal: unknown = orderData.subtotal
    if (
      passedSubtotal !== undefined &&
      passedSubtotal !== null &&
      (typeof passedSubtotal !== 'number' || roundMoney(passedSubtotal) !== subtotal)
    ) {
      throw new OrderRejectedError({
        collection: ordersSlug,
        message: `Subtotal ${String(passedSubtotal)} does not match the subtotal of the cart lines (${subtotal})`,
        path: 'subtotal',
        rejection: {
          type: 'amount',
          reason: 'subtotal_mismatch',
          expected: subtotal,
          received: passedSubtotal as number,
        },
        req: trusted.req,
      })
    }

    const tax = orderData.tax ?? 0
    const shipping = orderData.shipping ?? 0
    // A manual discount takes off at most the subtotal, as a coupon does. The orders
    // collection applies the same bound; it is repeated here for a shop that runs the
    // plugin with `disabled: true`, where that collection's hooks do not run. A negative
    // amount is passed on unchanged and fails the field's validation.
    const discount =
      typeof orderData.discount === 'number' ? Math.min(orderData.discount, subtotal) : (orderData.discount ?? 0)
    const status = orderData.status || 'pending'

    // The coupon's rules, discount and free shipping are applied by the orders collection
    // when the order is created; here a code only has to be turned into the coupon's id.
    let couponId = toDocumentId(payload, slugs.coupons, orderData.coupon)
    if (couponId === undefined && orderData.couponCode) {
      const coupon = await createCouponHelpers(payload, slugs, accessOptions).findCouponByCode(
        orderData.couponCode,
      )
      if (!coupon) {
        throw new OrderRejectedError({
          collection: ordersSlug,
          message: `Coupon not found: ${orderData.couponCode}`,
          path: 'coupon',
          rejection: { type: 'coupon', reason: 'not_found' },
          req: trusted.req,
        })
      }
      couponId = coupon.id
    }
    const paymentStatus = orderData.paymentStatus || 'pending'

    const order = await payload.create({
      ...trusted,
      collection: ordersSlug,
      depth: 0,
      data: {
        user: getRelationshipId(cart.user),
        customerEmail: orderData.customerEmail,
        items,
        subtotal,
        tax,
        shipping,
        discount,
        shippingAddress,
        billingAddress: billingAddress || shippingAddress,
        paymentMethod,
        notes,
        status,
        paymentStatus,
        coupon: couponId,
      },
    })

    await payload.update({
      ...trusted,
      collection: cartsSlug,
      id: cartId,
      data: { items: [] },
    })

    return await toResult(order)
  }

  const updateOrderStatus = async ({
    orderId,
    status,
    trackingNumber,
    trackingUrl,
  }: UpdateOrderStatusParams) => {
    const updateData: any = { status }

    if (trackingNumber) {
      updateData.trackingNumber = trackingNumber
    }

    if (trackingUrl) {
      updateData.trackingUrl = trackingUrl
    }

    return await toResult(
      await payload.update({
        ...caller,
        collection: ordersSlug,
        id: toDocumentId(payload, ordersSlug, orderId),
        data: updateData,
        depth: 0,
      }),
    )
  }

  const getOrder = async (orderId: DocumentId) => {
    return await toResult(
      await payload.findByID({
        ...caller,
        collection: ordersSlug,
        id: toDocumentId(payload, ordersSlug, orderId),
        depth: 0,
      }),
    )
  }

  const getOrderByToken = async ({ orderId, orderNumber, token }: GetOrderByTokenParams) => {
    const isKey = (value: unknown): value is DocumentId =>
      (typeof value === 'string' && value !== '') || typeof value === 'number'

    // Without a usable token nothing can match, so the database is not asked at all.
    if (typeof token !== 'string' || token === '' || isKey(orderId) === isKey(orderNumber)) {
      return null
    }

    let order: null | UntypedDocument = null
    try {
      const { docs } = await payload.find({
        ...trusted,
        collection: ordersSlug,
        depth: 0,
        limit: 1,
        pagination: false,
        where: isKey(orderId)
          ? { id: { equals: toDocumentId(payload, ordersSlug, orderId) } }
          : { orderNumber: { equals: String(orderNumber) } },
      })
      order = docs[0] ?? null
    } catch {
      // The id came from a URL; one that is not a valid id for this database (text where
      // a number is expected, a malformed ObjectId) makes the query fail instead of
      // finding nothing. To the visitor that is the same as an order that does not exist.
      return null
    }

    return order && matchesOrderAccessToken(order, token) ? await toResult(order) : null
  }

  const getUserOrders = async (userId: DocumentId) => {
    const page = await payload.find({
      ...caller,
      collection: ordersSlug,
      where: {
        user: {
          equals: toDocumentId(payload, slugs.users, userId),
        },
      },
      sort: '-createdAt',
      depth: 0,
    })

    return { ...page, docs: await toResults(page.docs) }
  }

  /**
   * The total an order with these amounts will get: subtotal − discount + tax + shipping,
   * never negative, rounded with the plugin's `roundMoney` option. Use it to show a total
   * before the order exists, for example on a cart or checkout page.
   */
  const calculateTotal = (parts: OrderTotalParts): number =>
    calculateOrderTotal(parts, getRoundMoney(payload))

  const helpers: OrderHelpers = {
    calculateTotal,
    createOrderFromCart,
    updateOrderStatus,
    getOrder,
    getOrderByToken,
    getUserOrders,
  }

  // The Local API only knows the orders slug as a string, so it returns untyped documents.
  // The object above is checked against the helper signatures with that untyped
  // document; which document type the collection really has is the caller's word.
  return helpers as unknown as OrderHelpers<TOrder>
}
