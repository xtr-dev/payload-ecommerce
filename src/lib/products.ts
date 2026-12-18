import type { PaginatedDocs, Payload, PayloadRequest } from 'payload'

import { createLocalReq, NotFound } from 'payload'

import type { HelperAccessOptions } from './access.js'
import type { CartViewVariant } from './cartView.js'
import type { UntypedDocument } from './documents.js'
import type { LineOrderRejection } from './orderRejection.js'
import type { DocumentId } from './relationships.js'
import type { EcommerceSlugs } from './slugs.js'

import { resolveLocalApiAccess } from './access.js'
import { adjustStock } from './atomic.js'
import { toDocumentId } from './ids.js'
import { resolveUnitPrice } from './pricing.js'
import { buildProductSearchWhere } from './productSearch.js'
import type { MaxQuantityRule } from './quantity.js'
import {
  describeQuantityRule,
  findQuantityProblem,
  getAllowFractionalQuantities,
  getMaxQuantityRule,
  isValidQuantity,
  maxQuantityOf,
  toQuantity,
} from './quantity.js'
import { ECOMMERCE_CUSTOM_KEY } from './slugs.js'

/**
 * Lets `getProduct` and `getProducts` return products that are not for sale.
 *
 * By default both return `active` products only, whatever access the helpers run with:
 * they are what a storefront calls with an id or a filter from the URL, and the helpers
 * bypass access control unless told otherwise, so anything else would show visitors the
 * drafts and archived products of the shop.
 */
export interface ProductStatusOptions {
  /**
   * Set to `true` in server code that is meant to see drafts and archived products, such
   * as an admin screen or an import. Only the boolean `true` counts. A value read from a
   * query string or a form is text (`'true'`), so a request cannot switch this on by
   * naming it, also when its parameters are passed on as they came in.
   */
  allowAnyStatus?: boolean
}

export interface GetProductsParams extends ProductStatusOptions {
  category?: DocumentId
  /**
   * The status to list. `active` when left out. Another status is only accepted together
   * with `allowAnyStatus: true`, and `getProducts` throws without it.
   */
  status?: 'draft' | 'active' | 'archived'
  minPrice?: number
  maxPrice?: number
  /**
   * Text to look for in the product's title, SKU and description (case-insensitive,
   * anywhere in the value). The description is searched through `descriptionText`, the
   * plain-text copy the products collection keeps of it, so a product that was last saved
   * before that field existed is not found by its description until it is saved again or
   * `backfillProductDescriptionText` has run.
   */
  search?: string
  limit?: number
  page?: number
  /**
   * The field to sort by, passed on to Payload's `sort` (for example `'price'`, or
   * `'-createdAt'` for newest first). Payload's default order when left out. The sort
   * applies before paging, so a host can page through a sorted catalogue. Check a value
   * that comes from a request against the fields you mean to offer before passing it on.
   */
  sort?: string | string[]
  /** How deep relationships are populated. 2 when left out. */
  depth?: number
}

export interface InventoryOptions {
  /** Request whose transaction the stock read and write should run in. */
  req?: PayloadRequest
}

/** The last argument of `checkLine`. */
export interface CheckLineOptions extends InventoryOptions {
  /**
   * The quantity of the line. When given, a quantity the shop does not sell in is refused
   * with `invalid_quantity`. The stock is never compared with it: `checkInventory` does
   * that.
   */
  quantity?: number
}

export interface StockTarget {
  /** False when the line draws from no stock number; stock is then unlimited. */
  tracked: boolean
  /** Set when the stock is the named variant's own `inventory` number. */
  variant?: string
  /** Units in stock for this target; `Infinity` when not tracked. */
  available: number
}

/**
 * Decides which stock number an order line for `product` (optionally in `variant`) draws
 * from.
 *
 * - A variant that has its own `inventory` number always draws from that number, whether
 *   or not the product has `inventory.trackQuantity`. Someone who fills in "3" for a
 *   variant means that three can be sold, and the product's switch is about the product's
 *   own quantity. An explicit 0 is a number too: that variant is sold out.
 * - Every other line (no variant, an unknown variant name, or a variant whose `inventory`
 *   is left empty) follows the product: its `inventory.quantity` when the product has
 *   `inventory.trackQuantity`, and no stock at all (unlimited) when it does not.
 *
 * New carts and orders never hold an unknown variant name (see `findLineProblem`). The
 * fallback for one remains for orders stored before that was checked and for products
 * whose variants were renamed afterwards: cancelling such an order has to put its units
 * back where they were taken from.
 *
 * Whether a line without a variant is accepted at all for a product that has variants is
 * not decided here (see `findLineProblem` and the `allowLinesWithoutVariant` option).
 */
