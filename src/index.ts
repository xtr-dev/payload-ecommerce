import type { CollectionConfig, Config, Payload } from 'payload'

import { warnIfNoTransactions } from '@xtr-dev/payload-tx'

import type { IsAdmin } from './lib/access.js'
import type { CartCleanupSchedule } from './lib/cartExpiry.js'
import type { RoundMoney } from './lib/money.js'
import type { EcommerceCustomConfig, EcommerceSlugs } from './lib/slugs.js'

import { createCarts, createCategories, createCoupons, createOrders, createProducts } from './collections/index.js'
import { createEcommerceAccess, defaultIsAdmin } from './lib/access.js'
import { createDeleteExpiredCartsTask, DELETE_EXPIRED_CARTS_TASK_SLUG } from './lib/cartExpiry.js'
import { alignDescriptionTextField } from './lib/descriptionText.js'
import { toIntegerRounding } from './lib/money.js'
import { warnIfMoneyNotInCents } from './lib/moneyUnits.js'
import { assertProductSearchFields, resolveProductSearchFields } from './lib/productSearch.js'
import { resolveMaxQuantityCap } from './lib/quantity.js'
import { DEFAULT_ECOMMERCE_SLUGS, ECOMMERCE_CUSTOM_KEY } from './lib/slugs.js'

/** The name the startup warning about a database without transactions shows for this plugin. */
const PLUGIN_PACKAGE_NAME = '@xtr-dev/payload-ecommerce'

/**
 * Throws when a collection the plugin claims documents in has drafts (`versions.drafts`).
 *
 * The checkout claim on a cart and the release of a cancelled order's stock and coupon
 * use are each one conditional statement sent straight to the document's row
 * (`claimUpdate` of `@xtr-dev/payload-tx`). With drafts, Payload reads a document at the
 * start of every update from its latest version, which that statement does not change,
 * and writes the old value back. `claimUpdate` therefore refuses such a collection with
 * an error, on every call. Without this check a shop would start normally and then fail
 * every checkout or every cancellation, so the configuration is refused at startup with
 * the collection, the reason and the fix in one message.
 *
 * Versions without drafts are accepted: Payload then reads the collection's own row.
 * `versions` is taken as written in a collection config and as Payload sanitized it:
 * `true` or an object without `drafts` means versions only.
 */
const assertNoDrafts = (slug: string, versions: unknown, consequence: string): void => {
  const hasDrafts =
    typeof versions === 'object' && versions !== null && Boolean((versions as { drafts?: unknown }).drafts)
  if (!hasDrafts) {
    return
  }

  throw new Error(
    `${PLUGIN_PACKAGE_NAME}: collection "${slug}" has drafts enabled (versions.drafts), which is not supported. ` +
      `${consequence} by one statement written straight to the database, and with drafts Payload reads and updates ` +
      'a document through its latest version, so the next save would undo that statement. ' +
      `Remove \`versions.drafts\` from "${slug}" (the function passed as the plugin's \`collections\` option, ` +
      'or the plugin that adds it). Versions without drafts are supported.',
  )
}

/** What the plugin claims on a cart, for the message of `assertNoDrafts`. */
const CART_CLAIM = 'createOrderFromCart claims a cart for one checkout'
/** What the plugin claims on an order, for the message of `assertNoDrafts`. */
const ORDER_CLAIM = 'A cancelled or refunded order gives its stock and coupon use back exactly once'

/**
 * Receives one of the plugin's collections, with its default access rules, and returns the
 * collection to use: add fields or hooks, replace `access`, or return another `slug` to
 * rename it. It is called twice while the config is built (once to learn the slug, once
 * with the relationships of the other collections pointing at their final slugs), so it
 * must not have side effects.
 */
export type CollectionExtender = (baseCollection: CollectionConfig) => CollectionConfig

