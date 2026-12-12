import type { Payload, Where } from 'payload'

import type { HelperAccessOptions } from './access.js'
import type { DeleteExpiredCartsOptions } from './cartExpiry.js'
import type { CartView, DocumentIdOf } from './cartView.js'
import type { UntypedDocument } from './documents.js'
import type { DocumentId } from './relationships.js'
import type { CustomerSafeOptions, FullDocumentOptions } from './resultOptions.js'
import type { EcommerceSlugs } from './slugs.js'

import { resolveLocalApiAccess } from './access.js'
import { deleteExpiredCarts, isCartExpired } from './cartExpiry.js'
import { toCartView } from './cartView.js'
import { toDocumentId } from './ids.js'
import { OrderRejectedError } from './orderRejection.js'
import { findQuantityProblem, getAllowFractionalQuantities, roundQuantity, toQuantity } from './quantity.js'
import { wantsFullDocument } from './resultOptions.js'

import { isSameDocument } from './relationships.js'

export interface AddToCartParams {
  productId: DocumentId
  /**
   * Units to add: a whole number of at least 1, or with the plugin's
   * `allowFractionalQuantities` option a number above 0 with at most six decimals. Added
   * to the quantity of the line the cart already has for this product and variant.
   */
  quantity: number
  variant?: string
  userId?: DocumentId
  sessionId?: string
}

/**
 * Whose cart a helper is allowed to act on: the signed-in user, or else the guest
 * session. The cart must belong to the `userId` when one is given, and to the `sessionId`
 * otherwise. An owner with neither matches no cart, so a visitor without a session
 * cookie reaches nothing.
 */
export interface CartOwner {
  userId?: DocumentId | null
  sessionId?: null | string
}

/**
 * Tells whether `cart` belongs to `owner` (see `CartOwner`). A user id may arrive as
 * text; ids are compared as text, which is what `isSameDocument` does.
 */
export const isCartOwnedBy = (
  payload: Payload,
  slugs: EcommerceSlugs,
  cart: Record<string, unknown>,
  owner: CartOwner,
): boolean => {
  if (owner.userId !== undefined && owner.userId !== null && owner.userId !== '') {
    return isSameDocument(cart.user, toDocumentId(payload, slugs.users, owner.userId))
  }

  return typeof owner.sessionId === 'string' && owner.sessionId !== '' && cart.sessionId === owner.sessionId
}

export interface UpdateCartItemParams {
  cartId: DocumentId
  /**
   * Whose cart this must be. When given, a cart of another user or session is refused
   * with `Cart not found`. Pass it whenever `cartId` comes from a request.
   */
  owner?: CartOwner
  productId: DocumentId
  /**
   * New quantity of the line; 0 or less removes the line. Anything else has to be a whole
   * number, or with the plugin's `allowFractionalQuantities` option a number with at most
   * six decimals.
   */
  quantity: number
  /**
   * Variant name of the line to change. Leave out to change the line that has no variant;
   * it never matches a line that has one.
   */
  variant?: null | string
}

export interface RemoveFromCartParams {
  cartId: DocumentId
  /**
   * Whose cart this must be. When given, a cart of another user or session is refused
   * with `Cart not found`. Pass it whenever `cartId` comes from a request.
   */
  owner?: CartOwner
  productId: DocumentId
  /**
   * Variant name of the line to remove. Leave out to remove the line that has no variant;
   * it never matches a line that has one.
   */
  variant?: null | string
}

/** A line of a cart document: `variant` is the variant's name, or empty for the product itself. */
export interface StoredCartLine {
  product?: unknown
  variant?: null | string
}

/**
 * A line of the `CartView` the cart helpers return by default: `variant` is an object
 * that holds the variant's name, or absent for the product itself.
 */
export interface CartViewLineIdentity {
  product?: unknown
  variant?: { name?: null | string } | null
}

/**
 * Tells whether a cart line is the line for `productId` in `variant`. A cart holds one
 * line per product + variant combination, so two variants of one product are two lines
 * and the product alone does not identify a line. "No variant" is a combination of its
 * own: an empty, null or missing variant only matches a line without a variant.
 *
 * The line can be one of a cart document (its `variant` is the name) or one of the
 * `CartView` the cart helpers return by default (its `variant` is `{ name, ... }`), so a
 * storefront can look a line up in the result it has without rebuilding it. `product` is
 * an id or an object with an `id` in both. `variant` is always the name.
 */