export const resolveStockTarget = (product: any, variant?: null | string): StockTarget => {
  if (variant) {
    const variantData = (product?.variants || []).find(
      (candidate: { name?: string }) => candidate?.name === variant,
    )
    if (variantData && typeof variantData.inventory === 'number') {
      return { available: variantData.inventory, tracked: true, variant }
    }
  }

  if (!product?.inventory?.trackQuantity) {
    return { available: Infinity, tracked: false }
  }

  return { available: product.inventory.quantity || 0, tracked: true }
}

/** Tells whether the product has at least one variant a line could name. */
const hasVariants = (product: any): boolean =>
  Array.isArray(product?.variants) && product.variants.some((variant: any) => typeof variant?.name === 'string')

/**
 * Tells whether the plugin was configured with `allowLinesWithoutVariant: true`, read
 * from the Payload config where the plugin recorded it, so hooks and helpers apply the
 * same rule. Only the boolean `true` switches it on.
 */
const getAllowLinesWithoutVariant = (payload: Payload): boolean => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as { allowLinesWithoutVariant?: unknown } | undefined

  return custom?.allowLinesWithoutVariant === true
}

/**
 * The shop-wide settings `findLineProblem` and the cart result need to judge a line that
 * names no variant.
 */
export interface VariantRule {
  /** The plugin's `allowLinesWithoutVariant` option. */
  allowLinesWithoutVariant: boolean
  /** How the `maxQuantity` of each of `variantChoices` is worked out. */
  maxQuantity: MaxQuantityRule
}

/** The `VariantRule` of the shop `payload` runs. */
export const getVariantRule = (payload: Payload): VariantRule => ({
  allowLinesWithoutVariant: getAllowLinesWithoutVariant(payload),
  maxQuantity: getMaxQuantityRule(payload),
})

/**
 * Tells whether a line for `product` has to name a variant and does not: the product has
 * variants, the line has none, and the shop does not run with `allowLinesWithoutVariant`.
 */
export const isVariantMissing = (product: any, variant: null | string | undefined, rule: VariantRule): boolean =>
  !variant && !rule.allowLinesWithoutVariant && hasVariants(product)

/**
 * The variants of `product` a customer can be asked to choose from, each in the shape a
 * cart result gives the variant of a line: name, unit price, whether it is sold out, and
 * the most an empty cart could order of it. Stock numbers and SKUs are left out.
 *
 * Empty for a product that is not `active`: nothing of a product that is not for sale is
 * shown to a customer.
 */
export const toVariantChoices = (product: any, rule: MaxQuantityRule): CartViewVariant[] => {
  if (product?.status !== 'active' || !Array.isArray(product.variants)) {
    return []
  }

  return product.variants
    .filter((variant: any) => typeof variant?.name === 'string')
    .map((variant: { name: string }) => {
      const target = resolveStockTarget(product, variant.name)

      return {
        name: variant.name,
        price: resolveUnitPrice(product, variant.name),
        available: !target.tracked || target.available > 0,
        ...maxQuantityOf(rule, target.available),
      }
    })
}

export interface LineProblem {
  /** English description for the error message. */
  message: string
  rejection: LineOrderRejection
}

/**
 * Tells what is wrong with a cart or order line for `product` in `variant`, or returns
 * `undefined` when the line can be priced and stocked as written.
 *
 * A variant name has to be exactly the `name` of one of the product's variants. Price and
 * stock are both looked up by that name and fall back to the product's own price and
 * stock when nothing matches, so a line with a misspelt name ("large" for "Large") would
 * otherwise be sold at the product's price and leave the real variant's stock untouched,
 * while the order still reads as that variant to whoever ships it. A product without
 * variants has no names to match, so every variant name on a line for it is refused.
 *
 * A line without a variant (missing, null or empty) is refused for a product that has
 * variants, with the variants to choose from in the rejection: it would be sold at the
 * product's price and from the product's stock, which on such a product are usually
 * only the fallback for its variants. With the plugin's `allowLinesWithoutVariant`
 * option it is accepted as the product itself. A product without variants is always
 * ordered without one.
 *
 * With `requireActive`, a product whose `status` is not `active` is refused first, so
 * that customers cannot buy drafts and archived products they know the id of. The message
 * for it names the product by id only: the caller may not be allowed to read its title.
 */
