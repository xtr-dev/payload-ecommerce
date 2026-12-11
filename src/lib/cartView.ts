import type { Payload } from 'payload'

import type { LocalApiAccess } from './access.js'
import type { UntypedDocument } from './documents.js'
import type { OrderLineImage } from './orderResult.js'
import type { DocumentId } from './relationships.js'

import { calculateLineTotal, getRoundMoney } from './money.js'
import { toOrderLineImage } from './orderResult.js'
import { resolveUnitPrice } from './pricing.js'
import { resolveStockTarget } from './products.js'
import { getRelationshipId } from './relationships.js'

/**
 * Whether a cart line can be ordered as it stands:
 *
 * - `available`: the product is for sale and there is stock for the line's quantity (or
 *   the line draws from no stock number).
 * - `insufficient_stock`: there is stock, but less than the line's quantity.
 * - `out_of_stock`: there is no stock at all.
 * - `unavailable`: the product no longer exists, is not for sale (its status is not
 *   `active`, or the caller may not read it), or no longer has the line's variant.
 *
 * Stock is read when the result is built and not reserved, so an `available` line can
 * still be refused when the order is made.
 */
export type CartLineAvailability = 'available' | 'insufficient_stock' | 'out_of_stock' | 'unavailable'

/**
 * What a cart line says about its product. A product that is not for sale (deleted, not
 * `active`, or not readable by the caller) has only `id` and `available: false`: a
 * visitor can no longer read such a product, so the cart does not show it either.
 */
export interface CartViewProduct<TId = DocumentId> {
  id: TId
  title?: string
  /** Absent when the product has no slug. */
  slug?: string
  /** The product's own price for one unit, without a variant. */
  price?: number
  /** The product's first picture, when it has one. */
  image?: OrderLineImage
  /**
   * Ids of the product's categories, which is what `validateCoupon` takes as
   * `categoryIds` for a coupon that is restricted to categories.
   */
  categories?: DocumentId[]
  /**
   * True when the product is for sale and, bought without a variant, not sold out. The
   * stock number itself is never part of the result.
   */
  available: boolean
}

/** The variant a cart line was added in. */
export interface CartViewVariant {
  /** The variant's name, as stored on the line. */
  name: string
  /**
   * Price of one unit in this variant: its own price, or the product's when it has none.
   * Absent when the line is `unavailable`.
   */
  price?: number
  /** True when the product is for sale, still has this variant, and the variant is not sold out. */
  available: boolean
}

export interface CartViewLine {
  /** Id of the line's row in the cart. Absent only when the database stored none. */
  id?: string
  product: CartViewProduct
  /** Absent when the line is for the product itself. */
  variant?: CartViewVariant
  quantity: number
  /** Price of one unit at the product's current price; 0 for an `unavailable` line. */
  unitPrice: number
  /** `unitPrice` × `quantity`, rounded with the plugin's `roundMoney`; 0 for an `unavailable` line. */
  total: number
  availability: CartLineAvailability
}

/**
 * A cart as the cart helpers return it by default: what a storefront needs to show the
 * cart, and nothing the customer should not see. It can be sent to the customer the cart
 * belongs to as it is.
 *
 * It is built by copying the fields named here, so a field a host adds to the carts or
 * products collection is not in it. The cart's `sessionId` and `user` are left out on
 * purpose: the session id is the only key to a guest cart and belongs in an `httpOnly`
 * cookie, never in a response body, and whoever called the helper already knows whose
 * cart it asked for. Stock numbers, SKUs, the other variants and every other product
 * field are absent; `availability` says what the customer needs to know about stock.
 *
 * `subtotal` is the sum of the lines' `total`, so it is priced now, where the cart
 * document's stored `subtotal` dates from the cart's last save. `unavailable` lines add
 * nothing to it: no order can be made while the cart holds one.
 */
export interface CartView<TId = DocumentId> {
  id: TId
  items: CartViewLine[]
  subtotal: number
}

/** The id type of a document type, for typing `CartView['id']` from the host's cart type. */
export type DocumentIdOf<TDocument> = TDocument extends { id: infer TId extends DocumentId } ? TId : DocumentId

const hasStock = (product: unknown, variant?: string): boolean => {
  const target = resolveStockTarget(product, variant)
  return !target.tracked || target.available > 0
}

/**
 * Builds one line of a `CartView`. `product` is the product document when the caller may
 * read it, whatever its status; only an `active` one is shown.
 */
