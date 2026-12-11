import type { Payload, PayloadRequest } from 'payload'

import type { HelperAccessOptions } from './access.js'
import type { EcommerceDocument, EcommerceDocumentTypes, UntypedDocument } from './documents.js'
import type { DocumentId } from './relationships.js'
import type { CustomerSafeOptions, FullDocumentOptions } from './resultOptions.js'
import type { EcommerceSlugs } from './slugs.js'

import { resolveLocalApiAccess } from './access.js'
import { adjustCouponUsage } from './atomic.js'
import { toDocumentId } from './ids.js'
import { getRoundMoney } from './money.js'
import { isSameDocument } from './relationships.js'
import { wantsFullDocument } from './resultOptions.js'

export interface ValidateCouponParams {
  code: string
  /** Order subtotal before discount, tax and shipping. */
  cartTotal: number
  /**
   * Customer placing the order. A coupon with a `customerLimit` can only be used by a
   * known customer, so without it such a coupon is refused with `customer_required`.
   */
  userId?: DocumentId
  /** Products in the cart; needed for coupons restricted to products. */
  productIds?: DocumentId[]
  /** Categories of the products in the cart; needed for coupons restricted to categories. */
  categoryIds?: DocumentId[]
}

/**
 * Why a coupon was refused, for code that words its own message or reacts to the cause:
 *
 * - `not_found`: no coupon has this code.
 * - `inactive`: the coupon's status is `inactive`.
 * - `not_yet_valid`: `validFrom` is in the future.
 * - `expired`: `validUntil` has passed, or the coupon's status is `expired`.
 * - `usage_limit`: `usageCount` has reached `usageLimit`.
 * - `customer_required`: the coupon has a `customerLimit` and no customer was given, so
 *   the limit cannot be checked. Ask the visitor to sign in.
 * - `customer_limit`: the customer's orders with this coupon have reached `customerLimit`.
 * - `min_purchase`: the subtotal is below `minPurchase` (also reported on the result).
 * - `not_applicable`: the coupon is restricted to products or categories and the cart
 *   has none of them.
 */
export type CouponRefusalReason =
  | 'customer_limit'
  | 'customer_required'
  | 'expired'
  | 'inactive'
  | 'min_purchase'
  | 'not_applicable'
  | 'not_found'
  | 'not_yet_valid'
  | 'usage_limit'

/**
 * What a coupon does to a cart, or why it is refused. `valid` tells the two apart, and
 * narrows the type: an accepted coupon always has `coupon`, a refusal always has `reason`.
 *
 * `TCoupon` is the type of a coupon document. It defaults to the type the host's
 * generated Payload types give the `coupons` collection.
 */
export type ApplyCouponResult<TCoupon = EcommerceDocument<EcommerceDocumentTypes, 'coupons'>> =
  | AcceptedCouponResult<TCoupon>
  | RefusedCouponResult<TCoupon>

export interface AcceptedCouponResult<TCoupon = UntypedDocument> {
  valid: true
  /**
   * Amount to take off the subtotal, rounded with the plugin's `roundMoney` option (two
   * decimals by default). Never more than `cartTotal`, and 0 for a free
   * shipping coupon, whose effect is reported by `freeShipping` instead.
   */
  discount: number
  /** True when the coupon is of type `freeShipping`: the order ships for 0. */
  freeShipping: boolean
  /** The coupon document. */
  coupon: TCoupon
  // The refusal fields are declared as absent, so code that reads them without checking
  // `valid` first still compiles.
  error?: undefined
  reason?: undefined
  minPurchase?: undefined
}

export interface RefusedCouponResult<TCoupon = UntypedDocument> {
  valid: false
  /** Always 0. */
  discount: number
  /** Always false. */
  freeShipping: boolean
  /**
   * English description of the refusal, for logs. To show a customer a message, word it
   * from `reason`.
   */
  error: string
  reason: CouponRefusalReason
  /**
   * The coupon's minimum subtotal, as stored (in the shop's money unit). Only set when
   * `reason` is `min_purchase`, so a message can name the amount in the shop's own format.
   */
  minPurchase?: number
  /**
   * The coupon document, for every reason except `not_found`, so a refusal can be worded
   * without looking the coupon up again.
   */
  coupon?: TCoupon
}

