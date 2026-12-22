import type { CollectionConfig, Field, PayloadRequest } from 'payload'
import type { PayloadEcommerceConfig } from '../index.js'
import { describeStockShortage, findLineProblem, getVariantRule, resolveStockTarget } from '../lib/products.js'
import { hasActiveTransaction } from '@xtr-dev/payload-tx'
import { adjustCouponUsage, adjustStock, claimOrderRelease } from '../lib/atomic.js'
import { evaluateCoupon, RELEASED_ORDER_STATUSES } from '../lib/coupons.js'
import type { DocumentId } from '../lib/relationships.js'
import type { EcommerceSlugs } from '../lib/slugs.js'
import type { StockOrderRejection } from '../lib/orderRejection.js'
import { getRelationshipId } from '../lib/relationships.js'
import { calculateOrderTotal } from '../lib/totals.js'
import { getRoundMoney } from '../lib/money.js'
import { generateOrderAccessToken, ORDER_ACCESS_TOKEN_FIELD } from '../lib/orderAccessToken.js'
import { OrderRejectedError } from '../lib/orderRejection.js'
import { generateOrderNumber, isOrderNumberTaken, ORDER_NUMBER_ATTEMPTS } from '../lib/orderNumber.js'
import { dropForeignRowIds } from '../lib/rowIds.js'
import { isSameCartLine } from '../lib/cart.js'
import { findQuantityProblem, getAllowFractionalQuantities, roundQuantity } from '../lib/quantity.js'
import { quantityField } from './quantityField.js'
import { validateMoney } from './moneyField.js'
import { dropLedgerFromApiWrites, setOrderLedger } from '../lib/orderLedger.js'

/**
 * Order fields that are passed to the `calculateTax` hook. A change to any of them can
 * change the tax amount.
 */
const TAX_INPUT_FIELDS = [
  'items',
  'subtotal',
  'discount',
  'shipping',
  'shippingAddress',
  'billingAddress',
]

/**
 * Compares two field values (numbers, strings, address groups, item arrays) by content.
 * `null` and `undefined` count as the same "no value", because a field the caller left out
 * arrives as `undefined` while the database returns it as `null`.
 */
const isDeepEqual = (a: unknown, b: unknown): boolean => {
  if (a === b || (a == null && b == null)) {
    return true
  }

  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return false
  }

  if (Array.isArray(a) !== Array.isArray(b)) {
    return false
  }

  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    if (!isDeepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) {
      return false
    }
  }

  return true
}

/** Order fields whose change requires `total` to be computed again. */
const TOTAL_INPUT_FIELDS = ['subtotal', 'discount', 'tax', 'shipping', 'total']

/**
 * The fields of an order address. `required` is what the shipping address needs to be
 * deliverable: a name, a street, a city and a country. `state` and `postalCode` are never
 * required, because many countries have no states or provinces in their addresses and
 * some have no postal codes.
 *
 * The billing address uses the same fields with nothing required: an order may have no
 * separate billing address at all, and a group with a required field cannot be left empty.
 */
const addressFields = (required: boolean): Field[] => [
  { name: 'firstName', type: 'text', required },
  { name: 'lastName', type: 'text', required },
  { name: 'address1', type: 'text', required },
  { name: 'address2', type: 'text' },
  { name: 'city', type: 'text', required },
  { name: 'state', type: 'text' },
  { name: 'postalCode', type: 'text' },
  { name: 'country', type: 'text', required },
  { name: 'phone', type: 'text' },
]

interface OrderLine {
  product?: unknown
  quantity?: number
  variant?: null | string
}

/**
 * Loads each distinct product of the given order lines once, without populating its
 * relationships. A product that no longer exists is left out of the result.
 */
const loadLineProducts = async (
  req: PayloadRequest,
  productsSlug: string,
  lines: OrderLine[],
): Promise<Map<string, any>> => {
  const products = new Map<string, any>()

  for (const line of lines) {
    const productId = getRelationshipId(line.product)
    if (productId === undefined || products.has(String(productId))) {
      continue
    }

    const product = await req.payload.findByID({
      id: productId,
      collection: productsSlug,
      depth: 0,
      disableErrors: true,
      overrideAccess: true,
      req,
    })
    if (product) {
      products.set(String(productId), product)
    }
  }

  return products
}

