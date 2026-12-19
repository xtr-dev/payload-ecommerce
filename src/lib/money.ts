import type { Payload } from 'payload'

import { ECOMMERCE_CUSTOM_KEY } from './slugs.js'

/**
 * Rounds an amount of money to a whole number of cents (integer minor units), the unit
 * every money field of the plugin stores. The plugin calls it for every amount it
 * calculates itself: a cart's subtotal, the line totals and subtotal of an order made from
 * a cart, a coupon's discount, the result of the `calculateTax` hook and an order's total.
 * It must return an integer; the plugin throws when it does not.
 */
export type RoundMoney = (amount: number) => number

/**
 * Rounds to two decimals, for prices in major units (19.99).
 *
 * @deprecated Money is stored in integer cents, so this function is no longer
 * a valid `roundMoney`: the plugin throws when a rounding function returns a fraction. It is
 * kept for code that rounds amounts of its own and will be removed in a later release.
 */
export const roundToTwoDecimals: RoundMoney = (amount) =>
  Math.round((amount + Math.sign(amount) * Number.EPSILON) * 100) / 100

/**
 * Wraps the `roundMoney` option so that every amount it returns is checked: a result that
 * is not an integer would be stored as a fraction of a cent, which the money fields refuse
 * anyway, so the error names the option instead of a field. `Math.round` needs no check.
 */
export const toIntegerRounding = (roundMoney: RoundMoney): RoundMoney => {
  if (roundMoney === Math.round) {
    return roundMoney
  }
  return (amount) => {
    const rounded = roundMoney(amount)
    if (!Number.isInteger(rounded)) {
      throw new Error(
        `@xtr-dev/payload-ecommerce: the roundMoney option returned ${String(rounded)} for ${String(amount)}. ` +
          'Amounts are stored in integer cents, so roundMoney must return an integer. See UPGRADING.md.',
      )
    }
    return rounded
  }
}

/**
 * The total of a cart or order line: `price` × `quantity`, rounded with `roundMoney`.
 *
 * For a whole quantity that is all there is to it. A fractional quantity (a shop with
 * `allowFractionalQuantities`) can put the product exactly on half a cent:
 * 0.7 kg at 45 cents is 31.5 cents. Binary floating point holds that product as
 * 31.499999999999996, which rounds down to 31 where the customer and the bookkeeping
 * expect 32. So the product is first brought back to the decimal it stands for (twelve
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
 * Returns the `roundMoney` function the plugin was configured with (`Math.round` by default), read from the Payload
 * config where the plugin recorded it, so hooks and helpers round the same way.
 */
export const getRoundMoney = (payload: Payload): RoundMoney => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as { roundMoney?: RoundMoney } | undefined

  return typeof custom?.roundMoney === 'function' ? custom.roundMoney : Math.round
}