export { getEcommerce, useEcommerce } from './lib/getEcommerce.js'
export type { EcommerceHelperOptions, EcommerceHelpers } from './lib/getEcommerce.js'
export { createEcommerceAccess, defaultIsAdmin } from './lib/access.js'
export type { EcommerceAccess, IsAdmin } from './lib/access.js'
export { ECOMMERCE_CUSTOM_KEY, getEcommerceSlugs } from './lib/slugs.js'
export type { EcommerceSlugs } from './lib/slugs.js'
export { toDocumentId } from './lib/ids.js'
export { calculateLineTotal, getRoundMoney, roundToTwoDecimals } from './lib/money.js'
export { DEFAULT_MAX_QUANTITY_CAP, isValidQuantity, QUANTITY_DECIMALS } from './lib/quantity.js'
export type { RoundMoney } from './lib/money.js'
export { convertMoneyToCents } from './lib/moneyUnits.js'
export { backfillOrderLedger } from './lib/orderLedger.js'
export type { BackfillOrderLedgerOptions, BackfillOrderLedgerResult } from './lib/orderLedger.js'
export type { ConvertMoneyToCentsOptions, ConvertMoneyToCentsResult } from './lib/moneyUnits.js'
export type { OrderAddress } from './lib/orders.js'
export type {
  AcceptedCouponPreview,
  AcceptedCouponResult,
  ApplyCouponResult,
  CouponHelpers,
  CouponPreview,
  CouponRefusalReason,
  CouponType,
  RefusedCouponPreview,
  RefusedCouponResult,
  ValidateCouponParams,
} from './lib/coupons.js'
export type { CustomerSafeOptions, FullDocumentOptions } from './lib/resultOptions.js'
export type {
  CartLineAvailability,
  CartView,
  CartViewLine,
  CartViewProduct,
  CartViewVariant,
  DocumentIdOf,
} from './lib/cartView.js'
export { getOrderRejection, OrderRejectedError } from './lib/orderRejection.js'
export type {
  AmountOrderRejection,
  CartOrderRejection,
  CouponOrderRejection,
  LineOrderRejection,
  OrderRejection,
  StockOrderRejection,
} from './lib/orderRejection.js'
export type { EcommerceDocument, EcommerceDocumentTypes, UntypedDocument } from './lib/documents.js'
export type {
  AddToCartParams,
  CartHelpers,
  CartOwner,
  CartViewLineIdentity,
  RemoveFromCartParams,
  StoredCartLine,
  UpdateCartItemParams,
} from './lib/cart.js'
export type {
  CreateOrderFromCartParams,
  GetOrderByTokenParams,
  OrderHelpers,
  UpdateOrderStatusParams,
} from './lib/orders.js'
export type { OrderLineImage, OrderLineProduct, OrderResult } from './lib/orderResult.js'
export { matchesOrderAccessToken } from './lib/orderAccessToken.js'
export type { CheckLineOptions, GetProductsParams, InventoryOptions, ProductHelpers, ProductStatusOptions } from './lib/products.js'
export { isSameCartLine } from './lib/cart.js'
export { getRelationshipId, isSameDocument } from './lib/relationships.js'
export type { DocumentId } from './lib/relationships.js'
export { CHECKOUT_CLAIM_MINUTES } from './lib/cartCheckout.js'
export {
  CART_LIFETIME_DAYS,
  DELETE_EXPIRED_CARTS_TASK_SLUG,
  deleteExpiredCarts,
  isCartExpired,
} from './lib/cartExpiry.js'
export type { CartCleanupSchedule, DeleteExpiredCartsOptions } from './lib/cartExpiry.js'
export { backfillProductDescriptionText, PRODUCT_DESCRIPTION_TEXT_FIELD } from './lib/descriptionText.js'
export type { BackfillProductDescriptionTextOptions } from './lib/descriptionText.js'
export { resolveUnitPrice } from './lib/pricing.js'
export type { PricedProduct } from './lib/pricing.js'
export { slugify } from './lib/slug.js'
export { calculateOrderTotal } from './lib/totals.js'
export type { OrderTotalParts } from './lib/totals.js'