interface StockDemand {
  product: any
  productId: DocumentId
  /** Variant name as written on the order line, used in messages. */
  lineVariant?: null | string
  /** Variant whose own stock is used; undefined when the product's quantity is used. */
  variant?: string
  quantity: number
  available: number
}

/**
 * Adds up the order lines per stock number they draw from (a product's quantity, or one
 * variant's inventory), so that two lines for the same product are checked and taken
 * together. Lines that draw from no stock number are left out: the product does not track
 * its quantity and the line's variant, if any, has no stock number of its own.
 */
const collectStockDemand = (lines: OrderLine[], products: Map<string, any>): StockDemand[] => {
  const demand = new Map<string, StockDemand>()

  for (const line of lines) {
    const productId = getRelationshipId(line.product)
    const product = productId === undefined ? undefined : products.get(String(productId))
    if (productId === undefined || !product) {
      continue
    }

    const target = resolveStockTarget(product, line.variant)
    if (!target.tracked) {
      continue
    }

    const key = JSON.stringify([String(productId), target.variant ?? null])
    const existing = demand.get(key)
    if (existing) {
      // Rounded so that lines of 0.1 and 0.2 units ask for 0.3, not 0.30000000000000004,
      // which would be refused when exactly 0.3 is left.
      existing.quantity = roundQuantity(existing.quantity + (line.quantity || 0))
    } else {
      demand.set(key, {
        available: target.available,
        lineVariant: line.variant,
        product,
        productId,
        quantity: line.quantity || 0,
        variant: target.variant,
      })
    }
  }

  return [...demand.values()]
}

/**
 * The machine-readable form of a stock shortage. `available` is left out when the number
 * that was read may be out of date, which is the case after losing a race against
 * another order.
 */
const stockRejection = (entry: StockDemand, available?: number): StockOrderRejection => ({
  type: 'stock',
  reason: 'out_of_stock',
  product: entry.productId,
  ...(entry.variant === undefined ? {} : { variant: entry.variant }),
  requested: entry.quantity,
  ...(available === undefined ? {} : { available }),
})

/**
 * Builds the error that fails an order create or update because its tax could not be
 * calculated. It is a plain Error, not a ValidationError: the cause is the host's
 * `calculateTax` hook (for example an unreachable tax service), not something the caller
 * of the API sent, so the REST API answers 500 and does not show the hook's message to
 * the customer. The hook's own error is kept as `cause`.
 */
const taxError = (operation: 'create' | 'update', reason: string, cause?: unknown): Error =>
  new Error(
    `Order was not ${operation === 'create' ? 'created' : 'updated'}: tax could not be calculated (${reason})`,
    { cause },
  )

