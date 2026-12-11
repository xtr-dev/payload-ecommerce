import type { Payload } from 'payload'

import type { LocalApiAccess } from './access.js'
import type { UntypedDocument } from './documents.js'
import type { DocumentId } from './relationships.js'

import type { EcommerceSlugs } from './slugs.js'

import { getRelationshipId } from './relationships.js'

/**
 * A product picture on an order line: the fields Payload gives every upload document
 * that are needed to show it. Other fields of the host's media collection are left out.
 * A picture whose document no longer exists has only its `id`.
 */
export interface OrderLineImage<TId = DocumentId> {
  id: TId
  url?: string
  thumbnailURL?: string
  filename?: string
  mimeType?: string
  width?: number
  height?: number
  /** The collection's `alt` field, when it has one. */
  alt?: string
  /** The resized versions, when the media collection defines `imageSizes`. */
  sizes?: Record<string, unknown>
}

/**
 * What an order line says about its product, next to the variant name, quantity, price
 * and total the line stores itself: enough to show the line and link to the product.
 * Prices, stock numbers, variants and the product's other fields are not part of it. The
 * price that counts for the order is the line's own `price`.
 *
 * A product that no longer exists has only its `id`.
 */
export interface OrderLineProduct<TId = DocumentId> {
  id: TId
  title?: string
  slug?: string
  sku?: string
  images?: OrderLineImage[]
}

/** The id part of a relationship field's type: what is left without the populated document. */
type IdOnly<TValue> = Exclude<TValue, object>

type OrderResultLine<TLine> = {
  [TKey in keyof TLine]: TKey extends 'product' ? OrderLineProduct<IdOnly<TLine[TKey]>> : TLine[TKey]
}

type OrderResultLines<TLines> = TLines extends Array<infer TLine> ? Array<OrderResultLine<TLine>> : TLines

/**
 * An order as the order helpers return it: the order document `TOrder` with `user` and
 * `coupon` always as ids, never as populated documents, and each line's `product` as an
 * `OrderLineProduct`. Every other field has the type it has on `TOrder`.
 *
 * `couponCode` is added to it: the code of the order's coupon, so an order page can show
 * which discount code was used without reading the coupons collection, which customers
 * have no access to. It is the code the coupon has now, and it is absent when the order
 * has no coupon or the coupon was deleted.
 *
 * The result is meant to be safe to send to the customer the order belongs to. Server
 * code that needs the user, coupon or full products reads them with the Local API.
 */
export type OrderResult<TOrder = UntypedDocument> = {
  [TKey in keyof TOrder]: TKey extends 'coupon' | 'user'
    ? IdOnly<TOrder[TKey]>
    : TKey extends 'items'
      ? OrderResultLines<TOrder[TKey]>
      : TOrder[TKey]
} & { couponCode?: string }

/**
 * Copies the keys of `types` from `source` whose value is of the type named there,
 * leaving out the empty ones. The caller names the result type: the check that a value
 * has the named type happens at run time.
 */
const pick = <TPicked>(
  source: Record<string, unknown>,
  types: { [TKey in keyof TPicked]-?: 'number' | 'object' | 'string' },
): Partial<TPicked> => {
  const picked: Record<string, unknown> = {}
  for (const [key, type] of Object.entries(types)) {
    const value = source[key]
    if (value !== null && typeof value === type) {
      picked[key] = value
    }
  }

  return picked as Partial<TPicked>
}

/**
 * Reduces a media relationship value (an id or a populated upload document) to the
 * fields of `OrderLineImage`, or returns `undefined` when it holds no id.
 */
export const toOrderLineImage = (image: unknown): OrderLineImage | undefined => {
  const id = getRelationshipId(image)
  if (id === undefined) {
    return undefined
  }
  if (typeof image !== 'object' || image === null) {
    return { id }
  }

  return {
    id,
    ...pick<Omit<OrderLineImage, 'id'>>(image as Record<string, unknown>, {
      alt: 'string',
      filename: 'string',
      height: 'number',
      mimeType: 'string',
      sizes: 'object',
      thumbnailURL: 'string',
      url: 'string',
      width: 'number',
    }),
  }
}