export const findLineProblem = (
  product: any,
  productId: DocumentId,
  variant: null | string | undefined,
  { requireActive = false, variantRule }: { requireActive?: boolean; variantRule: VariantRule },
): LineProblem | undefined => {
  if (requireActive && product?.status !== 'active') {
    return {
      message: `Product ${productId} is not available`,
      rejection: { type: 'line', reason: 'product_unavailable', product: productId },
    }
  }

  if (!variant) {
    if (!isVariantMissing(product, variant, variantRule)) {
      return undefined
    }

    // The title is only used for a product that is for sale: a direct order create also
    // gets here for a draft, whose name the caller may not be allowed to read.
    const label = product?.status === 'active' && product?.title ? `"${product.title}"` : `Product ${productId}`
    return {
      message: `${label} has variants and the line names none`,
      rejection: {
        type: 'line',
        reason: 'variant_required',
        product: productId,
        variantChoices: toVariantChoices(product, variantRule.maxQuantity),
      },
    }
  }

  const names: unknown[] = (product?.variants || []).map((candidate: { name?: unknown }) => candidate?.name)
  if (names.includes(variant)) {
    return undefined
  }

  const name = product?.title ? `"${product.title}"` : `Product ${productId}`
  return {
    message: `${name} has no variant "${variant}"`,
    rejection: { type: 'line', reason: 'unknown_variant', product: productId, variant },
  }
}

/**
 * The message shown when an order asks for more units than are in stock. `available` is
 * left out when the number that was read may be out of date, which is the case after
 * losing a race against another order.
 */
export const describeStockShortage = (
  product: any,
  variant: null | string | undefined,
  requested: number,
  available?: number,
): string => {
  const name = product?.title ? `"${product.title}"` : `product ${product?.id}`
  const variantPart = variant ? ` (variant "${variant}")` : ''
  const availablePart = available === undefined ? '' : `, ${available} available`

  return `Not enough stock for ${name}${variantPart}: ${requested} requested${availablePart}`
}

/** The helpers of `getEcommerce(payload).products`. `TProduct` is the type of a product document. */
export interface ProductHelpers<TProduct = UntypedDocument> {
  /**
   * Tells whether `quantity` units can be ordered, and how many are in stock: of the
   * variant when it has a stock number of its own, of the product otherwise, and
   * `Infinity` when neither is tracked (see `resolveStockTarget`). This is a read, so two
   * concurrent callers can both be told "available" for the last unit; `reduceInventory`
   * decides. The quantity is compared as given and not checked against the quantity rule.
   */
  checkInventory: (
    productId: DocumentId,
    quantity: number,
    variant?: string,
    options?: InventoryOptions,
  ) => Promise<{ available: boolean; quantity: number }>
  /**
   * Tells whether `addToCart` would refuse a new line for `productId` in `variant`, without
   * writing anything. Returns the rejection it would give, or `null` when it would take
   * the line:
   *
   * - `product_unavailable`: no product has this id, or its status is not `active`.
   * - `variant_required`: the product has variants and `variant` is empty, unless the shop
   *   runs with `allowLinesWithoutVariant`. The rejection lists the variants to choose from.
   * - `unknown_variant`: the product has no variant with exactly this name.
   * - `invalid_quantity`: only when `options.quantity` is given and is not a quantity the
   *   shop sells in.
   *
   * The stock is not checked. Call this before `checkInventory`, which reports the
   * product's own stock for a line that names no variant or an unknown one.
   */
  checkLine: (productId: DocumentId, variant?: string, options?: CheckLineOptions) => Promise<LineOrderRejection | null>
  /**
   * Returns the product with its relationships populated (depth 2). Throws Payload's
   * `NotFound` when it does not exist, and also when its status is not `active`, unless
   * `allowAnyStatus: true` is passed (see `ProductStatusOptions`).
   */
  getProduct: (id: DocumentId, options?: ProductStatusOptions) => Promise<TProduct>
  /**
   * Returns a page of `active` products. With `allowAnyStatus: true`, `status` selects
   * another status; without it, a `status` other than `active` throws.
   */
  getProducts: (params?: GetProductsParams) => Promise<PaginatedDocs<TProduct>>
  /**
   * Takes `quantity` units out of stock in one atomic step and returns the product.
   * Throws when fewer units are left, leaving the stock untouched, and for a quantity
   * that is not a whole number of at least 1 (or, with `allowFractionalQuantities`, not
   * above 0 with at most six decimals). Does nothing when the line draws from no stock
   * number: the product does not track its quantity and the variant has no number.
   */
  reduceInventory: (
    productId: DocumentId,
    quantity: number,
    variant?: string,
    options?: InventoryOptions,
  ) => Promise<TProduct>
  /**
   * Puts `quantity` units back in stock in one atomic step and returns the product.
   * Throws for a quantity `reduceInventory` would refuse. Does nothing when the line
   * draws from no stock number.
   */
  restoreInventory: (
    productId: DocumentId,
    quantity: number,
    variant?: string,
    options?: InventoryOptions,
  ) => Promise<TProduct>
}