const toCartViewLine = (
  line: Record<string, unknown>,
  productId: DocumentId,
  product: Record<string, unknown> | undefined,
  roundMoney: (amount: number) => number,
): CartViewLine => {
  const quantity = typeof line.quantity === 'number' ? line.quantity : 0
  const variantName = typeof line.variant === 'string' && line.variant !== '' ? line.variant : undefined
  const rowId = typeof line.id === 'string' ? { id: line.id } : {}
  const forSale = product !== undefined && product.status === 'active'

  if (!forSale) {
    return {
      ...rowId,
      product: { id: productId, available: false },
      ...(variantName === undefined ? {} : { variant: { name: variantName, available: false } }),
      quantity,
      unitPrice: 0,
      total: 0,
      availability: 'unavailable',
    }
  }

  const image = toOrderLineImage(Array.isArray(product.images) ? product.images[0] : undefined)
  const productView: CartViewProduct = {
    id: productId,
    ...(typeof product.title === 'string' ? { title: product.title } : {}),
    ...(typeof product.slug === 'string' && product.slug !== '' ? { slug: product.slug } : {}),
    price: resolveUnitPrice(product),
    ...(image === undefined ? {} : { image }),
    categories: (Array.isArray(product.categories) ? product.categories : [])
      .map(getRelationshipId)
      .filter((id): id is DocumentId => id !== undefined),
    available: hasStock(product),
  }

  const variantNames: unknown[] = (Array.isArray(product.variants) ? product.variants : []).map(
    (candidate: { name?: unknown } | null) => candidate?.name,
  )
  if (variantName !== undefined && !variantNames.includes(variantName)) {
    // The variant was renamed or removed after the line was added. Price and stock are
    // looked up by name and would fall back to the product's own, so the line is not
    // priced as something the customer did not choose.
    return {
      ...rowId,
      product: productView,
      variant: { name: variantName, available: false },
      quantity,
      unitPrice: 0,
      total: 0,
      availability: 'unavailable',
    }
  }

  const target = resolveStockTarget(product, variantName)
  const availability: CartLineAvailability = !target.tracked
    ? 'available'
    : target.available <= 0
      ? 'out_of_stock'
      : target.available < quantity
        ? 'insufficient_stock'
        : 'available'
  const unitPrice = resolveUnitPrice(product, variantName)

  return {
    ...rowId,
    product: productView,
    ...(variantName === undefined
      ? {}
      : { variant: { name: variantName, price: unitPrice, available: hasStock(product, variantName) } }),
    quantity,
    unitPrice,
    total: calculateLineTotal(unitPrice, quantity, roundMoney),
    availability,
  }
}

/**
 * Turns a cart document into the `CartView` the cart helpers return by default.
 *
 * The cart may have been read at any depth. The products of its lines are read here,
 * once each, on behalf of the caller (`caller`), so a helper that runs as a user shows
 * only products that user may read. Whatever the access, a product that is not `active`
 * is shown as unavailable.
 *
 * Every field of the result is copied by name from the cart and the products. Nothing
 * is spread and nothing is removed, so a field this function does not name cannot
 * appear in the result, whoever added it to the collection. The fields are picked in
 * code rather than with the Local API's `select`, for the reasons given at
 * `toOrderResults`.
 */
export const toCartView = async (
  payload: Payload,
  productsSlug: string,
  caller: LocalApiAccess['caller'],
  cart: UntypedDocument,
): Promise<CartView> => {
  const lines = (Array.isArray(cart.items) ? cart.items : []).filter(
    (line: unknown): line is Record<string, unknown> => typeof line === 'object' && line !== null,
  )

  const productIds = new Map<string, DocumentId>()
  for (const line of lines) {
    const productId = getRelationshipId(line.product)
    if (productId !== undefined) {
      productIds.set(String(productId), productId)
    }
  }

  const products = new Map<string, Record<string, unknown>>()
  if (productIds.size > 0) {
    // Depth 1 populates the pictures, of which the first is shown next to the title.
    const { docs } = await payload.find({
      ...caller,
      collection: productsSlug,
      depth: 1,
      limit: productIds.size,
      pagination: false,
      where: { id: { in: [...productIds.values()] } },
    })
    for (const product of docs) {
      products.set(String(product.id), product)
    }
  }

  const roundMoney = getRoundMoney(payload)
  const items: CartViewLine[] = []
  for (const line of lines) {
    const productId = getRelationshipId(line.product)
    // A line without a product id cannot be shown, changed by product or ordered.
    if (productId !== undefined) {
      items.push(toCartViewLine(line, productId, products.get(String(productId)), roundMoney))
    }
  }

  return {
    id: cart.id,
    items,
    subtotal: roundMoney(items.reduce((sum, line) => sum + line.total, 0)),
  }
}
