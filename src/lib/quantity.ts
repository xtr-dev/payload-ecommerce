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

/**
 * The `maxQuantityCap` a shop runs with when the plugin option is left out: a cart line
 * never reports that more than ten units can be ordered, so a storefront can offer a
 * quantity selector up to ten and say "Only 3 left" below that, while a stock of 4,000
 * stays the shop's own business.
 */
export const DEFAULT_MAX_QUANTITY_CAP = 10

/**
 * Checks the plugin's `maxQuantityCap` option and returns the value the helpers work with:
 * the cap as a number, or `false` when the host switched `maxQuantity` off.
 *
 * - Left out (`undefined`): `DEFAULT_MAX_QUANTITY_CAP`.
 * - `false`: no `maxQuantity` in any cart result.
 * - A number: it has to be a quantity a customer could order in this shop (see
 *   `isValidQuantity`), so a whole number of at least 1, or with
 *   `allowFractionalQuantities` a number above 0 with at most `QUANTITY_DECIMALS` decimals.
 *
 * Everything else throws when the config is built. 0 and negative numbers would report
 * that nothing can be ordered from a full warehouse. `Infinity` would mean "no cap", which
 * tells the exact stock the default cart result exists to keep back, and JSON turns it
 * into `null` on the way to the browser; a shop that wants a very high cap passes a very
 * high number. `true`, text and `NaN` are mistakes that would otherwise fall back to some
 * default without anyone noticing.
 */
export const resolveMaxQuantityCap = (option: unknown, allowFractions: boolean): false | number => {
  if (option === undefined) {
    return DEFAULT_MAX_QUANTITY_CAP
  }
  if (option === false || isValidQuantity(option, allowFractions)) {
    return option
  }

  throw new Error(
    `@xtr-dev/payload-ecommerce: maxQuantityCap is ${typeof option === 'string' ? JSON.stringify(option) : String(option)}, ` +
      `but it has to be ${describeQuantityRule(allowFractions)}, or false to leave maxQuantity out of cart results. ` +
      'It only limits the number a cart reports, never what can be ordered.',
  )
}

/**
 * Returns the cap on the `maxQuantity` of cart results the plugin was configured with
 * (see `resolveMaxQuantityCap`), read from the Payload config where the plugin recorded
 * it. `false` means the host switched `maxQuantity` off. A config the plugin recorded
 * nothing usable in gets the default, as a shop that never set the option does.
 */
export const getMaxQuantityCap = (payload: Payload): false | number => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as { maxQuantityCap?: unknown } | undefined
  const cap = custom?.maxQuantityCap

  return cap === false || (typeof cap === 'number' && cap > 0 && Number.isFinite(cap)) ? cap : DEFAULT_MAX_QUANTITY_CAP
}

/**
 * The largest quantity one line can ask for from a stock number of `available` units,
 * of which the other lines of the same cart that draw from that number already ask for
 * `claimedByOtherLines`.
 *
 * It is the largest quantity the orders collection accepts, which adds up the lines per
 * stock number, rounds that sum with `roundQuantity` and refuses the order when it is
 * more than the stock. The result is a quantity the shop sells in: a whole number, or
 * with `allowFractions` a number with at most `QUANTITY_DECIMALS` decimals. It is rounded
 * down to one, never up: a stock of 2.5 in a shop that sells whole units leaves 2, and
 * stock that someone typed with seven decimals leaves the six-decimal number below it.
 * 0 when nothing is left for this line.
 */
export const largestOrderableQuantity = (
  available: number,
  claimedByOtherLines: number,
  allowFractions: boolean,
): number => {
  const room = available - claimedByOtherLines
  if (!Number.isFinite(room)) {
    return 0
  }

  let candidate = allowFractions ? roundQuantity(room) : Math.floor(room)
  // Rounding to six decimals goes to the nearest number, which can be just above what is
  // left. The order check decides, so the candidate is tested the way that check tests it
  // and moved one step down when it would be refused.
  if (roundQuantity(claimedByOtherLines + candidate) > available) {
    candidate = allowFractions ? roundQuantity(candidate - 10 ** -QUANTITY_DECIMALS) : candidate - 1
  }

  return candidate > 0 ? candidate : 0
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

/**
 * How `maxQuantity` is worked out for one cart result: the plugin's cap, or `false` when
 * the host switched the field off, and whether the shop sells fractions of a unit.
 */
export interface MaxQuantityRule {
  allowFractions: boolean
  cap: false | number
}

/**
 * The `maxQuantity` property of a line, product or variant, as an object to spread into
 * it: empty when the host switched the field off, so the key is then absent rather than
 * `undefined`.
 *
 * `available` is the stock the line can draw from (`Infinity` when it draws from no stock
 * number, 0 when it cannot be ordered at all) and `claimedByOtherLines` what the rest of
 * the cart takes from the same number. Stock that is not tracked reports the cap, the
 * same as stock above the cap: a customer cannot tell the two apart, and a storefront
 * always has a number for its quantity selector.
 */
export const maxQuantityOf = (
  rule: MaxQuantityRule,
  available: number,
  claimedByOtherLines = 0,
): { maxQuantity?: number } => {
  if (rule.cap === false) {
    return {}
  }
  if (available === Infinity) {
    return { maxQuantity: rule.cap }
  }

  return {
    maxQuantity: Math.min(rule.cap, largestOrderableQuantity(available, claimedByOtherLines, rule.allowFractions)),
  }
}

/** The `MaxQuantityRule` of the shop `payload` runs: its `maxQuantityCap` and whether it sells fractions. */
export const getMaxQuantityRule = (payload: Payload): MaxQuantityRule => ({
  allowFractions: getAllowFractionalQuantities(payload),
  cap: getMaxQuantityCap(payload),
})
