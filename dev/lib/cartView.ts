import { getRelationshipId, resolveUnitPrice, roundToTwoDecimals } from 'payload-ecommerce'
import type { DocumentId } from 'payload-ecommerce'

/** One cart line as the storefront's browser code gets it. */
export interface CartLineView {
  product: {
    id: DocumentId
    title: string
    slug?: string
    /** URL of the product's first picture, when it has one. */
    imageUrl?: string
  }
  /** Name of the variant; absent for the product itself. */
  variant?: string
  quantity: number
  /** Price of one unit at the product's current price, the variant's own price included. */
  unitPrice: number
  /** `unitPrice` × `quantity`. */
  total: number
}

/** What the storefront's browser code is told about the visitor's cart. */
export interface CartView {
  items: CartLineView[]
  subtotal: number
}

/**
 * Reduces a cart that was read with its products populated (depth 1 or more) to what the
 * cart and checkout pages show.
 *
 * A cart read that way holds whole product documents: stock numbers, every variant with
 * its stock, SKU and barcode, and all of that also for a product that was archived after
 * it went into the cart, which visitors can no longer read at all. The cart itself adds
 * the session id, which is the only key to a guest cart and lives in an `httpOnly`
 * cookie so that page scripts cannot read it. None of this may reach the browser, so
 * the fields are picked here and prices are worked out on the server.
 *
 * The subtotal is the sum of the lines at the products' current prices, not the one
 * stored on the cart, which is out of date when a price changed after the last save. A
 * line whose product no longer exists is left out.
 */
export const toCartView = (cart: { items?: any[] | null } | null | undefined): CartView => {
  const items: CartLineView[] = []

  for (const item of cart?.items ?? []) {
    const product = item?.product
    const id = getRelationshipId(product)
    if (typeof product !== 'object' || product === null || id === undefined) {
      continue
    }

    const quantity = item.quantity || 1
    const unitPrice = resolveUnitPrice(product, item.variant)
    const image = product.images?.[0]

    items.push({
      product: {
        id,
        title: product.title,
        ...(product.slug ? { slug: product.slug } : {}),
        ...(typeof image === 'object' && image?.url ? { imageUrl: image.url } : {}),
      },
      ...(item.variant ? { variant: item.variant } : {}),
      quantity,
      unitPrice,
      total: roundToTwoDecimals(unitPrice * quantity),
    })
  }

  return { items, subtotal: roundToTwoDecimals(items.reduce((sum, line) => sum + line.total, 0)) }
}