export function isSameCartLine(
  item: null | StoredCartLine | undefined,
  productId: unknown,
  variant?: null | string,
): boolean
export function isSameCartLine(
  item: CartViewLineIdentity | null | undefined,
  productId: unknown,
  variant?: null | string,
): boolean
export function isSameCartLine(
  item: CartViewLineIdentity | null | StoredCartLine | undefined,
  productId: unknown,
  variant?: null | string,
): boolean {
  const lineVariant = item?.variant
  // A CartView line holds the variant as an object; its name is what a stored line holds.
  const lineVariantName = typeof lineVariant === 'object' && lineVariant !== null ? lineVariant.name : lineVariant

  return isSameDocument(item?.product, productId) && (lineVariantName || null) === (variant || null)
}

/**
 * The helpers of `getEcommerce(payload).cart`. `TCart` is the type of a cart document.
 *
 * Every helper that returns a cart returns a `CartView` by default: picked fields that
 * are safe to send to the customer the cart belongs to. With `{ fullDocument: true }` as
 * the last argument it returns the cart document instead, with its relationships
 * populated (whole product documents, the user document, the session id), which must
 * not be sent to a browser as it is.
 */
export interface CartHelpers<TCart = UntypedDocument> {
  /**
   * Adds a product to the cart of the user or guest session, creating the cart when there
   * is none or the existing one has expired. Every change to a cart moves its expiry to
   * 30 days from now. Throws an `OrderRejectedError` (`{ type: 'line', reason:
   * 'invalid_quantity' }`) for a quantity the shop does not sell in, before anything is
   * read or written. The carts collection refuses the line with the same error when the
   * product is not for sale (`product_unavailable`), does not have the variant
   * (`unknown_variant`), or has variants and none is named (`variant_required`, unless
   * the plugin runs with `allowLinesWithoutVariant`).
   */
  addToCart: {
    (params: AddToCartParams, options: FullDocumentOptions): Promise<TCart>
    (params: AddToCartParams, options?: CustomerSafeOptions): Promise<CartView<DocumentIdOf<TCart>>>
  }
  /**
   * Removes every line from the cart. Throws when the cart does not exist or has expired,
   * and, when `owner` is given, when the cart belongs to another user or session.
   */
  clearCart: {
    (cartId: DocumentId, owner: CartOwner | undefined, options: FullDocumentOptions): Promise<TCart>
    (cartId: DocumentId, owner?: CartOwner, options?: CustomerSafeOptions): Promise<CartView<DocumentIdOf<TCart>>>
  }
  /** Deletes every expired cart in this collection and returns how many were deleted. */
  deleteExpiredCarts: (options?: Omit<DeleteExpiredCartsOptions, 'cartsSlug'>) => Promise<{ deleted: number }>
  /** Returns the cart of the user or guest session, or null when there is none or it has expired. */
  getCart: {
    (
      userId: DocumentId | undefined,
      sessionId: string | undefined,
      options: FullDocumentOptions,
    ): Promise<null | TCart>
    (
      userId?: DocumentId,
      sessionId?: string,
      options?: CustomerSafeOptions,
    ): Promise<CartView<DocumentIdOf<TCart>> | null>
  }
  /**
   * Removes the cart line for this product and variant. Other lines of the same product
   * (other variants) stay. Does nothing when the cart has no such line.
   */
  removeFromCart: {
    (params: RemoveFromCartParams, options: FullDocumentOptions): Promise<TCart>
    (params: RemoveFromCartParams, options?: CustomerSafeOptions): Promise<CartView<DocumentIdOf<TCart>>>
  }
  /**
   * Sets the quantity of the cart line for this product and variant, or removes the line
   * when the quantity is 0 or less. Throws `Item not found in cart` when the cart has no
   * line for exactly this product + variant combination, and an `OrderRejectedError`
   * (`{ type: 'line', reason: 'invalid_quantity' }`) for a quantity the shop does not
   * sell in. A stored line without a variant for a product that has variants can only be
   * removed: another quantity above 0 is refused with `variant_required`.
   */
  updateCartItem: {
    (params: UpdateCartItemParams, options: FullDocumentOptions): Promise<TCart>
    (params: UpdateCartItemParams, options?: CustomerSafeOptions): Promise<CartView<DocumentIdOf<TCart>>>
  }
}

