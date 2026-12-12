import type { PayloadRequest } from 'payload'

import { ValidationError } from 'payload'

import type { CartViewVariant } from './cartView.js'
import type { CouponRefusalReason } from './coupons.js'
import type { DocumentId } from './relationships.js'

/**
 * An order that was refused because of its coupon. `reason` is the same value
 * `validateCoupon` reports for that coupon.
 */
export interface CouponOrderRejection {
  type: 'coupon'
  reason: CouponRefusalReason
  /**
   * The coupon's minimum subtotal, as stored (in the shop's money unit). Only set when
   * `reason` is `min_purchase`.
   */
  minPurchase?: number
}

/** An order that was refused because it asks for more units than are in stock. */
export interface StockOrderRejection {
  type: 'stock'
  reason: 'out_of_stock'
  /** Id of the product that is short. */
  product: DocumentId
  /**
   * Name of the variant whose own stock is short. Absent when the product's own quantity
   * is short, which is also the case for a variant without a stock number of its own.
   */
  variant?: string
  /** Units the order asks for, added up over all of its lines that draw from this stock. */
  requested: number
  /**
   * Units in stock when the order was checked. Absent when the order passed that check
   * and then lost the last units to a simultaneous order: the number that was read is
   * out of date by then. Read the product again to show a current number.
   */
  available?: number
}

/**
 * A cart or order line that was refused because of what it asks for, whatever the stock:
 * a variant the product does not have, no variant where the product has some, a product
 * that is not for sale, or a quantity the shop does not sell in.
 */
export interface LineOrderRejection {
  type: 'line'
  /**
   * - `unknown_variant`: the line names a variant that is not, character for character,
   *   the `name` of one of the product's variants. A product without variants has none,
   *   so any variant name on a line for it is unknown.
   * - `variant_required`: the line names no variant and the product has variants. Never
   *   given when the plugin runs with `allowLinesWithoutVariant: true`.
   * - `product_unavailable`: the product's `status` is not `active` (a draft or an
   *   archived product), or no product has this id. Only carts and `createOrderFromCart`
   *   refuse for this reason.
   * - `invalid_quantity`: the line's quantity is not a whole number of at least 1. With
   *   the plugin's `allowFractionalQuantities` option it is not a number above 0 with at
   *   most six decimals.
   */
  reason: 'invalid_quantity' | 'product_unavailable' | 'unknown_variant' | 'variant_required'
  /** Id of the product of the refused line. */
  product: DocumentId
  /**
   * The variant name as the line gave it. Set when `reason` is `unknown_variant`, and
   * when `reason` is `invalid_quantity` and the line has a variant.
   */
  variant?: string
  /**
   * The quantity as the line gave it. Only set when `reason` is `invalid_quantity` and
   * the quantity is a finite number; left out for `NaN`, `Infinity` and a value that is
   * not a number.
   */
  quantity?: number
  /**
   * The product's variants, for asking the customer which one they want: each with its
   * `name`, unit `price`, `available` (not sold out) and `maxQuantity`, as on a cart
   * line's `variant`. Only set when `reason` is `variant_required`. Empty when the product
   * is not `active`, which only a direct order create can meet.
   */
  variantChoices?: CartViewVariant[]
}

/**
 * An order that `createOrderFromCart` refused because of an amount its caller passed.
 * Unlike the other kinds this is not something the customer can resolve: it means the
 * server code that calls the helper passed a subtotal it should have left out.
 */
export interface AmountOrderRejection {
  type: 'amount'
  /**
   * - `subtotal_mismatch`: `orderData.subtotal` is not the sum of the cart's lines at the
   *   products' current prices, after rounding both with the plugin's `roundMoney`.
   */
  reason: 'subtotal_mismatch'
  /** The subtotal of the cart's lines as the plugin priced them. */
  expected: number
  /** The `orderData.subtotal` that was passed. */
  received: number
}

