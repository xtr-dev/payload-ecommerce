import type { NumberFieldSingleValidation } from 'payload'

/**
 * The validation of every money field of the plugin. Amounts are stored in integer cents
 * (minor units: 1999 for 19.99), so a value with a fraction is refused with a message that
 * names the field and the unit. A host that stored major units before sees this message
 * for its old values too, until it has run `convertMoneyToCents` (see UPGRADING.md).
 *
 * A field with its own `validate` does not get Payload's default number validation, so
 * this one also checks what that did for these fields: required, a number, at least 0.
 * `when` limits the integer rule to some documents, for the coupon `value` that is a
 * percentage for percentage coupons and an amount for fixed ones.
 */
export const validateMoney =
  (
    label: string,
    when?: (siblingData: Record<string, unknown>) => boolean,
  ): NumberFieldSingleValidation =>
  (value, { required, siblingData }) => {
    if (value === null || value === undefined) {
      return required ? `${label} is required.` : true
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `${label} has to be a number.`
    }
    if (value < 0) {
      return `${label} cannot be below 0.`
    }
    if (when && !when((siblingData ?? {}) as Record<string, unknown>)) {
      return true
    }
    if (!Number.isInteger(value)) {
      return `${label} has to be a whole number of cents: amounts are stored in cents, so 19.99 is 1999. ${String(value)} is not a whole number.`
    }
    return true
  }