/** What a coupon does: a percentage of the subtotal, a fixed amount, or free shipping. */
export type CouponType = 'fixed' | 'freeShipping' | 'percentage'

/**
 * What `validateCoupon` returns by default: whether a code can be used for a cart and
 * what it takes off, or why it is refused. It can be sent as it is to whoever typed the
 * code.
 *
 * It is built by copying the fields named here, so the coupon document's other fields
 * are not in it: how often the coupon was used, its usage and per-customer limits, its
 * dates, its maximum discount, the products and categories it is restricted to, the
 * shop's internal description, and any field a host added to the coupons collection.
 * The coupon's id is left out as well; `createOrderFromCart` takes the code
 * (`orderData.couponCode`).
 */
export type CouponPreview = AcceptedCouponPreview | RefusedCouponPreview

export interface AcceptedCouponPreview {
  valid: true
  /** The code as stored (upper case). */
  code: string
  type: CouponType
  /**
   * The coupon's own value: the percentage for `percentage`, the amount for `fixed`.
   * Absent for `freeShipping`. What it comes to for this cart is `discount`.
   */
  value?: number
  /**
   * Amount to take off the subtotal, rounded with the plugin's `roundMoney` option. Never
   * more than `cartTotal`, and 0 for a free shipping coupon.
   */
  discount: number
  /** True when the coupon is of type `freeShipping`: the order ships for 0. */
  freeShipping: boolean
  // The refusal fields are declared as absent, so code that reads them without checking
  // `valid` first still compiles.
  error?: undefined
  reason?: undefined
  minPurchase?: undefined
}

export interface RefusedCouponPreview {
  valid: false
  /** The code as stored, or as it was looked up (trimmed, upper case) when no coupon has it. */
  code: string
  reason: CouponRefusalReason
  /**
   * English description of the refusal, for logs. To show a customer a message, word it
   * from `reason`.
   */
  error: string
  /** Always 0. */
  discount: number
  /** Always false. */
  freeShipping: boolean
  /**
   * The coupon's minimum subtotal. Only set when `reason` is `min_purchase`, so a message
   * can tell the customer how much more to order.
   */
  minPurchase?: number
  // Declared as absent for the same reason as the refusal fields of an accepted preview.
  type?: undefined
  value?: undefined
}

const COUPON_TYPES: readonly unknown[] = ['fixed', 'freeShipping', 'percentage']

/** A coupon code in the form it is stored and looked up in: trimmed, upper case. */
const normalizeCouponCode = (code: unknown): string => (typeof code === 'string' ? code.trim().toUpperCase() : '')

/**
 * Reduces the outcome of `evaluateCoupon` to a `CouponPreview`. `requestedCode` is the
 * code that was looked up, reported when no coupon has it.
 *
 * Each field is copied by name and nothing is spread from the coupon document, so a
 * field this function does not name cannot appear in the result, whoever added it to the
 * collection.
 */
export const toCouponPreview = (result: ApplyCouponResult<any>, requestedCode: unknown): CouponPreview => {
  const coupon: Record<string, unknown> | undefined =
    typeof result.coupon === 'object' && result.coupon !== null ? result.coupon : undefined
  const code = typeof coupon?.code === 'string' ? coupon.code : normalizeCouponCode(requestedCode)

  if (!result.valid) {
    return {
      valid: false,
      code,
      reason: result.reason,
      error: result.error,
      discount: 0,
      freeShipping: false,
      ...(typeof result.minPurchase === 'number' ? { minPurchase: result.minPurchase } : {}),
    }
  }

  // `evaluateCoupon` gives any type it does not know a discount of 0 and no free
  // shipping, which is what a fixed coupon worth nothing does.
  const type = (COUPON_TYPES.includes(coupon?.type) ? coupon?.type : 'fixed') as CouponType

  return {
    valid: true,
    code,
    type,
    ...(type !== 'freeShipping' && typeof coupon?.value === 'number' ? { value: coupon.value } : {}),
    discount: result.discount,
    freeShipping: result.freeShipping,
  }
}

