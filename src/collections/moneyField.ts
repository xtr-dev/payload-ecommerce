import type { CollectionBeforeValidateHook, NumberFieldSingleValidation, PayloadRequest } from 'payload'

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
 * original document of the update, so a percentage coupon with the value 12.5 cannot become
 * a fixed one without a value in cents. The original document is the one Payload compared
 * `previousValue` with (the latest draft, with drafts), which `rememberOriginalDoc` keeps for
 * the validation: a collection with a `when` field needs that hook. `when` reads the
 * document's top level, so it can only be used on fields at the top level of a collection.
 */
export const validateMoney =
  (
    label: string,
    when?: (siblingData: Record<string, unknown>) => boolean,
  ): NumberFieldSingleValidation =>
  (value, { collectionSlug, id, operation, previousValue, req, required, siblingData }) => {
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
    if (operation === 'update' && previousValue === value && (!when || heldBefore(when, req, collectionSlug, id))) {
      return true
    }
    return `${label} has to be a whole number of cents: amounts are stored in cents, so 19.99 is 1999. ${String(value)} is not a whole number.`
  }

/** The key in `req.context` under which `rememberOriginalDoc` keeps original documents. */
const ORIGINAL_DOCS = 'ecommerceMoneyOriginalDocs'

const originalDocKey = (collection: string, id: number | string) => `${collection}:${String(id)}`

/**
 * A `beforeValidate` hook that keeps the original document of an update for `validateMoney`.
 * Payload hands `originalDoc` to hooks but not to field validation. Keyed by collection and
 * id, so nested updates of other documents in the same request do not mix them up.
 */
export const rememberOriginalDoc: CollectionBeforeValidateHook = ({ collection, data, operation, originalDoc, req }) => {
  if (operation === 'update' && originalDoc?.id !== undefined) {
    const docs = (req.context[ORIGINAL_DOCS] ??= {}) as Record<string, unknown>
    docs[originalDocKey(collection.slug, originalDoc.id)] = originalDoc
  }
  return data
}

/** Whether `when` held for the original document of the update, as `rememberOriginalDoc` kept it. */
const heldBefore = (
  when: (siblingData: Record<string, unknown>) => boolean,
  req: PayloadRequest | undefined,
  collection: string | undefined,
  id: number | string | undefined,
): boolean => {
  if (!collection || id === undefined) {
    return false
  }
  const original = (req?.context?.[ORIGINAL_DOCS] as Record<string, Record<string, unknown>> | undefined)?.[originalDocKey(collection, id)]
  return Boolean(original && when(original))
}