export const createProductHelpers = <TProduct = UntypedDocument>(
  payload: Payload,
  slugs: EcommerceSlugs,
  accessOptions: HelperAccessOptions = {},
): ProductHelpers<TProduct> => {
  const productsSlug = slugs.products
  /** A product id in the type the products collection stores, also when it arrived as text. */
  const productIdOf = (id: DocumentId): DocumentId => toDocumentId(payload, productsSlug, id)
  // getProduct and getProducts read on behalf of the caller; the inventory helpers are
  // stock bookkeeping and always bypass access control.
  const { caller, trusted } = resolveLocalApiAccess(accessOptions)

  const getProduct = async (id: DocumentId, options: ProductStatusOptions = {}) => {
    const product = await payload.findByID({
      ...caller,
      collection: productsSlug,
      id: productIdOf(id),
      depth: 2,
    })

    if (product.status !== 'active' && options?.allowAnyStatus !== true) {
      // The same error, with the same translated message, as Payload gives above for an
      // id that no product has: the answer must not tell a visitor that a product with
      // this id exists and is not on sale yet.
      const req = caller.req ?? (await createLocalReq({ user: caller.user ?? undefined }, payload))
      throw new NotFound(req.t)
    }

    return product
  }

  const getProducts = async (params: GetProductsParams = {}) => {
    const {
      allowAnyStatus,
      category,
      depth = 2,
      status,
      minPrice,
      maxPrice,
      search,
      limit = 10,
      page = 1,
      sort,
    } = params

    // Compared with the boolean itself, never by truthiness: the parameters of a listing
    // route often come from a query string, where every value is text.
    if (status !== undefined && status !== null && status !== 'active' && allowAnyStatus !== true) {
      throw new Error(
        `getProducts: products with status ${JSON.stringify(status)} are only returned with allowAnyStatus: true. ` +
          'Pass it from server code that may see products that are not for sale, and never pass a status from a request.',
      )
    }

    const where: any = {}

    if (category) {
      where.categories = { contains: toDocumentId(payload, slugs.categories, category) }
    }

    where.status = { equals: status ?? 'active' }

    if (minPrice !== undefined || maxPrice !== undefined) {
      where.price = {}
      if (minPrice !== undefined) {
        where.price.greater_than_equal = minPrice
      }
      if (maxPrice !== undefined) {
        where.price.less_than_equal = maxPrice
      }
    }

    // The search is a condition of its own next to the other filters, so that it can
    // never widen them: see buildProductSearchWhere for the fields and the matching.
    const searched = search
      ? { and: [where, await buildProductSearchWhere(payload, { caller, productsSlug, search, where })] }
      : where

    return await payload.find({
      ...caller,
      collection: productsSlug,
      where: searched,
      limit,
      page,
      depth,
      sort,
    })
  }

  const loadProduct = async (productId: DocumentId, req?: PayloadRequest) => {
    const product = await payload.findByID({
      ...trusted,
      id: productIdOf(productId),
      collection: productsSlug,
      depth: 0,
      disableErrors: true,
      req: req ?? trusted.req,
    })

    if (!product) {
      throw new Error(`Product not found: ${productId}`)
    }

    return product
  }

  /**
   * The quantity of a stock change as a number, or an error when it is not one the shop
   * sells in. Stock that is moved by hand follows the same rule as an order line, so the
   * helpers cannot leave half a unit behind in a shop that sells whole ones.
   */
  const stockQuantity = (helper: string, given: unknown): number => {
    const quantity = toQuantity(given)
    const allowFractions = getAllowFractionalQuantities(payload)
    if (!isValidQuantity(quantity, allowFractions)) {
      throw new Error(`${helper}: quantity ${String(given)} is not valid, it has to be ${describeQuantityRule(allowFractions)}`)
    }
    return quantity
  }

  /**
   * Tells whether `quantity` units can be ordered. A line that draws from no stock number
   * is always available. This is a read, so two concurrent callers can both be told
   * "available" for the last unit; `reduceInventory` is what decides.
   */
  const checkInventory = async (
    productId: DocumentId,
    quantity: number,
    variant?: string,
    options: InventoryOptions = {},
  ) => {
    const target = resolveStockTarget(await loadProduct(productId, options.req), variant)

    return { available: !target.tracked || target.available >= quantity, quantity: target.available }
  }

  /**
   * The refusal `addToCart` would give a new line, through the same checks as the carts
   * hook (`findLineProblem`, `findQuantityProblem`). A product that cannot be read, also
   * for an id that is not valid for the database, is unavailable, as it is for a cart.
   */
  const checkLine = async (
    productId: DocumentId,
    variant?: string,
    options: CheckLineOptions = {},
  ): Promise<LineOrderRejection | null> => {
    const id = productIdOf(productId)
    const product = await payload
      .findByID({ ...trusted, id, collection: productsSlug, depth: 0, disableErrors: true, req: options.req ?? trusted.req })
      .catch(() => null)

    const problem =
      findLineProblem(product, id, variant, { requireActive: true, variantRule: getVariantRule(payload) }) ??
      (options.quantity === undefined
        ? undefined
        : findQuantityProblem(id, variant, options.quantity, getAllowFractionalQuantities(payload)))

    return problem?.rejection ?? null
  }

  /**
   * Takes `quantity` units out of stock in one atomic step (see `adjustStock`) and returns
   * the product. Throws when fewer units are left, leaving the stock untouched. Does
   * nothing for a line that draws from no stock number.
   */
  const reduceInventory = async (
    productId: DocumentId,
    givenQuantity: number,
    variant?: string,
    options: InventoryOptions = {},
  ) => {
    const quantity = stockQuantity('reduceInventory', givenQuantity)
    const product = await loadProduct(productId, options.req)
    const target = resolveStockTarget(product, variant)

    if (!target.tracked) {
      return product
    }

    const reduced = await adjustStock(payload, {
      delta: -quantity,
      productId: productIdOf(productId),
      productsSlug,
      req: options.req ?? trusted.req,
      variant: target.variant,
    })

    if (!reduced) {
      throw new Error(describeStockShortage(product, variant, quantity, target.available))
    }

    return await loadProduct(productId, options.req)
  }

  /**
   * Puts `quantity` units back in stock in one atomic step and returns the product. Does
   * nothing for a line that draws from no stock number.
   */
  const restoreInventory = async (
    productId: DocumentId,
    givenQuantity: number,
    variant?: string,
    options: InventoryOptions = {},
  ) => {
    const quantity = stockQuantity('restoreInventory', givenQuantity)
    const product = await loadProduct(productId, options.req)
    const target = resolveStockTarget(product, variant)

    if (!target.tracked) {
      return product
    }

    await adjustStock(payload, {
      delta: quantity,
      productId: productIdOf(productId),
      productsSlug,
      req: options.req ?? trusted.req,
      variant: target.variant,
    })

    return await loadProduct(productId, options.req)
  }

  const helpers: ProductHelpers = {
    getProduct,
    getProducts,
    checkInventory,
    checkLine,
    reduceInventory,
    restoreInventory,
  }

  // The Local API only knows the products slug as a string, so it returns untyped documents.
  // The object above is checked against the helper signatures with that untyped
  // document; which document type the collection really has is the caller's word.
  return helpers as unknown as ProductHelpers<TProduct>
}