export interface EvaluateCouponParams extends Omit<ValidateCouponParams, 'code'> {
  /** Slug of the orders collection, used to count a customer's earlier uses. */
  ordersSlug?: string
  /** Request whose transaction the per-customer count should run in. */
  req?: PayloadRequest
}

/**
 * Order statuses in which an order no longer holds its stock or its use of a coupon.
 */
export const RELEASED_ORDER_STATUSES = ['cancelled', 'refunded']

const rejected = (
  reason: CouponRefusalReason,
  error: string,
  details: Pick<RefusedCouponResult<any>, 'coupon' | 'minPurchase'> = {},
): RefusedCouponResult<any> => ({
  valid: false,
  discount: 0,
  freeShipping: false,
  error,
  reason,
  ...details,
})

/**
 * Decides whether a coupon document can be used for an order and what it does to it.
 *
 * This is the single implementation of the coupon rules. `validateCoupon` uses it to
 * preview a coupon by code, and the orders collection uses it when an order is created
 * with a coupon, so a preview and the order that follows always agree.
 *
 * Rules, in order: status must be `active`; now must be within `validFrom`/`validUntil`;
 * `usageCount` must be below `usageLimit`; the customer's orders with this coupon must be
 * below `customerLimit` (cancelled and refunded orders do not count; without a `userId`
 * the orders cannot be counted, so a coupon with a `customerLimit` is refused);
 * `cartTotal` must reach
 * `minPurchase`; and when the coupon is restricted to products and/or categories, the
 * cart must contain at least one matching product for each restriction that is set.
 * A limit of 0 or an empty restriction means "no limit".
 *
 * A refusal carries the first rule that failed as `reason` (see `CouponRefusalReason`).
 *
 * A restricted percentage or fixed coupon still discounts the whole `cartTotal`, not only
 * the matching lines.
 */
export const evaluateCoupon = async (
  payload: Payload,
  coupon: any,
  {
    cartTotal,
    userId,
    productIds = [],
    categoryIds = [],
    ordersSlug = 'orders',
    req,
  }: EvaluateCouponParams,
): Promise<ApplyCouponResult<any>> => {
  if (!coupon) {
    return rejected('not_found', 'Coupon not found')
  }

  // The coupons collection sets the status to `expired` when a coupon is saved after its
  // `validUntil`, so that status is the same refusal as the date check below, with the
  // same reason and message.
  if (coupon.status === 'expired') {
    return rejected('expired', 'Coupon has expired', { coupon })
  }

  if (coupon.status !== 'active') {
    return rejected('inactive', 'Coupon is not active', { coupon })
  }

  const now = new Date()

  if (coupon.validFrom && new Date(coupon.validFrom) > now) {
    return rejected('not_yet_valid', 'Coupon is not yet valid', { coupon })
  }

  if (coupon.validUntil && new Date(coupon.validUntil) < now) {
    return rejected('expired', 'Coupon has expired', { coupon })
  }

  if (coupon.usageLimit && (coupon.usageCount || 0) >= coupon.usageLimit) {
    return rejected('usage_limit', 'Coupon usage limit reached', { coupon })
  }

  if (coupon.customerLimit) {
    // A per-customer limit is counted over the customer's orders. A guest has no orders
    // to count, so letting the coupon through would make the limit unlimited for anyone
    // who is not signed in.
    if (userId === undefined || userId === null) {
      return rejected('customer_required', 'Coupon can only be used by a signed-in customer', { coupon })
    }

    const { totalDocs } = await payload.count({
      collection: ordersSlug,
      // Counts all of the customer's orders, whoever is asking.
      overrideAccess: true,
      req,
      where: {
        and: [
          { user: { equals: userId } },
          { coupon: { equals: coupon.id } },
          // A cancelled or refunded order gave its use of the coupon back.
          { status: { not_in: RELEASED_ORDER_STATUSES } },
        ],
      },
    })

    if (totalDocs >= coupon.customerLimit) {
      return rejected('customer_limit', 'Customer usage limit reached', { coupon })
    }
  }

  if (coupon.minPurchase && cartTotal < coupon.minPurchase) {
    return rejected('min_purchase', `Minimum purchase amount of ${coupon.minPurchase} required`, {
      coupon,
      minPurchase: coupon.minPurchase,
    })
  }

  if (coupon.appliesToProducts && coupon.appliesToProducts.length > 0) {
    const hasApplicableProduct = productIds.some((id) =>
      coupon.appliesToProducts.some((product: unknown) => isSameDocument(product, id)),
    )

    if (!hasApplicableProduct) {
      return rejected('not_applicable', 'Coupon does not apply to products in cart', { coupon })
    }
  }

  if (coupon.appliesToCategories && coupon.appliesToCategories.length > 0) {
    const hasApplicableCategory = categoryIds.some((id) =>
      coupon.appliesToCategories.some((category: unknown) => isSameDocument(category, id)),
    )

    if (!hasApplicableCategory) {
      return rejected('not_applicable', 'Coupon does not apply to product categories in cart', { coupon })
    }
  }

  if (coupon.type === 'freeShipping') {
    return { valid: true, discount: 0, freeShipping: true, coupon }
  }

  let discount = 0

  if (coupon.type === 'percentage') {
    discount = (cartTotal * (coupon.value || 0)) / 100
    if (coupon.maxDiscount && discount > coupon.maxDiscount) {
      discount = coupon.maxDiscount
    }
  } else if (coupon.type === 'fixed') {
    discount = coupon.value || 0
  }

  // A fixed coupon worth more than the cart, or a percentage above 100, takes the
  // subtotal down to 0 at most; it never turns into credit against tax or shipping.
  // The amount is rounded to the shop's money unit before it is capped, so that rounding
  // up can never make the discount larger than the cart.
  discount = Math.min(Math.max(0, getRoundMoney(payload)(discount)), Math.max(0, cartTotal))

  return { valid: true, discount, freeShipping: false, coupon }
}