export const createCartHelpers = <TCart = UntypedDocument>(
  payload: Payload,
  slugs: EcommerceSlugs,
  accessOptions: HelperAccessOptions = {},
): CartHelpers<TCart> => {
  const cartsSlug = slugs.carts
  // Ids passed to the helpers may arrive as text (from a URL or a JSON body); each is
  // converted to the id type of its collection before it is stored or used in a query.
  const cartIdOf = (id: DocumentId): DocumentId => toDocumentId(payload, cartsSlug, id)
  const productIdOf = (id: DocumentId): DocumentId => toDocumentId(payload, slugs.products, id)

  // Every cart read and write is made on behalf of the caller, so with
  // `overrideAccess: false` a user only reaches their own cart.
  const { caller } = resolveLocalApiAccess(accessOptions)

  /**
   * Refuses a quantity the shop does not sell in with the same error the carts collection
   * gives for it, so a caller reads the cause with `getOrderRejection` whichever of the
   * two refused. The helpers check it themselves because the collection's check is a
   * hook, which does not run when the plugin is `disabled`, and because it has to happen
   * before the quantity is added to a stored one.
   */
  const assertQuantity = (productId: DocumentId, variant: null | string | undefined, quantity: number): void => {
    const problem = findQuantityProblem(productId, variant, quantity, getAllowFractionalQuantities(payload))
    if (problem) {
      throw new OrderRejectedError({
        collection: cartsSlug,
        message: problem.message,
        path: 'items',
        rejection: problem.rejection,
        req: caller.req,
      })
    }
  }

  /**
   * What a helper call returns and how deep it reads for it. With `fullDocument: true`
   * the cart document goes back as the Local API returns it at its default depth. For
   * the default result the cart is read and written at depth 0, since `toCartView` reads
   * the products itself and nothing else of the populated documents is used.
   */
  const resultFor = (options: unknown) => {
    const full = wantsFullDocument(options)

    return {
      depth: full ? {} : { depth: 0 },
      toResult: async (cart: UntypedDocument): Promise<unknown> =>
        full ? cart : await toCartView(payload, slugs.products, caller, cart),
    }
  }

  /**
   * Finds the cart of a user or guest session that has not expired, the most recently
   * changed one first. An expired cart is treated as absent; it stays in the database
   * until `deleteExpiredCarts` removes it.
   */
  const findActiveCart = async (userId?: DocumentId, sessionId?: string, depth: { depth?: number } = {}) => {
    if (!userId && !sessionId) {
      throw new Error('Either userId or sessionId is required')
    }

    const owner: Where = userId
      ? { user: { equals: toDocumentId(payload, slugs.users, userId) } }
      : { sessionId: { equals: sessionId } }

    const { docs } = await payload.find({
      ...caller,
      ...depth,
      collection: cartsSlug,
      limit: 1,
      sort: '-updatedAt',
      where: {
        and: [
          owner,
          {
            or: [
              { expiresAt: { greater_than: new Date().toISOString() } },
              { expiresAt: { exists: false } },
            ],
          },
        ],
      },
    })

    return docs[0] || null
  }

  /**
   * Loads a cart by id for a change. Throws when the cart does not exist or has expired,
   * since an expired cart is treated as absent. When `owner` is given, a cart of someone
   * else is refused with the same error, so a cart id cannot be probed for whether it
   * exists. Without `owner` any cart id is accepted, which is the behaviour of releases
   * that did not have the argument.
   */
  const loadActiveCart = async (cartId: DocumentId, owner?: CartOwner, depth: { depth?: number } = {}) => {
    const cart = await payload.findByID({
      ...caller,
      ...depth,
      id: cartIdOf(cartId),
      collection: cartsSlug,
      disableErrors: true,
    })

    if (!cart || isCartExpired(cart) || (owner !== undefined && !isCartOwnedBy(payload, slugs, cart, owner))) {
      throw new Error('Cart not found')
    }

    return cart
  }

  /**
   * Adds a product to the cart of the user or guest session, creating the cart when there
   * is none or the existing one has expired. Every change to a cart moves its expiry to
   * 30 days from now.
   */
  const addToCart = async (
    { productId: givenProductId, quantity: givenQuantity, variant, userId, sessionId }: AddToCartParams,
    options?: unknown,
  ): Promise<any> => {
    const { depth, toResult } = resultFor(options)
    const productId = productIdOf(givenProductId)
    const quantity = toQuantity(givenQuantity)
    assertQuantity(productId, variant, quantity)
    let cart = await findActiveCart(userId, sessionId, depth)

    if (cart) {
      const items = cart.items || []
      const existingItemIndex = items.findIndex((item: any) => isSameCartLine(item, productId, variant))

      if (existingItemIndex >= 0) {
        // Rounded so that 0.1 added to 0.2 is 0.3. When the stored quantity is one the
        // shop no longer sells in (1.5 from before it sold whole units only) the sum is
        // not either, and the carts collection refuses it: that line has to be set to a
        // valid quantity with updateCartItem, or removed, first.
        items[existingItemIndex].quantity = roundQuantity(toQuantity(items[existingItemIndex].quantity) + quantity)
      } else {
        items.push({ product: productId, variant, quantity })
      }

      cart = await payload.update({
        ...caller,
        ...depth,
        collection: cartsSlug,
        id: cart.id,
        data: { items },
      })
    } else {
      cart = await payload.create({
        ...caller,
        ...depth,
        collection: cartsSlug,
        data: {
          user: toDocumentId(payload, slugs.users, userId),
          sessionId,
          items: [{ product: productId, variant, quantity }],
        },
      })
    }

    return await toResult(cart)
  }

  /**
   * Sets the quantity of the cart line for this product and variant, or removes the line
   * when the quantity is 0 or less. Throws `Item not found in cart` when the cart has no
   * line for exactly this product + variant combination.
   */
  const updateCartItem = async (
    { cartId, owner, productId, quantity: givenQuantity, variant }: UpdateCartItemParams,
    options?: unknown,
  ): Promise<any> => {
    const { depth, toResult } = resultFor(options)
    const quantity = toQuantity(givenQuantity)
    const cart = await loadActiveCart(cartId, owner, depth)

    const items = cart.items || []
    const itemIndex = items.findIndex((item: any) => isSameCartLine(item, productId, variant))

    if (itemIndex === -1) {
      throw new Error('Item not found in cart')
    }

    if (quantity <= 0) {
      items.splice(itemIndex, 1)
    } else {
      assertQuantity(productIdOf(productId), variant, quantity)
      items[itemIndex].quantity = quantity
    }

    return await toResult(
      await payload.update({
        ...caller,
        ...depth,
        collection: cartsSlug,
        id: cartIdOf(cartId),
        data: { items },
      }),
    )
  }

  /**
   * Removes the cart line for this product and variant. Other lines of the same product
   * (other variants) stay. Does nothing when the cart has no such line.
   */
  const removeFromCart = async (
    { cartId, owner, productId, variant }: RemoveFromCartParams,
    options?: unknown,
  ): Promise<any> => {
    const { depth, toResult } = resultFor(options)
    const cart = await loadActiveCart(cartId, owner, depth)

    const items = (cart.items || []).filter((item: any) => !isSameCartLine(item, productId, variant))

    return await toResult(
      await payload.update({
        ...caller,
        ...depth,
        collection: cartsSlug,
        id: cartIdOf(cartId),
        data: { items },
      }),
    )
  }

  /** Returns the cart of the user or guest session, or null when there is none or it has expired. */
  const getCart = async (userId?: DocumentId, sessionId?: string, options?: unknown): Promise<any> => {
    const { depth, toResult } = resultFor(options)
    const cart = await findActiveCart(userId, sessionId, depth)

    return cart ? await toResult(cart) : null
  }

  const clearCart = async (cartId: DocumentId, owner?: CartOwner, options?: unknown): Promise<any> => {
    const { depth, toResult } = resultFor(options)
    await loadActiveCart(cartId, owner, depth)

    return await toResult(
      await payload.update({
        ...caller,
        ...depth,
        collection: cartsSlug,
        id: cartIdOf(cartId),
        data: { items: [] },
      }),
    )
  }

  /** Deletes every expired cart in this collection and returns how many were deleted. */
  const deleteExpired = async (options: Omit<DeleteExpiredCartsOptions, 'cartsSlug'> = {}) => {
    return await deleteExpiredCarts(payload, { req: accessOptions.req, ...options, cartsSlug })
  }

  const helpers: CartHelpers = {
    addToCart,
    updateCartItem,
    removeFromCart,
    getCart,
    clearCart,
    deleteExpiredCarts: deleteExpired,
  }

  // The Local API only knows the carts slug as a string, so it returns untyped documents.
  // The object above is checked against the helper signatures with that untyped
  // document; which document type the collection really has is the caller's word.
  return helpers as unknown as CartHelpers<TCart>
}
