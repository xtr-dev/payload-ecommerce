import type { NumberFieldSingleValidation, PayloadRequest } from 'payload'

/**
 * The validation of every money field of the plugin. Amounts are stored in integer cents
 * (minor units: 1999 for 19.99), so a value with a fraction is refused with a message that
 * names the field and the unit.
 *
 * The integer rule applies to a new document and to a value an update changes. A value an
 * update leaves as it was is not checked, so that a document a shop stored in major units
 * before money became cents can still change its other fields until it is converted with
 * `convertMoneyToCents` (see UPGRADING.md). Without this, the status update that
 * `./billing` makes when a payment succeeds would fail on the order's old amounts, and the
 * order would stay pending. Payload passes the stored value as `previousValue`, also for a
 * row of an array (matched by its id) and per locale for a localized field.
 *
 * A field with its own `validate` does not get Payload's default number validation, so
 * this one also checks what that did for these fields: required, a number, at least 0.
 * Those checks apply to unchanged values too.
 *
 * `when` limits the integer rule to some documents, for the coupon `value` that is a
 * percentage for percentage coupons and an amount for fixed ones. It receives the sibling
 * data of the field. An unchanged value is let through only when `when` also held for the
 * stored document, so a percentage coupon with the value 12.5 cannot become a fixed one
 * without a value in cents. That lookup reads the stored document's top level, so `when`
 * can only be used on fields at the top level of a collection.
 */
export const validateMoney =
  (
    label: string,
    when?: (siblingData: Record<string, unknown>) => boolean,
  ): NumberFieldSingleValidation =>
  async (value, { collectionSlug, id, operation, previousValue, req, required, siblingData }) => {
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
    if (Number.isInteger(value)) {
      return true
    }
    if (operation === 'update' && previousValue === value && (!when || (await heldBefore(when, req, collectionSlug, id)))) {
      return true
    }
    return `${label} has to be a whole number of cents: amounts are stored in cents, so 19.99 is 1999. ${String(value)} is not a whole number.`
  }

/** Whether `when` held for the stored document of an update: read through the adapter, in the update's transaction. */
const heldBefore = async (
  when: (siblingData: Record<string, unknown>) => boolean,
  req: PayloadRequest | undefined,
  collection: string | undefined,
  id: number | string | undefined,
): Promise<boolean> => {
  if (!req?.payload || !collection || id === undefined) {
    return false
  }
  const stored = await req.payload.db.findOne<Record<string, unknown> & { id: number | string }>({ collection, req, where: { id: { equals: id } } })
  return Boolean(stored && when(stored))
}