export type PayloadEcommerceConfig = {
  collections?: {
    products?: string | CollectionExtender
    orders?: string | CollectionExtender
    categories?: string | CollectionExtender
    carts?: string | CollectionExtender
    coupons?: string | CollectionExtender
  }

  /**
   * Registers the `ecommerce-delete-expired-carts` jobs task, which deletes every cart
   * past its `expiresAt`. Off by default, so a host without a jobs runner is unaffected.
   *
   * - `true`: the task is registered but not scheduled. Queue it from your own schedule
   *   with `payload.jobs.queue({ task: 'ecommerce-delete-expired-carts', input: {} })`.
   * - `{ schedule: [{ cron: '0 3 * * *', queue: 'nightly' }] }`: Payload queues it at
   *   those times. This needs a Payload version that supports `schedule` on tasks
   *   (verified with 3.94) and a jobs runner that handles schedules and processes that queue.
   *
   * Or call the exported `deleteExpiredCarts(payload)` directly instead of using a task.
   */
  cartCleanupTask?: { schedule?: CartCleanupSchedule[] } | boolean

  /**
   * Slug of the auth collection whose users are the shop's customers. Default: `'users'`.
   * The `user` field of orders and carts relates to this collection, and the default
   * access rules let a signed-in user of it read their own orders and read and update
   * their own carts.
   */
  userCollection?: string

  /**
   * Decides who may manage the shop: write products, categories and coupons and read and
   * change every order and cart through REST, GraphQL and the admin panel. Default: a
   * signed-in user whose `role` is `'admin'` or whose `roles` array contains `'admin'`.
   * When your users collection has neither field nobody is an admin until you pass this
   * option, for example `isAdmin: ({ req }) => req.user?.collection === 'admins'`.
   */
  isAdmin?: IsAdmin

  /**
   * Rounds the amounts the plugin calculates (a cart's subtotal, the line totals and
   * subtotal of an order made from a cart, a coupon's discount, the result of the
   * `calculateTax` hook and an order's total) to whole cents. Default: `Math.round`, so
   * 10% of 1995 is 200. Pass another function for another rounding mode, such as
   * rounding half to even. It must return an integer: money is stored in integer cents,
   * and the plugin throws when it gets a fraction back.
   */
  roundMoney?: RoundMoney

  /**
   * Slug of the upload collection that product `images` relate to. Default: `'media'`.
   * Your config has to provide this collection.
   */
  mediaCollection?: string

  /**
   * Lets cart and order lines have a quantity that is not a whole number, for a shop
   * that sells by weight or length (0.25 kg, 1.5 m). Default: `false`, where every
   * quantity has to be a whole number of at least 1 and anything else is refused with
   * `{ type: 'line', reason: 'invalid_quantity' }`.
   *
   * With `true`, a quantity is any number above 0 with at most six decimals. It applies
   * to the whole shop, not per product. Line totals are `roundMoney(price × quantity)`,
   * and stock numbers are rounded to six decimals when an order changes them, so that
   * 0.3 − 0.1 − 0.1 − 0.1 leaves exactly 0. Only the boolean `true` switches it on.
   */
  allowFractionalQuantities?: boolean

  /**
   * Lets a cart or order line name no variant for a product that has variants. Default:
   * `false`, where such a line is refused with `{ type: 'line', reason:
   * 'variant_required' }` when it is added to a cart, ordered from one, or written to a
   * new order directly.
   *
   * With `true` the line is accepted as the product itself: priced at the product's
   * `price` and drawing from the product's own stock, never from a variant's. It applies
   * to the whole shop, not per product. Only the boolean `true` switches it on. A product
   * without variants is not affected by either value.
   */
  allowLinesWithoutVariant?: boolean

  /**
   * The highest `maxQuantity` a cart result reports. Default: `10`.
   *
   * The cart helpers tell per line how many units the customer can order now
   * (`maxQuantity` on a `CartView` line, its product and its variant), so a storefront
   * can limit its quantity selector and say "Only 3 left". That number is never above
   * this cap: a product with 4,000 in stock, and one whose stock is not tracked, both
   * report the cap, so the customer learns the stock only when it is below it.
   *
   * It limits what is reported, not what can be ordered: a line for more units than the
   * cap is accepted like before, as long as there is stock for it.
   *
   * - A number: a whole number of at least 1, or with `allowFractionalQuantities` a number
   *   above 0 with at most six decimals. Anything else, `0` and `Infinity` included, throws
   *   when the config is built.
   * - `false`: cart results have no `maxQuantity` at all.
   */
  maxQuantityCap?: false | number

  /**
   * Extra fields of the products collection that `getProducts({ search })` looks in, next
   * to the title, the SKU and the description. Default: none.
   *
   * For text fields you added to products through `collections.products`, for example a
   * `summary` that your product cards print: `productSearchFields: ['summary']`.
   *
   * - Each name has to be a top-level `text` or `textarea` field that holds one value. A
   *   field in a group, an array or a named tab, a `hasMany` field, a virtual field and
   *   every other field type are refused. For a rich text field, keep its text in a text
   *   field and name that one, as the plugin does for `description` in `descriptionText`.
   * - A value that is not a list of such names throws when the config is built. A name
   *   the products collection has no field for, or a field of another type, throws when
   *   Payload starts, before your own `onInit` runs.
   * - A search tells a visitor whether a product's field contains a text, so name only
   *   fields whose content every visitor may read.
   */
  productSearchFields?: string[]

  hooks?: {
    /**
     * Called with the data of a new order after the coupon and tax were applied and before
     * the total is computed. Returns the data to save.
     */
    beforeCreateOrder?: (order: any) => Promise<any>
    /**
     * Called with a new order after its stock was taken and its coupon counted. When it
     * throws, the order is not created and both are put back.
     */
    afterCreateOrder?: (order: any) => Promise<void>
    /**
     * Returns the tax amount of an order. Called for every new order, and for an update
     * that changes an item, amount or address. When it throws or returns something that is
     * not a finite number, the create or update fails and nothing is saved.
     */
    calculateTax?: (orderData: {
      items: Array<{
        product: any
        variant?: string
        quantity: number
        price: number
        total: number
      }>
      subtotal: number
      discount: number
      shipping: number
      shippingAddress?: any
      billingAddress?: any
    }) => Promise<number> | number
  }

  /**
   * Turns the plugin's behaviour off while keeping its collections, so the database schema
   * and existing documents stay as they are. The collections keep their fields and access
   * rules, but lose the plugin's collection hooks (slugs, cart subtotal and expiry, order
   * totals, tax, coupons and stock), and the cart cleanup task is not registered.
   */
  disabled?: boolean
}

