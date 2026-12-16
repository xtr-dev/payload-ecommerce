// The one upgrade step of the plugin: `backfillProductDescriptionText` fills the plain-text
// copy of the description for products that were last saved before 0.7.0, which added the
// field. UPGRADING.md tells a host to call it from a script. Loaded with the build installed.
import { backfillProductDescriptionText, PRODUCT_DESCRIPTION_TEXT_FIELD } from '@xtr-dev/payload-ecommerce'

const STEP = 'backfill-product-description-text'

/**
 * Pending while a product has a description and no copy of it, which only a version
 * before 0.7.0 leaves. A product without a description keeps an empty copy after the step:
 * there is no text to find it by.
 */
export const pending = async ({ payload }) => {
  const { totalDocs } = await payload.count({
    collection: 'products',
    where: { and: [{ description: { exists: true } }, { [PRODUCT_DESCRIPTION_TEXT_FIELD]: { exists: false } }] },
  })
  return totalDocs > 0 ? [STEP] : []
}

export const run = async ({ payload }) => {
  const { updated } = await backfillProductDescriptionText(payload)
  return [{ id: STEP, count: updated }]
}
