// The upgrade steps of the plugin, which UPGRADING.md tells a host to run once:
// `backfillProductDescriptionText` fills the plain-text copy of the description for
// products that were last saved before 0.7.0, which added the field, and
// `convertMoneyToCents` converts a shop that stored money in major units (19.99) to integer
// cents (1999). Loaded with the build installed.
import { backfillProductDescriptionText, convertMoneyToCents, PRODUCT_DESCRIPTION_TEXT_FIELD } from '@xtr-dev/payload-ecommerce'

const DESCRIPTION_STEP = 'backfill-product-description-text'
const CENTS_STEP = 'convert-money-to-cents'

/** Whether a stored amount has a fraction, which only a shop in major units has. */
const hasMajorUnits = async (payload) => {
  const fraction = (value) => typeof value === 'number' && !Number.isInteger(value)
  const read = async (collection) => (await payload.find({ collection, depth: 0, limit: 1000, pagination: false })).docs
  const products = await read('products')
  const orders = await read('orders')
  return (
    products.some((product) => fraction(product.price) || fraction(product.compareAtPrice) || (product.variants ?? []).some((variant) => fraction(variant.price))) ||
    orders.some((order) => ['subtotal', 'tax', 'shipping', 'discount', 'total'].some((key) => fraction(order[key])) || order.items.some((line) => fraction(line.price) || fraction(line.total)))
  )
}

/**
 * Pending while a product has a description and no copy of it, which only a version
 * before 0.7.0 leaves, and while an amount has a fraction. A product without a description
 * keeps an empty copy after the step: there is no text to find it by.
 */
export const pending = async ({ payload }) => {
  const { totalDocs } = await payload.count({
    collection: 'products',
    where: { and: [{ description: { exists: true } }, { [PRODUCT_DESCRIPTION_TEXT_FIELD]: { exists: false } }] },
  })
  return [...(totalDocs > 0 ? [DESCRIPTION_STEP] : []), ...((await hasMajorUnits(payload)) ? [CENTS_STEP] : [])]
}

/** Runs the steps from a script, without `force`: the second run must find nothing to convert. */
export const run = async ({ payload }) => {
  const { updated } = await backfillProductDescriptionText(payload)
  const cents = await convertMoneyToCents(payload)
  return [
    { id: DESCRIPTION_STEP, count: updated },
    { id: CENTS_STEP, count: cents.updated },
  ]
}

/** The migration file UPGRADING.md gives a host with migrations. */
export const migration = ({ adapter }) => ({
  name: 'ecommerce_money_in_cents',
  source: `import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-${adapter}'

import { backfillProductDescriptionText, convertMoneyToCents } from '@xtr-dev/payload-ecommerce'

export async function up({ payload, req }: MigrateUpArgs): Promise<void> {
  await backfillProductDescriptionText(payload, { req })
  await convertMoneyToCents(payload, { force: true, req })
}

export async function down(_args: MigrateDownArgs): Promise<void> {}
`,
})