type CollectionOption = CollectionExtender | string | undefined

const applyCollectionOption = (base: CollectionConfig, option: CollectionOption): CollectionConfig => {
  if (typeof option === 'function') {
    return option(base)
  }

  return typeof option === 'string' ? { ...base, slug: option } : base
}

export const payloadEcommerce =
  (pluginOptions: PayloadEcommerceConfig = {}) =>
  (config: Config): Config => {
    const {
      collections: collectionOptions = {},
      disabled = false,
      isAdmin = defaultIsAdmin,
      mediaCollection = DEFAULT_ECOMMERCE_SLUGS.media,
      roundMoney: roundMoneyOption = Math.round,
      userCollection = DEFAULT_ECOMMERCE_SLUGS.users,
    } = pluginOptions

    const allowFractionalQuantities = pluginOptions.allowFractionalQuantities === true
    const allowLinesWithoutVariant = pluginOptions.allowLinesWithoutVariant === true
    // Checked before anything is built, so a wrong value stops the config with a message
    // that names the option. Read also when the plugin is disabled: the cart helpers work
    // in that state too.
    const maxQuantityCap = resolveMaxQuantityCap(pluginOptions.maxQuantityCap, allowFractionalQuantities)
    // Read also when the plugin is disabled: `getProducts` works in that state too.
    const productSearchFields = resolveProductSearchFields(pluginOptions.productSearchFields)

    const access = createEcommerceAccess(isAdmin, userCollection)

    /**
     * Builds the five collections whose relationships point at the given slugs. The base
     * collections get the default access rules before a CollectionExtender sees them, so
     * a host can replace or widen any rule from its extender. When the plugin is
     * disabled the plugin's own collection hooks are left out; hooks an extender adds stay.
     */
    const buildCollections = (slugs: EcommerceSlugs): Record<keyof typeof collectionOptions, CollectionConfig> => {
      const base = {
        carts: {
          ...createCarts(slugs, access.cartOwnerField, { allowFractionalQuantities }),
          access: access.carts,
        },
        categories: { ...createCategories(slugs), access: access.categories },
        coupons: { ...createCoupons(slugs), access: access.coupons },
        orders: {
          ...createOrders({ allowFractionalQuantities, hooks: pluginOptions.hooks }, slugs),
          access: access.orders,
        },
        products: { ...createProducts(slugs), access: access.products },
      }

      const build = (key: keyof typeof base): CollectionConfig => {
        const { hooks, ...withoutHooks } = base[key]
        return applyCollectionOption(disabled ? withoutHooks : { ...withoutHooks, hooks }, collectionOptions[key])
      }

      return {
        carts: build('carts'),
        categories: build('categories'),
        coupons: build('coupons'),
        orders: build('orders'),
        products: alignDescriptionTextField(build('products')),
      }
    }

    // A CollectionExtender may rename its collection, and the other collections relate to
    // it by slug. So the collections are built once to learn every final slug, and then
    // again with those slugs in their relationships and hooks.
    const hostSlugs = { media: mediaCollection, users: userCollection }
    const firstPass = buildCollections({ ...DEFAULT_ECOMMERCE_SLUGS, ...hostSlugs })
    const slugs: EcommerceSlugs = {
      ...hostSlugs,
      carts: firstPass.carts.slug,
      categories: firstPass.categories.slug,
      coupons: firstPass.coupons.slug,
      orders: firstPass.orders.slug,
      products: firstPass.products.slug,
    }
    const collections = buildCollections(slugs)

    // Checked here for what this plugin's own options turn on, and again in onInit for
    // what a plugin listed later adds. `createOrderFromCart` claims the cart also when
    // the plugin is disabled; orders are only claimed by the hooks a disabled plugin lacks.
    assertNoDrafts(slugs.carts, collections.carts.versions, CART_CLAIM)
    if (!disabled) {
      assertNoDrafts(slugs.orders, collections.orders.versions, ORDER_CLAIM)
    }

    config.collections = [
      ...(config.collections ?? []),
      collections.products,
      collections.categories,
      collections.orders,
      collections.carts,
      collections.coupons,
    ]

    // The server helpers (`getEcommerce`, `deleteExpiredCarts`) read the slugs from here,
    // and hooks and helpers the money rounding and the quantity options. Recorded also
    // when the plugin is disabled, because the collections still exist. `custom` is never sent to the browser, so it
    // can hold a function.
    const customConfig: EcommerceCustomConfig = {
      allowFractionalQuantities,
      allowLinesWithoutVariant,
      isAdmin,
      maxQuantityCap,
      productSearchFields,
      roundMoney: toIntegerRounding(roundMoneyOption),
      slugs,
    }
    config.custom = { ...config.custom, [ECOMMERCE_CUSTOM_KEY]: customConfig }

    /**
     * The same check as at config time, on the collections as Payload runs them: a plugin
     * listed after this one, or the host's own code, can still have turned drafts on.
     * It runs before the host's onInit, so nothing is seeded or served by a shop that
     * cannot check out. An instance that has no such collection is left alone.
     */
    const assertNoDraftsAtStartup = (payload: Payload): void => {
      assertNoDrafts(slugs.carts, payload.collections?.[slugs.carts]?.config?.versions, CART_CLAIM)
      if (!disabled) {
        assertNoDrafts(slugs.orders, payload.collections?.[slugs.orders]?.config?.versions, ORDER_CLAIM)
      }
    }

    /**
     * Checks the `productSearchFields` option against the products collection as Payload
     * runs it, which includes the fields of plugins listed after this one. It runs before
     * the host's onInit, like the drafts check, so a misspelt field name stops the start
     * instead of failing the first search of a visitor. An instance that has no products
     * collection is left alone.
     */
    const assertSearchFieldsAtStartup = (payload: Payload): void => {
      const fields = payload.collections?.[slugs.products]?.config?.fields
      if (fields) {
        assertProductSearchFields(slugs.products, fields, productSearchFields)
      }
    }

    if (disabled) {
      const hostOnInit = config.onInit
      config.onInit = async (payload) => {
        assertNoDraftsAtStartup(payload)
        assertSearchFieldsAtStartup(payload)
        await hostOnInit?.(payload)
      }

      return config
    }

    // An order takes stock, counts a coupon use and stores the order: several writes that
    // only a database transaction makes all-or-nothing. Payload's adapters run without one
    // silently (SQLite by default, MongoDB that is not a replica set), so the host is told
    // once at startup. The host's own onInit runs first, as it would without the plugin.
    const hostOnInit = config.onInit
    config.onInit = async (payload) => {
      assertNoDraftsAtStartup(payload)
      assertSearchFieldsAtStartup(payload)
      await hostOnInit?.(payload)
      await warnIfMoneyNotInCents(payload)
      try {
        await warnIfNoTransactions(payload, { plugin: PLUGIN_PACKAGE_NAME })
      } catch (error) {
        // The check opens a transaction and can fail with the database. A warning that
        // could not be worked out must not keep Payload from starting.
        payload.logger.debug(
          `[payload-ecommerce] Could not check whether the database has transactions: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    if (pluginOptions.cartCleanupTask) {
      const tasks = config.jobs?.tasks ?? []

      if (!tasks.some((task) => task.slug === DELETE_EXPIRED_CARTS_TASK_SLUG)) {
        config.jobs = {
          ...(config.jobs ?? {}),
          tasks: [
            ...tasks,
            createDeleteExpiredCartsTask(
              slugs.carts,
              typeof pluginOptions.cartCleanupTask === 'object' ? pluginOptions.cartCleanupTask.schedule : undefined,
            ),
          ],
        }
      }
    }

    return config
  }
