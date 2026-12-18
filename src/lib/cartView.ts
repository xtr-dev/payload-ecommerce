import type { Payload } from 'payload'

import type { LocalApiAccess } from './access.js'
import type { UntypedDocument } from './documents.js'
import type { OrderLineImage } from './orderResult.js'
import type { DocumentId } from './relationships.js'

import { calculateLineTotal, getRoundMoney } from './money.js'
import { toOrderLineImage } from './orderResult.js'
import { resolveUnitPrice } from './pricing.js'
import type { VariantRule } from './products.js'
import type { MaxQuantityRule } from './quantity.js'

import { getVariantRule, isVariantMissing, resolveStockTarget, toVariantChoices } from './products.js'
import { maxQuantityOf, roundQuantity } from './quantity.js'
import { getRelationshipId } from './relationships.js'

/**
 * Whether a cart line can be ordered as it stands:
 *
 * - `available`: the product is for sale and there is stock for the line's quantity next
 *   to what the other lines of the cart take from the same stock number (or the line
 *   draws from no stock number).
 * - `insufficient_stock`: there is stock, but less than the line's quantity once the
 *   other lines that draw from the same stock number have their share.
 * - `out_of_stock`: there is no stock at all.
 * - `unavailable`: the product no longer exists, is not for sale (its status is not
 *   `active`, or the caller may not read it), or no longer has the line's variant.
 * - `variant_required`: the product is for sale and has variants, and the line names
 *   none. Such a line was stored before the plugin refused it (or while its hooks were
 *   off) and cannot be ordered or given another quantity. The line's `variantChoices`
 *   are what the customer can pick from: add the chosen variant and remove this line.
 *   Never given when the plugin runs with `allowLinesWithoutVariant: true`.
 *
 * Stock is read when the result is built and not reserved, so an `available` line can
 * still be refused when the order is made.
 */
export type CartLineAvailability =
  | 'available'
  | 'insufficient_stock'
  | 'out_of_stock'
  | 'unavailable'
  | 'variant_required'

/**
 * Name of the field on a cart line that holds the product's title as it was when the line
 * was last saved while the product was for sale. The carts collection's hook writes it.
 */
export const CART_LINE_TITLE_FIELD = 'title'

/**
 * What a cart line says about its product. A product that is not for sale (deleted, not
 * `active`, or not readable by the caller) has `id`, `available: false`, a `maxQuantity`
 * of 0 and, when the cart line stored one, the `title` it had while it was for sale: a
 * visitor can no longer read such a product, so the cart shows nothing of the product
 * itself, only the name the customer saw when they put it in the cart.
 */
export interface CartViewProduct<TId = DocumentId> {
  id: TId
  /**
   * The product's title. For a product that is not for sale: the title the cart line
   * stored while it was, which is not the product's current title when that was changed
   * since. Absent when the line stored none (a line saved before the field existed, or a cart written
   * while the plugin was `disabled`).
   */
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
   * True when the product is for sale and its own stock, which a line without a variant
   * draws from, is not sold out. It does not say that the product can be ordered without
   * a variant (see `availability: 'variant_required'`). The stock number itself is never
   * part of the result.
   */
  available: boolean
  /**
   * The most units of the product itself, without a variant, that an empty cart could
   * order now: its stock, or the plugin's `maxQuantityCap` (default 10) when the stock is
   * higher or not tracked. 0 when the product is not for sale or sold out. Like
   * `available`, it is about stock only, also for a product that needs a variant. What is in the
   * cart is not counted here; the line's own `maxQuantity` does that. Absent only when
   * the plugin runs with `maxQuantityCap: false`.
   */
  maxQuantity?: number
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
  /**
   * The most units of this variant that an empty cart could order now, read like
   * `CartViewProduct.maxQuantity`: from the variant's own stock number when it has one,
   * from the product's otherwise. 0 when the variant cannot be ordered. Absent only when
   * the plugin runs with `maxQuantityCap: false`.
   */
  maxQuantity?: number
}