/**
 * The helpers of `getEcommerce(payload).coupons`. `TCoupon` is the type of a coupon document.
 *
 * `validateCoupon` and `applyCoupon` return a `CouponPreview` by default, which is safe
 * to send to whoever typed the code. With `{ fullDocument: true }` they return an
 * `ApplyCouponResult` with the whole coupon document. The other helpers are bookkeeping
 * for server code and always return the coupon document, which must not be sent to a
 * browser.
 */
export interface CouponHelpers<TCoupon = UntypedDocument> {
  /** `validateCoupon` with positional arguments. */
  applyCoupon: {
    (
      code: string,
      cartTotal: number,
      userId: DocumentId | undefined,
      productIds: DocumentId[] | undefined,
      categoryIds: DocumentId[] | undefined,
      options: FullDocumentOptions,
    ): Promise<ApplyCouponResult<TCoupon>>
    (
      code: string,
      cartTotal: number,
      userId?: DocumentId,
      productIds?: DocumentId[],
      categoryIds?: DocumentId[],
      options?: CustomerSafeOptions,
    ): Promise<CouponPreview>
  }
  /**
   * Gives back one use of a coupon (never below 0) and returns the coupon document. The
   * orders collection calls this when an order with a coupon is cancelled or refunded.
   */
  decrementCouponUsage: (id: DocumentId, options?: { req?: PayloadRequest }) => Promise<TCoupon>
  /**
   * Finds a coupon by its code and returns the coupon document, or null when no coupon
   * has it. Codes are stored in upper case and matched ignoring case.
   */
  findCouponByCode: (code: string) => Promise<null | TCoupon>
  /**
   * Counts one use of a coupon in a single atomic step and returns the coupon document.
   * Throws when the coupon's `usageLimit` is already reached or the coupon does not
   * exist. The orders collection calls this for every order created with a coupon, so
   * call it yourself only for uses that are not orders.
   */
  incrementCouponUsage: (id: DocumentId, options?: { req?: PayloadRequest }) => Promise<TCoupon>
  /**
   * Previews a coupon for a cart without using it. Creating an order with the same code
   * (`orderData.couponCode`) applies the same rules again.
   */
  validateCoupon: {
    (params: ValidateCouponParams, options: FullDocumentOptions): Promise<ApplyCouponResult<TCoupon>>
    (params: ValidateCouponParams, options?: CustomerSafeOptions): Promise<CouponPreview>
  }
}