const toOrderLineProduct = (id: DocumentId, product: Record<string, unknown> | undefined): OrderLineProduct => {
  if (!product) {
    return { id }
  }

  return {
    id,
    ...pick<Pick<OrderLineProduct, 'sku' | 'slug' | 'title'>>(product, {
      sku: 'string',
      slug: 'string',
      title: 'string',
    }),
    images: (Array.isArray(product.images) ? product.images : [])
      .map(toOrderLineImage)
      .filter((image): image is OrderLineImage => image !== undefined),
  }
}

/**
 * Turns order documents into what the order helpers return (see `OrderResult`).
 *
 * The orders may have been read at any depth. `user` and `coupon` are reduced to their
 * ids. The products of all lines are read here, once each, and reduced to an
 * `OrderLineProduct`. The coupons of the orders are read once as well, for their code
 * only (`couponCode`); orders without a coupon cost no read.
 *
 * Both reads are the plugin's own (`trusted`), also for helpers that act as a user. A
 * customer cannot read the coupons collection, and the code on their own order is the
 * one they entered, or one the shop applied to that order for them; no other field of
 * the coupon (its limits, its use count) leaves this function. For the products the
 * access rules hide a product that is no longer `active` from a customer, and an order
 * placed last year still has to show what was bought. Only the listed fields leave this
 * function, so the customer learns nothing about the product beyond its title, slug, SKU
 * and pictures.
 *
 * Fields are picked here in code rather than with the Local API's `select` and
 * `populate` options, so the result does not depend on how the installed Payload release
 * treats those options or on a `defaultPopulate` the host sets on its collections.
 */
export const toOrderResults = async (
  payload: Payload,
  { coupons: couponsSlug, products: productsSlug }: Pick<EcommerceSlugs, 'coupons' | 'products'>,
  trusted: LocalApiAccess['trusted'],
  orders: UntypedDocument[],
): Promise<UntypedDocument[]> => {
  const productIds = new Map<string, DocumentId>()
  for (const order of orders) {
    for (const line of Array.isArray(order.items) ? order.items : []) {
      const productId = getRelationshipId(line?.product)
      if (productId !== undefined) {
        productIds.set(String(productId), productId)
      }
    }
  }

  const products = new Map<string, Record<string, unknown>>()
  if (productIds.size > 0) {
    // Depth 1 populates the pictures, which an order page shows next to the title.
    const { docs } = await payload.find({
      ...trusted,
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

  const couponIds = new Map<string, DocumentId>()
  for (const order of orders) {
    const couponId = getRelationshipId(order.coupon)
    if (couponId !== undefined) {
      couponIds.set(String(couponId), couponId)
    }
  }

  const couponCodes = new Map<string, string>()
  if (couponIds.size > 0) {
    const { docs } = await payload.find({
      ...trusted,
      collection: couponsSlug,
      depth: 0,
      limit: couponIds.size,
      pagination: false,
      where: { id: { in: [...couponIds.values()] } },
    })
    for (const coupon of docs) {
      if (typeof coupon.code === 'string') {
        couponCodes.set(String(coupon.id), coupon.code)
      }
    }
  }

  return orders.map((order) => {
    const result: UntypedDocument = { ...order }

    // A host can have given its orders a `couponCode` field of its own. A value stored
    // there is the host's and stays; only an order without one gets the coupon's code.
    const couponCode = couponCodes.get(String(getRelationshipId(order.coupon)))
    if (couponCode !== undefined && (order.couponCode === undefined || order.couponCode === null)) {
      result.couponCode = couponCode
    }

    // A relationship that is not set stays as it was read (null, or absent).
    for (const field of ['user', 'coupon']) {
      if (typeof result[field] === 'object' && result[field] !== null) {
        result[field] = getRelationshipId(result[field])
      }
    }

    if (Array.isArray(order.items)) {
      result.items = order.items.map((line: Record<string, unknown>) => {
        const productId = getRelationshipId(line?.product)

        // A line without a product id has nothing to look up and is returned as stored.
        return productId === undefined
          ? line
          : { ...line, product: toOrderLineProduct(productId, products.get(String(productId))) }
      })
    }

    return result
  })
}