export interface CartViewLine {
  /** Id of the line's row in the cart. Absent only when the database stored none. */
  id?: string
  product: CartViewProduct
  /** Absent when the line is for the product itself. */
  variant?: CartViewVariant
  quantity: number
  /** Price of one unit at the product's current price; 0 for an `unavailable` or `variant_required` line. */
  unitPrice: number
  /**
   * `unitPrice` × `quantity`, rounded with the plugin's `roundMoney`; 0 for an
   * `unavailable` or `variant_required` line.
   */
  total: number
  availability: CartLineAvailability
  /**
   * The product's variants, only on a `variant_required` line: what the customer can
   * choose instead of this line, each as the `variant` of a line would show it.
   */
  variantChoices?: CartViewVariant[]
  /**
   * The highest quantity this line can be set to and still be ordered now, for a quantity
   * selector's upper limit and for "Only 3 left".
   *
   * - When the line draws from a stock number: that stock, less what the other lines of
   *   this cart take from the same number (a line without a variant and a line in a
   *   variant that has no number of its own both draw from the product's). The line's own
   *   quantity is not subtracted, so the number does not shrink as the customer adds units.
   * - Never more than the plugin's `maxQuantityCap` (default 10). A line with more stock
   *   than that, and one whose stock is not tracked, report the cap, so a number below the
   *   cap is the only case that tells the stock.
   * - 0 for a line that is `unavailable`, `variant_required` or `out_of_stock`, and for
   *   one whose stock the other lines use up.
   *
   * It is a quantity the shop sells in: a whole number, or with `allowFractionalQuantities`
   * a number with at most six decimals. It is information, not a limit: a quantity above
   * the cap is accepted when there is stock for it. Stock is read when the result is built
   * and not reserved, so another customer's order can still come first. Absent only when
   * the plugin runs with `maxQuantityCap: false`.
   */
  maxQuantity?: number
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
 * cart it asked for. Stock numbers, SKUs, the other variants (except as the
 * `variantChoices` of a line that needs one chosen) and every other product field are
 * absent; `availability` and `maxQuantity` say what the customer needs to know
 * about stock, and `maxQuantity` only tells a stock below the plugin's `maxQuantityCap`.
 *
 * `subtotal` is the sum of the lines' `total`, so it is priced now, where the cart
 * document's stored `subtotal` dates from the cart's last save. `unavailable` and
 * `variant_required` lines add nothing to it: no order can be made while the cart holds one.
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
 * A cart line with everything looked up that decides how it is shown: its product when
 * that is for sale, and whether the product still has the line's variant.
 */
interface ResolvedCartLine {
  line: Record<string, unknown>
  /**
   * The product document, only when the caller may read it and its status is `active`.
   * Any other product is left out here, so nothing below can copy a field from it.
   */
  product?: Record<string, unknown>
  productId: DocumentId
  quantity: number
  /**
   * Names the stock number the line draws from, the same way for every line of the cart
   * that draws from it. Absent when the line cannot be ordered (see `CartLineAvailability`
   * `unavailable` and `variant_required`) or draws from no stock number.
   */
  stockKey?: string
  /** True when the line names no variant and its product needs one (see `isVariantMissing`). */
  variantMissing: boolean
  /** False when the line names a variant the product does not have (any more). */
  variantKnown: boolean
  variantName?: string
}

const resolveCartLine = (
  line: Record<string, unknown>,
  productId: DocumentId,
  candidate: Record<string, unknown> | undefined,
  variantRule: VariantRule,
): ResolvedCartLine => {
  const quantity = typeof line.quantity === 'number' ? line.quantity : 0
  const variantName = typeof line.variant === 'string' && line.variant !== '' ? line.variant : undefined
  const product = candidate !== undefined && candidate.status === 'active' ? candidate : undefined

  const variantNames: unknown[] = (Array.isArray(product?.variants) ? product.variants : []).map(
    (variant: { name?: unknown } | null) => variant?.name,
  )
  const variantKnown = variantName === undefined || variantNames.includes(variantName)

  const variantMissing = product !== undefined && isVariantMissing(product, variantName, variantRule)

  const target =
    product !== undefined && variantKnown && !variantMissing ? resolveStockTarget(product, variantName) : undefined
  // The same key as the orders collection adds lines up by (`collectStockDemand`): the
  // product, and the variant only when the stock number is the variant's own.
  const stockKey = target?.tracked ? JSON.stringify([String(productId), target.variant ?? null]) : undefined

  return {
    line,
    ...(product === undefined ? {} : { product }),
    productId,
    quantity,
    ...(stockKey === undefined ? {} : { stockKey }),
    variantKnown,
    variantMissing,
    ...(variantName === undefined ? {} : { variantName }),
  }
}

/**
 * Builds one line of a `CartView`. `claimedByOtherLines` is what the other lines of the
 * cart ask for from the stock number this line draws from.
 */
const toCartViewLine = (
  { line, product, productId, quantity, variantKnown, variantMissing, variantName }: ResolvedCartLine,
  claimedByOtherLines: number,
  roundMoney: (amount: number) => number,
  rule: MaxQuantityRule,
): CartViewLine => {
  const rowId = typeof line.id === 'string' ? { id: line.id } : {}
  const nothingOrderable = maxQuantityOf(rule, 0)

  if (product === undefined) {
    // The product document is out of reach here, so the name can only be the line's own.
    const storedTitle = line[CART_LINE_TITLE_FIELD]

    return {
      ...rowId,
      product: {
        id: productId,
        ...(typeof storedTitle === 'string' && storedTitle !== '' ? { title: storedTitle } : {}),
        available: false,
        ...nothingOrderable,
      },
      ...(variantName === undefined ? {} : { variant: { name: variantName, available: false, ...nothingOrderable } }),
      quantity,
      unitPrice: 0,
      total: 0,
      availability: 'unavailable',
      ...nothingOrderable,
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
    ...maxQuantityOf(rule, resolveStockTarget(product).available),
  }

  if (variantName !== undefined && !variantKnown) {
    // The variant was renamed or removed after the line was added. Price and stock are
    // looked up by name and would fall back to the product's own, so the line is not
    // priced as something the customer did not choose.
    return {
      ...rowId,
      product: productView,
      variant: { name: variantName, available: false, ...nothingOrderable },
      quantity,
      unitPrice: 0,
      total: 0,
      availability: 'unavailable',
      ...nothingOrderable,
    }
  }

  if (variantMissing) {
    // Not priced at the product's own price: that is what the line would have been sold
    // at before it was refused, and showing it would present the line as orderable.
    return {
      ...rowId,
      product: productView,
      quantity,
      unitPrice: 0,
      total: 0,
      availability: 'variant_required',
      variantChoices: toVariantChoices(product, rule),
      ...nothingOrderable,
    }
  }

  const target = resolveStockTarget(product, variantName)
  // An order adds up every line that draws from the same stock number, so a line can only
  // have what the other lines of the cart leave of it. Comparing the line's quantity with
  // the whole stock would call a line available that the order then refuses, and that
  // `maxQuantity` (which does subtract the other lines) already reports as too large.
  const leftForThisLine = roundQuantity(target.available - claimedByOtherLines)
  const availability: CartLineAvailability = !target.tracked
    ? 'available'
    : target.available <= 0
      ? 'out_of_stock'
      : leftForThisLine < quantity
        ? 'insufficient_stock'
        : 'available'
  const unitPrice = resolveUnitPrice(product, variantName)

  return {
    ...rowId,
    product: productView,
    ...(variantName === undefined
      ? {}
      : {
          variant: {
            name: variantName,
            price: unitPrice,
            available: hasStock(product, variantName),
            ...maxQuantityOf(rule, target.available),
          },
        }),
    quantity,
    unitPrice,
    total: calculateLineTotal(unitPrice, quantity, roundMoney),
    availability,
    ...maxQuantityOf(rule, target.available, claimedByOtherLines),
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

  const variantRule = getVariantRule(payload)
  const resolved: ResolvedCartLine[] = []
  for (const line of lines) {
    const productId = getRelationshipId(line.product)
    // A line without a product id cannot be shown, changed by product or ordered.
    if (productId !== undefined) {
      resolved.push(resolveCartLine(line, productId, products.get(String(productId)), variantRule))
    }
  }

  // What the whole cart asks for per stock number. An order adds its lines up the same
  // way, so a line can only have what the other lines leave of a number they share. Lines
  // that cannot be ordered have no key: they must be removed before any order is made.
  const demand = new Map<string, number>()
  for (const { quantity, stockKey } of resolved) {
    if (stockKey !== undefined) {
      demand.set(stockKey, roundQuantity((demand.get(stockKey) ?? 0) + quantity))
    }
  }

  const roundMoney = getRoundMoney(payload)
  const rule = variantRule.maxQuantity
  const items = resolved.map((entry) =>
    toCartViewLine(
      entry,
      entry.stockKey === undefined ? 0 : roundQuantity((demand.get(entry.stockKey) ?? 0) - entry.quantity),
      roundMoney,
      rule,
    ),
  )

  return {
    id: cart.id,
    items,
    subtotal: roundMoney(items.reduce((sum, line) => sum + line.total, 0)),
  }
}
