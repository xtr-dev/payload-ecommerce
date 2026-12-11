import type { Payload } from 'payload'

import { ECOMMERCE_CUSTOM_KEY } from './slugs.js'

/**
 * Rounds an amount of money to the smallest unit the shop charges in. The plugin calls it
 * for every amount it calculates itself: a cart's subtotal, the line totals and subtotal
 * of an order made from a cart, a coupon's discount, the result of the `calculateTax` hook
 * and an order's total.
 */
export type RoundMoney = (amount: number) => number

/**
 * The default rounding: to two decimals, for prices stored in major units (19.99). The
 * small offset makes values such as 1.005, which binary floating point stores just below
 * the half, round up as expected. A shop that stores integer minor units (1999 cents)
 * passes `roundMoney: Math.round` to the plugin instead.
 */
export const roundToTwoDecimals: RoundMoney = (amount) =>
  Math.round((amount + Math.sign(amount) * Number.EPSILON) * 100) / 100

/**
 * The total of a cart or order line: `price` × `quantity`, rounded with `roundMoney`.
 *
 * For a whole quantity that is all there is to it. A fractional quantity (a shop with
 * `allowFractionalQuantities`) can put the product exactly on half of the smallest unit:
 * 0.5 kg at 19.99 is 9.995. Binary floating point holds that product as
 * 9.994999999999999, which rounds down to 9.99 where the customer and the bookkeeping
 * expect 10.00. So the product is first brought back to the decimal it stands for (twelve
 * significant digits, far more than a price times a quantity of six decimals needs and
 * few enough to drop the noise), and then moved up by less than that precision, so that
 * a half is on the upper side of the boundary for any `roundMoney` that rounds half up.
 * A value that is not on a boundary is at least ten times further from one than that
 * step, so nothing else changes.
 */
export const calculateLineTotal = (price: number, quantity: number, roundMoney: RoundMoney): number => {
  const total = price * quantity
  if (Number.isInteger(quantity) || !Number.isFinite(total)) {
    return roundMoney(total)
  }

  const decimal = Number(total.toPrecision(12))
  return roundMoney(decimal + decimal * 1e-13)
}

/**
 * Returns the `roundMoney` function the plugin was configured with, read from the Payload
 * config where the plugin recorded it, so hooks and helpers round the same way.
 */
export const getRoundMoney = (payload: Payload): RoundMoney => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as { roundMoney?: RoundMoney } | undefined

  return typeof custom?.roundMoney === 'function' ? custom.roundMoney : roundToTwoDecimals
}