/**
 * A checkout or cart change that was refused because of another checkout of the same
 * cart. `createOrderFromCart` claims the cart before it reads the lines, so of several
 * calls for one cart (a form submitted twice, a retried request) only one makes an order.
 */
export interface CartOrderRejection {
  type: 'cart'
  /**
   * - `checkout_in_progress`: another `createOrderFromCart` call holds the cart and has
   *   not finished. That call may still fail and release the cart, so the same request
   *   can succeed later. The carts collection refuses a change to the lines of such a
   *   cart with the same reason, except emptying it.
   * - `already_ordered`: an order was made from this cart and the cart has not been
   *   changed since. Nothing is left to order; show the customer their order.
   */
  reason: 'already_ordered' | 'checkout_in_progress'
}

/**
 * Why the plugin refused to create an order, for code that reacts to the cause or words
 * its own message instead of showing the English one. `type` tells the kinds apart;
 * `reason` is unique across them, so it can be switched on directly as well.
 */
export type OrderRejection =
  | AmountOrderRejection
  | CartOrderRejection
  | CouponOrderRejection
  | LineOrderRejection
  | StockOrderRejection

/**
 * The error that rejects an order because of its stock, its coupon, one of its lines, a
 * subtotal passed to `createOrderFromCart` that is not the subtotal of the cart's lines,
 * or another checkout of the same cart (`type: 'cart'`).
 * The carts collection throws the same error for a line it refuses (`type: 'line'`), so
 * adding to a cart and checking out report an unknown variant or an unavailable product
 * in one way, and for a change to a cart that is being checked out (`type: 'cart'`).
 *
 * It is a Payload ValidationError, so the admin panel and the REST API report it on the
 * given field with status 400, and its `name` stays `'ValidationError'` for code that
 * checks that. Two things differ from a plain ValidationError:
 *
 * - `message` is the reason itself. Payload's own message only says which field is
 *   invalid, which tells a caller of the Local API nothing about what to change.
 * - The cause is available in machine-readable form as `rejection`. It is also put on
 *   `data.rejection`, because `data` is what Payload sends in a REST or GraphQL error
 *   response, so a client of those APIs can read it too.
 */
export class OrderRejectedError extends ValidationError {
  rejection: OrderRejection

  constructor(args: {
    collection: string
    message: string
    path: 'coupon' | 'items' | 'subtotal'
    rejection: OrderRejection
    req?: PayloadRequest
  }) {
    super({ collection: args.collection, errors: [{ message: args.message, path: args.path }] }, args.req?.t)
    // Older Payload releases name an error after its class. Payload's admin panel and
    // REST clients recognise a validation error by this name, so it is pinned.
    this.name = 'ValidationError'
    this.message = args.message
    this.rejection = args.rejection
    ;(this.data as Record<string, unknown>).rejection = args.rejection
  }
}

/**
 * Returns why an order was rejected when `error` is the plugin's rejection of an order
 * for its stock, its coupon, one of its lines, a subtotal that does not match its lines
 * or another checkout of the same cart, or of a cart change for one of its lines or for
 * a checkout in progress, and
 * `undefined` for any other error (a missing address, a failing hook, a database error).
 *
 * Prefer this over `instanceof OrderRejectedError`: it reads the rejection from the
 * error's `data`, so it also recognises an error thrown by a second copy of this package
 * in the bundle, and the `errors[0]` entry of a REST error response.
 */
export const getOrderRejection = (error: unknown): OrderRejection | undefined => {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }

  const { data, rejection } = error as { data?: { rejection?: unknown }; rejection?: unknown }
  const candidate = (rejection ?? data?.rejection) as Partial<OrderRejection> | undefined

  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    (candidate.type === 'amount' ||
      candidate.type === 'cart' ||
      candidate.type === 'coupon' ||
      candidate.type === 'line' ||
      candidate.type === 'stock') &&
    typeof candidate.reason === 'string'
  ) {
    return candidate as OrderRejection
  }

  return undefined
}