export const createOrders = (
  config: Pick<PayloadEcommerceConfig, 'allowFractionalQuantities' | 'hooks'>,
  slugs: EcommerceSlugs,
): CollectionConfig => {
  const productsSlug = slugs.products
  const couponsSlug = slugs.coupons

  return {
    slug: slugs.orders,
  admin: {
    useAsTitle: 'orderNumber',
    defaultColumns: ['orderNumber', 'user', 'total', 'status', 'createdAt'],
  },
  fields: [
    {
      name: 'orderNumber',
      type: 'text',
      unique: true,
      index: true,
      admin: {
        position: 'sidebar',
        readOnly: true,
      },
    },
    {
      // The secret a guest reaches their order with (see getOrderByToken). Nobody reads or
      // writes it through REST, GraphQL or the admin panel, admins included: whoever can
      // read it can open the order without signing in, and it cannot be used as a query
      // filter to guess it character by character either. Server code reads it with the
      // Local API, which bypasses field access by default.
      name: ORDER_ACCESS_TOKEN_FIELD,
      type: 'text',
      access: {
        create: () => false,
        read: () => false,
        update: () => false,
      },
      admin: {
        hidden: true,
      },
    },
    {
      name: 'user',
      type: 'relationship',
      relationTo: slugs.users,
      admin: {
        description: 'User who placed the order (optional for guest orders)',
      },
    },
    {
      name: 'customerEmail',
      type: 'email',
      admin: {
        description:
          'Where to reach the customer about this order. Needed for a guest order, which has no user.',
      },
    },
    {
      name: 'items',
      type: 'array',
      required: true,
      minRows: 1,
      fields: [
        {
          name: 'product',
          type: 'relationship',
          relationTo: slugs.products,
          required: true,
        },
        {
          name: 'variant',
          type: 'text',
        },
        quantityField(config.allowFractionalQuantities === true),
        {
          name: 'price',
          type: 'number',
          required: true,
          min: 0,
          validate: validateMoney('Price'),
          admin: {
            description: 'Price at time of purchase',
          },
        },
        {
          name: 'total',
          type: 'number',
          required: true,
          min: 0,
          validate: validateMoney('Total'),
        },
      ],
    },
    {
      name: 'subtotal',
      type: 'number',
      required: true,
      min: 0,
      validate: validateMoney('Subtotal'),
    },
    {
      name: 'tax',
      type: 'number',
      defaultValue: 0,
      min: 0,
      validate: validateMoney('Tax'),
    },
    {
      name: 'shipping',
      type: 'number',
      defaultValue: 0,
      min: 0,
      validate: validateMoney('Shipping'),
    },
    {
      name: 'discount',
      type: 'number',
      defaultValue: 0,
      min: 0,
      validate: validateMoney('Discount'),
    },
    {
      name: 'total',
      type: 'number',
      required: true,
      min: 0,
      validate: validateMoney('Total'),
      admin: {
        description: 'Calculated on save: subtotal − discount + tax + shipping',
        readOnly: true,
      },
    },
    {
      name: 'status',
      type: 'select',
      options: [
        {
          label: 'Pending',
          value: 'pending',
        },
        {
          label: 'Processing',
          value: 'processing',
        },
        {
          label: 'Shipped',
          value: 'shipped',
        },
        {
          label: 'Delivered',
          value: 'delivered',
        },
        {
          label: 'Cancelled',
          value: 'cancelled',
        },
        {
          label: 'Refunded',
          value: 'refunded',
        },
      ],
      defaultValue: 'pending',
      required: true,
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'paymentStatus',
      type: 'select',
      options: [
        {
          label: 'Pending',
          value: 'pending',
        },
        {
          label: 'Paid',
          value: 'paid',
        },
        {
          label: 'Partially paid',
          value: 'partially_paid',
        },
        {
          label: 'Failed',
          value: 'failed',
        },
        {
          label: 'Refunded',
          value: 'refunded',
        },
      ],
      defaultValue: 'pending',
      required: true,
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'amountPaid',
      type: 'number',
      defaultValue: 0,
      admin: {
        description: 'Cents paid for this order, refunds not subtracted. Set by the plugin.',
        position: 'sidebar',
        readOnly: true,
      },
    },
    {
      name: 'amountRefunded',
      type: 'number',
      defaultValue: 0,
      admin: {
        description: 'Cents refunded of what was paid. Set by the plugin.',
        position: 'sidebar',
        readOnly: true,
      },
    },
    {
      // Stored rather than computed on read, so that it can be queried and sorted on
      // (`amountDue: { greater_than: 0 }`) on every database. `setOrderLedger` writes it on
      // every save and the `./billing` entry together with the two amounts.
      name: 'amountDue',
      type: 'number',
      defaultValue: 0,
      index: true,
      admin: {
        description: 'Cents still to pay: total − paid + refunded. Negative when more was paid than the total. Set by the plugin.',
        position: 'sidebar',
        readOnly: true,
      },
    },
    {
      name: 'paymentMethod',
      type: 'text',
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'paymentId',
      type: 'text',
      admin: {
        position: 'sidebar',
        description: 'Payment gateway transaction ID',
      },
    },
    {
      name: 'shippingAddress',
      type: 'group',
      fields: addressFields(true),
    },
    {
      name: 'billingAddress',
      type: 'group',
      admin: {
        description: 'Optional. createOrderFromCart copies the shipping address when none is given.',
      },
      fields: addressFields(false),
    },
    {
      name: 'notes',
      type: 'textarea',
    },
    {
      name: 'coupon',
      type: 'relationship',
      relationTo: slugs.coupons,
      admin: {
        description:
          'On a new order the coupon is validated and sets the discount (or zeroes shipping for a free shipping coupon). Changing it later does not recalculate the order.',
      },
    },
    {
      name: 'inventoryReduced',
      type: 'checkbox',
      defaultValue: false,
      admin: {
        position: 'sidebar',
        readOnly: true,
        description:
          'Set by the plugin while this order holds stock. Cleared when the stock is put back on cancellation or refund.',
      },
    },
    {
      name: 'couponUsageCounted',
      type: 'checkbox',
      defaultValue: false,
      admin: {
        position: 'sidebar',
        readOnly: true,
        description:
          'Set by the plugin while this order counts as a use of its coupon. Cleared on cancellation or refund.',
      },
    },
    {
      name: 'trackingNumber',
      type: 'text',
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'trackingUrl',
      type: 'text',
      admin: {
        position: 'sidebar',
      },
    },
  ],
    hooks: {
      beforeOperation: [dropLedgerFromApiWrites],
      beforeChange: [
        async ({ collection, data, operation, originalDoc, req }) => {
          if (operation === 'create' && !data.orderNumber) {
            // A number is only looked for among the stored orders, never reserved, so two
            // servers can still pass this check with the same number at the same moment.
            // The unique index refuses the second of those writes, and createOrderFromCart
            // writes its order again when that happens. A direct create gets the error:
            // this hook is one step of the write and cannot start it again, so the six
            // random digits of a number are what makes that case rare. A number the caller
            // passed is left alone: when it is in use, the index reports that on the field.
            let orderNumber = generateOrderNumber()
            for (let attempt = 1; attempt < ORDER_NUMBER_ATTEMPTS; attempt += 1) {
              if (!(await isOrderNumberTaken(req, collection.slug, orderNumber))) {
                break
              }
              orderNumber = generateOrderNumber()
            }
            data.orderNumber = orderNumber
          }

          // Lines copied from another order arrive with that order's row ids (see
          // dropForeignRowIds). On update the order's own rows keep theirs.
          dropForeignRowIds(data.items, operation === 'update' ? originalDoc?.items : undefined)

          // A quantity has to be one the shop sells in (see isValidQuantity). Every line
          // of a new order is checked. On update only the lines whose quantity is new:
          // Payload passes the stored lines to this hook on every save, and an order
          // stored with 1.5 units before the shop sold whole units only must still be
          // shipped, cancelled or refunded. This runs before field validation, so a
          // quantity that is no number at all is refused here with the line's product.
          const storedQuantityLines: OrderLine[] = operation === 'update' ? originalDoc?.items || [] : []
          const allowFractions = getAllowFractionalQuantities(req.payload)
          for (const line of (Array.isArray(data.items) ? data.items : []) as OrderLine[]) {
            const productId = getRelationshipId(line?.product)
            // A line without a product or a quantity fails the required fields' validation.
            if (productId === undefined || line.quantity === undefined || line.quantity === null) {
              continue
            }
            const keepsStoredQuantity = storedQuantityLines.some(
              (stored) => isSameCartLine(stored, productId, line.variant) && stored.quantity === line.quantity,
            )
            const quantityProblem = keepsStoredQuantity
              ? undefined
              : findQuantityProblem(productId, line.variant, line.quantity, allowFractions)
            if (quantityProblem) {
              throw new OrderRejectedError({
                collection: collection.slug,
                message: quantityProblem.message,
                path: 'items',
                rejection: quantityProblem.rejection,
                req,
              })
            }
          }

          // The access token is always the plugin's own random value: one chosen by the
          // caller of a create could be weak or shared between orders, and one changed by
          // an update would silently break the link the customer already has.
          if (operation === 'create') {
            data[ORDER_ACCESS_TOKEN_FIELD] = generateOrderAccessToken()
          } else {
            delete data[ORDER_ACCESS_TOKEN_FIELD]
          }

          // A coupon on a new order is applied here rather than trusted from the caller: the
          // coupon is checked against this order and decides the discount (and, for a free
          // shipping coupon, the shipping cost). This happens before tax and total are
          // calculated so both see the coupon's effect.
          const couponId = operation === 'create' ? getRelationshipId(data.coupon) : undefined
          if (couponId !== undefined) {
            // disableErrors makes a missing coupon come back as null instead of throwing, so
            // it is reported as a validation error on the coupon field below.
            const coupon = await req.payload.findByID({
              id: couponId,
              collection: couponsSlug,
              depth: 0,
              disableErrors: true,
              overrideAccess: true,
              req,
            })

            const productIds: DocumentId[] = []
            const categoryIds: DocumentId[] = []
            for (const item of data.items || []) {
              const productId = getRelationshipId(item.product)
              if (productId === undefined) {
                continue
              }
              productIds.push(productId)

              // Categories are only needed for category-restricted coupons; they come from
              // the populated product when there is one and are loaded otherwise.
              if (coupon?.appliesToCategories?.length) {
                const product =
                  typeof item.product === 'object' && item.product !== null
                    ? item.product
                    : await req.payload.findByID({
                        id: productId,
                        collection: productsSlug,
                        depth: 0,
                        disableErrors: true,
                        overrideAccess: true,
                        req,
                      })
                for (const category of product?.categories || []) {
                  const categoryId = getRelationshipId(category)
                  if (categoryId !== undefined) {
                    categoryIds.push(categoryId)
                  }
                }
              }
            }

            const result = await evaluateCoupon(req.payload, coupon, {
              cartTotal: data.subtotal || 0,
              categoryIds,
              ordersSlug: collection.slug,
              productIds,
              req,
              userId: getRelationshipId(data.user),
            })

            if (!result.valid) {
              throw new OrderRejectedError({
                collection: collection.slug,
                message: result.error,
                path: 'coupon',
                rejection: {
                  type: 'coupon',
                  reason: result.reason,
                  ...(result.minPurchase === undefined ? {} : { minPurchase: result.minPurchase }),
                },
                req,
              })
            }

            data.discount = result.discount
            if (result.freeShipping) {
              data.shipping = 0
            }
          }

          // A discount takes off at most the subtotal, whoever set it: the total is clamped
          // at 0 anyway, but a larger discount would also cancel the order's tax and
          // shipping, and would be stored and reported as an amount nobody received. A
          // coupon's discount is bounded the same way (see evaluateCoupon). It is lowered
          // rather than refused so that an admin's edit in the panel still saves. Payload
          // fills `data` with the stored amounts on update, so this also bounds a discount
          // against a subtotal that the same update lowers. A negative discount is left
          // for the field's `min: 0` validation to refuse.
          if (
            typeof data.discount === 'number' &&
            typeof data.subtotal === 'number' &&
            data.discount > Math.max(0, data.subtotal)
          ) {
            data.discount = Math.max(0, data.subtotal)
          }

          if (operation === 'create') {
            // An order created directly as cancelled or refunded never holds stock or a
            // coupon use, so there is nothing to check, take or give back later.
            const holds = !RELEASED_ORDER_STATUSES.includes(data.status ?? 'pending')

            const lineProducts = await loadLineProducts(req, productsSlug, data.items || [])

            // A variant name has to be one the product really has, and a product that has
            // variants needs one named (see findLineProblem).
            // This is checked for every new order, also one that holds no stock: the line
            // is stored as written and read by whoever fulfils or refunds the order. The
            // product's status is not checked here, so that an admin or server code can
            // still record an order for a product that is no longer on sale; carts and
            // createOrderFromCart are where customers are kept to active products.
            const variantRule = getVariantRule(req.payload)
            for (const line of (data.items || []) as OrderLine[]) {
              const productId = getRelationshipId(line.product)
              const product = productId === undefined ? undefined : lineProducts.get(String(productId))
              const problem =
                productId === undefined || !product
                  ? undefined
                  : findLineProblem(product, productId, line.variant, { variantRule })
              if (problem) {
                throw new OrderRejectedError({
                  collection: collection.slug,
                  message: problem.message,
                  path: 'items',
                  rejection: problem.rejection,
                  req,
                })
              }
            }

            // Reject the order while nothing has been written yet when it asks for more
            // units than are in stock. This read cannot see concurrent orders; the atomic
            // stock update in afterChange is what settles a race for the last units.
            const demand = holds ? collectStockDemand(data.items || [], lineProducts) : []
            for (const entry of demand) {
              if (entry.available < entry.quantity) {
                throw new OrderRejectedError({
                  collection: collection.slug,
                  message: describeStockShortage(
                    entry.product,
                    entry.lineVariant,
                    entry.quantity,
                    entry.available,
                  ),
                  path: 'items',
                  rejection: stockRejection(entry, entry.available),
                  req,
                })
              }
            }

            // These flags record what afterChange is about to do, so that a later
            // cancellation gives back exactly what this order took. They are always set
            // here; a value passed by the caller is replaced.
            data.inventoryReduced = demand.length > 0
            data.couponUsageCounted = holds && couponId !== undefined
          } else if (operation === 'update') {
            // An update never writes the flags. Payload saves every field that is in
            // `data`, and `data` holds the values read before this hook ran; writing them
            // back could set a flag again that a simultaneous cancellation has just
            // cleared, and the order's stock would then be given back twice. Removing them
            // leaves the stored values alone. The only writer after creation is the atomic
            // claim in afterChange (see claimOrderRelease), which also means a caller
            // cannot change these fields.
            delete data.inventoryReduced
            delete data.couponUsageCounted
          }

          // Payload fills `data` with the stored value of every field the caller left out
          // of an update, so "is this field in data" does not tell whether it is being
          // changed; comparing with the stored order does. `current` still falls back to
          // the stored order for a field that is missing from `data` altogether.
          const stored: Record<string, unknown> = operation === 'update' ? (originalDoc ?? {}) : {}
          const current = (field: string) => (field in data ? data[field] : stored[field])
          const isChanged = (field: string) => !isDeepEqual(current(field), stored[field])

          // Tax depends on the items, amounts and addresses. It is calculated for every new
          // order, and for an update only when one of those inputs changes, so that a status
          // or tracking update does not re-tax an existing order at today's rates.
          const changesTaxInput = operation === 'create' || TAX_INPUT_FIELDS.some(isChanged)

          if (changesTaxInput && config.hooks?.calculateTax) {
            // An order must never be stored with a tax amount that was not actually
            // calculated, so a hook that throws, or returns something that is not an
            // amount, fails the whole create or update. This hook runs before anything is
            // written: no order row, stock or coupon use has changed yet, so there is
            // nothing to undo.
            let tax: unknown
            try {
              tax = await config.hooks.calculateTax({
                items: current('items') || [],
                subtotal: current('subtotal') || 0,
                discount: current('discount') || 0,
                shipping: current('shipping') || 0,
                shippingAddress: current('shippingAddress'),
                billingAddress: current('billingAddress'),
              })
            } catch (error) {
              throw taxError(operation, error instanceof Error ? error.message : String(error), error)
            }

            if (typeof tax !== 'number' || !Number.isFinite(tax)) {
              throw taxError(operation, `the calculateTax hook returned ${String(tax)} instead of a number`)
            }

            // A hook that taxes (subtotal − discount) returns a negative amount when the
            // discount exceeds the subtotal; tax is never negative, so that becomes 0.
            // A rate times an amount rarely is a whole money unit, so it is rounded here.
            data.tax = Math.max(0, getRoundMoney(req.payload)(tax))
          }

          if (operation === 'create' && config.hooks?.beforeCreateOrder) {
            data = await config.hooks.beforeCreateOrder(data)
          }

          // The total always follows from its parts; a `total` passed by the caller is
          // replaced. This runs before field validation, so callers do not have to pass the
          // required `total` at all, and after beforeCreateOrder so amounts changed by that
          // hook count. On update it runs only when an amount (or the total itself) changes.
          if (operation === 'create' || TOTAL_INPUT_FIELDS.some(isChanged)) {
            data.total = calculateOrderTotal(
              {
                subtotal: current('subtotal'),
                discount: current('discount'),
                tax: current('tax'),
                shipping: current('shipping'),
              },
              getRoundMoney(req.payload),
            )
          }

          return data
        },
        setOrderLedger,
      ],
      afterChange: [
        async ({ collection, doc, operation, previousDoc, req }) => {
          if (operation === 'create') {
            // Everything this order took, so it can be given back if a later step fails.
            const takenStock: StockDemand[] = []
            let countedCouponId: DocumentId | undefined

            try {
              if (doc.inventoryReduced) {
                const demand = collectStockDemand(
                  doc.items || [],
                  await loadLineProducts(req, productsSlug, doc.items || []),
                )

                for (const entry of demand) {
                  const taken = await adjustStock(req.payload, {
                    delta: -entry.quantity,
                    productId: entry.productId,
                    productsSlug,
                    req,
                    variant: entry.variant,
                  })

                  if (!taken) {
                    // Another order took the units between the check in beforeChange and
                    // this update. `available` was read before that, so it is not repeated.
                    throw new OrderRejectedError({
                      collection: collection.slug,
                      message: describeStockShortage(entry.product, entry.lineVariant, entry.quantity),
                      path: 'items',
                      rejection: stockRejection(entry),
                      req,
                    })
                  }
                  takenStock.push(entry)
                }
              }

              const couponId = doc.couponUsageCounted ? getRelationshipId(doc.coupon) : undefined
              if (couponId !== undefined) {
                const counted = await adjustCouponUsage(req.payload, {
                  couponId,
                  couponsSlug,
                  delta: 1,
                  req,
                })

                if (!counted) {
                  // Another order took the coupon's last use between the check in
                  // beforeChange and this update.
                  throw new OrderRejectedError({
                    collection: collection.slug,
                    message: 'Coupon usage limit reached',
                    path: 'coupon',
                    rejection: { type: 'coupon', reason: 'usage_limit' },
                    req,
                  })
                }
                countedCouponId = couponId
              }

              if (config.hooks?.afterCreateOrder) {
                await config.hooks.afterCreateOrder(doc)
              }
            } catch (error) {
              // The order must not exist when any of its side effects failed. Inside a
              // transaction, rethrowing makes Payload roll back the order together with
              // the updates above. Without one (the SQLite adapter's default) nothing is
              // rolled back, so the updates are undone and the order row is deleted here.
              if (!(await hasActiveTransaction(req.payload, req))) {
                for (const entry of takenStock) {
                  await adjustStock(req.payload, {
                    delta: entry.quantity,
                    productId: entry.productId,
                    productsSlug,
                    req,
                    variant: entry.variant,
                  })
                }
                if (countedCouponId !== undefined) {
                  await adjustCouponUsage(req.payload, {
                    couponId: countedCouponId,
                    couponsSlug,
                    delta: -1,
                    req,
                  })
                }
                await req.payload.db.deleteOne({
                  collection: collection.slug,
                  req,
                  where: { id: { equals: doc.id } },
                })
              }

              throw error
            }
          }

          if (operation === 'update' && RELEASED_ORDER_STATUSES.includes(doc.status)) {
            // The order is cancelled or refunded, so whatever it still holds is given back.
            // Two updates can get here for the same order at the same time (a cancellation
            // and a refund, or a double submit) and both have read the flags as set, so the
            // flags that were read decide nothing. Each flag is claimed with one
            // conditional database statement and only the update that clears it gives
            // back. A later update finds the flags cleared and does nothing. Reopening a
            // cancelled order does not take stock again.
            const release = async (flag: 'couponUsageCounted' | 'inventoryReduced'): Promise<boolean> => {
              // Skips the statement for an order that held nothing when this update began.
              const claimed =
                Boolean(previousDoc?.[flag] || doc[flag]) &&
                (await claimOrderRelease(req.payload, {
                  flag,
                  orderId: doc.id,
                  ordersSlug: collection.slug,
                  req,
                }))
              // Whoever won the claim, the stored flag is cleared now; the returned
              // document was read before the claim and has to say the same.
              doc[flag] = false
              return claimed
            }

            if (await release('inventoryReduced')) {
              // What is given back is what the order held before this save, hence previousDoc.
              // The lines are separate statements. In a transaction a failure on a later
              // line rolls everything back, this update and the claim included. Without
              // one, the earlier lines stay restored and the claim stays cleared, and
              // there is no sound way to finish or undo the rest from here: redoing the
              // claim would restore the earlier lines twice on a retry, and taking them
              // back could fail on stock that was sold in the meantime. The README lists
              // this under the limits.
              const lines = previousDoc?.items || doc.items || []
              const demand = collectStockDemand(lines, await loadLineProducts(req, productsSlug, lines))

              for (const entry of demand) {
                await adjustStock(req.payload, {
                  delta: entry.quantity,
                  productId: entry.productId,
                  productsSlug,
                  req,
                  variant: entry.variant,
                })
              }
            }

            if (await release('couponUsageCounted')) {
              const couponId = getRelationshipId(previousDoc?.coupon ?? doc.coupon)
              if (couponId !== undefined) {
                await adjustCouponUsage(req.payload, { couponId, couponsSlug, delta: -1, req })
              }
            }
          }

          return doc
        },
      ],
    },
  }
}