export const createCouponHelpers = <TCoupon = UntypedDocument>(
  payload: Payload,
  slugs: EcommerceSlugs,
  accessOptions: HelperAccessOptions = {},
): CouponHelpers<TCoupon> => {
  const couponsSlug = slugs.coupons
  const ordersSlug = slugs.orders
  // Coupons are readable by admins only, and these helpers are how everyone else gets a
  // code checked, so they always bypass access control.
  const { trusted } = resolveLocalApiAccess(accessOptions)

  /** Finds a coupon by its code. Codes are stored in upper case and matched ignoring case. */
  const findCouponByCode = async (code: string): Promise<null | UntypedDocument> => {
    const { docs } = await payload.find({
      ...trusted,
      collection: couponsSlug,
      depth: 0,
      limit: 1,
      where: {
        code: {
          equals: normalizeCouponCode(code),
        },
      },
    })

    return docs[0] ?? null
  }

  /**
   * Previews a coupon for a cart without using it. See `evaluateCoupon` for the rules.
   * Creating an order with the same code applies the same rules again.
   */
  const validateCoupon = async ({ code, ...params }: ValidateCouponParams, options?: unknown): Promise<any> => {
    const coupon = await findCouponByCode(code)

    const result = await evaluateCoupon(payload, coupon, {
      ...params,
      ordersSlug,
      req: trusted.req,
      // An id that arrived as text has to match the type of the stored `user` to be counted.
      userId: toDocumentId(payload, slugs.users, params.userId),
    })

    return wantsFullDocument(options) ? result : toCouponPreview(result, code)
  }

  const applyCoupon = async (
    code: string,
    cartTotal: number,
    userId?: DocumentId,
    productIds?: DocumentId[],
    categoryIds?: DocumentId[],
    options?: unknown,
  ): Promise<any> => {
    return await validateCoupon({ code, cartTotal, userId, productIds, categoryIds }, options)
  }

  /**
   * Counts one use of a coupon in a single atomic step (see `adjustCouponUsage`) and
   * returns the coupon. Throws when the coupon's `usageLimit` is already reached or the
   * coupon does not exist. The orders collection calls this for every order created with a
   * coupon, so call it yourself only for uses that are not orders.
   */
  const incrementCouponUsage = async (id: DocumentId, options: { req?: PayloadRequest } = {}) => {
    const couponId = toDocumentId(payload, couponsSlug, id)
    const counted = await adjustCouponUsage(payload, {
      couponId,
      couponsSlug,
      delta: 1,
      req: options.req ?? trusted.req,
    })

    if (!counted) {
      throw new Error('Coupon not found or its usage limit is reached')
    }

    return await payload.findByID({
      ...trusted,
      id: couponId,
      collection: couponsSlug,
      depth: 0,
      req: options.req ?? trusted.req,
    })
  }

  /**
   * Gives back one use of a coupon (never below 0) and returns the coupon. The orders
   * collection calls this when an order with a coupon is cancelled or refunded.
   */
  const decrementCouponUsage = async (id: DocumentId, options: { req?: PayloadRequest } = {}) => {
    const couponId = toDocumentId(payload, couponsSlug, id)
    await adjustCouponUsage(payload, { couponId, couponsSlug, delta: -1, req: options.req ?? trusted.req })

    return await payload.findByID({
      ...trusted,
      id: couponId,
      collection: couponsSlug,
      depth: 0,
      req: options.req ?? trusted.req,
    })
  }

  const helpers: CouponHelpers = {
    findCouponByCode,
    validateCoupon,
    applyCoupon,
    incrementCouponUsage,
    decrementCouponUsage,
  }

  // The Local API only knows the coupons slug as a string, so it returns untyped documents.
  // The object above is checked against the helper signatures with that untyped
  // document; which document type the collection really has is the caller's word.
  return helpers as unknown as CouponHelpers<TCoupon>
}
