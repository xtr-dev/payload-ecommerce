import type { Payload } from 'payload'

import type { LineOrderRejection } from './orderRejection.js'
import type { DocumentId } from './relationships.js'

import { ECOMMERCE_CUSTOM_KEY } from './slugs.js'

/**
 * How many decimals a quantity can have when the plugin runs with
 * `allowFractionalQuantities`. Six covers a gram of a tonne and a millimetre of a
 * kilometre. A limit is needed at all because quantities and stock are binary floating
 * point numbers on SQLite and MongoDB: 0.3 − 0.1 is 0.19999999999999998 there, which
 * would refuse an order for the 0.2 that is left. Every quantity is therefore a decimal
 * of at most this many places, and every stock number the plugin writes is rounded to it.
 */
export const QUANTITY_DECIMALS = 6

/**
 * Rounds a sum of quantities, or a stock number after a change, to `QUANTITY_DECIMALS`,
 * which removes what floating point arithmetic adds (0.1 + 0.2 becomes 0.3 again). A
 * whole number is returned unchanged.
 */
export const roundQuantity = (quantity: number): number => {
  // `toFixed` only writes plain decimals below 1e21; beyond that there are no decimals
  // left to round anyway.
  if (!Number.isFinite(quantity) || Math.abs(quantity) >= 1e21) {
    return quantity
  }

  return Number(quantity.toFixed(QUANTITY_DECIMALS))
}

/**
 * Tells whether the plugin was configured with `allowFractionalQuantities: true`, read
 * from the Payload config where the plugin recorded it, so hooks and helpers apply the
 * same rule. Only the boolean `true` switches it on.
 */
export const getAllowFractionalQuantities = (payload: Payload): boolean => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as
    | { allowFractionalQuantities?: unknown }
    | undefined

  return custom?.allowFractionalQuantities === true
}

/**
 * Turns a quantity a helper was called with into a number. The helpers are typed to take
 * a number, but a route that forwards a form field or a query parameter passes text. Text
 * that is a number as a whole (`'2'`, `' 1.5 '`) becomes that number, the way Payload
 * itself reads a number field; anything else becomes `NaN`, which no quantity rule
 * accepts. Without this, adding the text `'2'` to a stored quantity of 1 would join them
 * to `'12'`.
 */
export const toQuantity = (value: unknown): number => {
  if (typeof value === 'number') {
    return value
  }

  return typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
}

/**
 * Tells whether `quantity` is a number of units a cart or order line can ask for.
 *
 * - By default: a whole number of at least 1. Stock is counted in units, and a line for
 *   1.5 units of a product that is sold per piece is a mistake or an attempt to pay for
 *   one and a half of something that ships as two.
 * - With `allowFractions` (the `allowFractionalQuantities` option, for shops that sell by
 *   weight or length): any number above 0 with at most `QUANTITY_DECIMALS` decimals.
 *
 * `NaN`, `Infinity`, text and numbers too large to count exactly are never accepted.
 */
export const isValidQuantity = (quantity: unknown, allowFractions: boolean): quantity is number => {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity > Number.MAX_SAFE_INTEGER) {
    return false
  }

  return allowFractions ? quantity > 0 && roundQuantity(quantity) === quantity : Number.isInteger(quantity) && quantity >= 1
}

/** The English sentence that tells which quantities are accepted. */
export const describeQuantityRule = (allowFractions: boolean): string =>
  allowFractions
    ? `a number above 0 with at most ${QUANTITY_DECIMALS} decimals`
    : 'a whole number of at least 1'

export interface QuantityProblem {
  /** English description for the error message. */
  message: string
  rejection: LineOrderRejection
}

/**
 * Tells what is wrong with the quantity of a cart or order line for `productId` in
 * `variant`, or returns `undefined` when the quantity is one the shop accepts (see
 * `isValidQuantity`).
 *
 * The rejection carries the quantity as the line gave it when that is a number JSON can
 * hold; `NaN`, `Infinity` and values of another type are left out, because a REST error
 * response would turn them into `null`.
 */
export const findQuantityProblem = (
  productId: DocumentId,
  variant: null | string | undefined,
  quantity: unknown,
  allowFractions: boolean,
): QuantityProblem | undefined => {
  if (isValidQuantity(quantity, allowFractions)) {
    return undefined
  }

  const variantPart = variant ? ` (variant "${variant}")` : ''
  return {
    message: `Quantity ${String(quantity)} for product ${productId}${variantPart} is not valid: it has to be ${describeQuantityRule(allowFractions)}`,
    rejection: {
      type: 'line',
      reason: 'invalid_quantity',
      product: productId,
      ...(variant ? { variant } : {}),
      ...(typeof quantity === 'number' && Number.isFinite(quantity) ? { quantity } : {}),
    },
  }
}
