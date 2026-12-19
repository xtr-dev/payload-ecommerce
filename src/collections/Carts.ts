import type { CollectionConfig } from 'payload'
import { validateMoney } from './moneyField.js'

import type { EcommerceAccess } from '../lib/access.js'
import type { EcommerceSlugs } from '../lib/slugs.js'

import type { DocumentId } from '../lib/relationships.js'

import type { StoredCartLine } from '../lib/cart.js'

import { isSameCartLine } from '../lib/cart.js'
import {
  CHECKOUT_CLAIM_FIELD,
  CHECKOUT_CLAIM_MINUTES,
  checkoutClaimTime,
  getCartCheckoutState,
  hasSameCartLines,
} from '../lib/cartCheckout.js'
import { cartExpiryFrom } from '../lib/cartExpiry.js'
import { CART_LINE_TITLE_FIELD } from '../lib/cartView.js'
import { calculateLineTotal, getRoundMoney } from '../lib/money.js'
import { OrderRejectedError } from '../lib/orderRejection.js'
import { resolveUnitPrice } from '../lib/pricing.js'
import { findLineProblem, getVariantRule } from '../lib/products.js'
import { findQuantityProblem, getAllowFractionalQuantities } from '../lib/quantity.js'
import { getRelationshipId } from '../lib/relationships.js'
import { dropForeignRowIds } from '../lib/rowIds.js'
import { quantityField } from './quantityField.js'

export const createCarts = (
  slugs: EcommerceSlugs,
  ownerFieldAccess: EcommerceAccess['cartOwnerField'],
  { allowFractionalQuantities = false }: { allowFractionalQuantities?: boolean } = {},
): CollectionConfig => ({
  slug: slugs.carts,
  admin: {
    useAsTitle: 'id',
    defaultColumns: ['user', 'sessionId', 'subtotal', 'expiresAt', 'updatedAt'],
  },
  fields: [
    {
      name: 'user',
      type: 'relationship',
      relationTo: slugs.users,
      access: ownerFieldAccess,
      admin: {
        description: 'Logged-in user (optional)',
      },
    },
    {
      name: 'sessionId',
      type: 'text',
      access: ownerFieldAccess,
      index: true,
      admin: {
        description: 'Session ID for guest users',
      },
    },
    {
      name: 'items',
      type: 'array',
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
        quantityField(allowFractionalQuantities),
        {
          // The product's title as it was when this line was last saved while the product
          // was for sale. A cart shows it for a line whose product has been archived or
          // deleted since, so the customer can be told which item to remove: the product
          // itself can no longer be read by them. The hook below is the only writer: it
          // replaces whatever a write of the cart puts here, a customer's and an admin's alike.
          name: CART_LINE_TITLE_FIELD,
          type: 'text',
          admin: {
            description:
              "The product's title when this line was last saved while the product was for sale. Set by the plugin.",
            readOnly: true,
          },
        },
      ],
    },
    {
      name: 'subtotal',
      type: 'number',
      defaultValue: 0,
      min: 0,
      validate: validateMoney('Subtotal'),
      admin: {
        description: 'Auto-calculated',
        readOnly: true,
      },
    },
    {
      name: 'expiresAt',
      type: 'date',
      admin: {
        description:
          'Set to 30 days after the cart was last changed. The cart helpers ignore a cart past this date.',
      },
    },
    {
      // The claim of `createOrderFromCart` on this cart (see lib/cartCheckout.ts). Only the
      // plugin's server code writes it, with access control bypassed: a customer who could
      // clear it over REST could order one cart twice, and one who could set it could
      // block a cart. Reading it is harmless and stays open.
      name: CHECKOUT_CLAIM_FIELD,
      type: 'date',
      access: {
        create: () => false,
        update: () => false,
      },
      admin: {
        description: `Set while an order is being made from this cart, and for ${CHECKOUT_CLAIM_MINUTES} minutes after one was made. Managed by createOrderFromCart.`,
        hidden: true,
        readOnly: true,
      },
    },
  ],
  hooks: {
    beforeChange: [
      async ({ data, operation, originalDoc, req }) => {
        // What a save does to the checkout claim. Payload fills `data` with the stored
        // claim when the writer did not pass one, so "same moment as the stored value"
        // means the writer is not managing the claim. `createOrderFromCart` is the writer
        // that does: it passes a new moment and is left alone here.
        if (
          operation === 'update' &&
          checkoutClaimTime(data[CHECKOUT_CLAIM_FIELD]) === checkoutClaimTime(originalDoc?.[CHECKOUT_CLAIM_FIELD])
        ) {
          const changesLines = Array.isArray(data.items) && !hasSameCartLines(data.items, originalDoc?.items)
          const inCheckout = getCartCheckoutState(originalDoc) === 'checkout_in_progress'
          // Emptying is the one change a cart in checkout takes. It is what the checkout
          // does to the cart itself when the order is made, so it cannot leave a line
          // behind that the order lacks, and it is how a host clears a cart whose
          // checkout made the order and then failed to empty it.
          const empties = changesLines && data.items.length === 0

          // The order of a checkout in progress is made from the lines as they were read
          // after the claim. A line added or changed now would be missing from that order
          // and then be emptied out of the cart with the others, so the change is refused.
          if (changesLines && inCheckout && !empties) {
            throw new OrderRejectedError({
              collection: slugs.carts,
              message: 'This cart is being checked out and cannot be changed right now',
              path: 'items',
              rejection: { type: 'cart', reason: 'checkout_in_progress' },
              req,
            })
          }

          if (changesLines && !inCheckout && originalDoc?.[CHECKOUT_CLAIM_FIELD]) {
            // New lines after an order, or after a claim that lapsed: this is a cart
            // that has not been ordered, so it must be free to check out.
            data[CHECKOUT_CLAIM_FIELD] = null
          } else {
            // The field is left out of the write. Payload read the stored cart before
            // this hook ran and writes the whole document back afterwards; a checkout
            // that claims the cart in between would have its claim overwritten with the
            // older value, and a second checkout could then start.
            delete data[CHECKOUT_CLAIM_FIELD]
          }
        }

        // A cart expires CART_LIFETIME_DAYS after it was last changed. On update Payload
        // fills `data.expiresAt` with the stored value when the caller did not pass one,
        // so "same instant as the stored value" means the caller is not setting the expiry
        // and the cart gets a fresh one. An expiry that the caller does change is kept.
        if (operation === 'create') {
          if (!data.expiresAt) {
            data.expiresAt = cartExpiryFrom()
          }
        } else if (operation === 'update') {
          const stored = originalDoc?.expiresAt ? new Date(originalDoc.expiresAt).getTime() : undefined
          const incoming = data.expiresAt ? new Date(data.expiresAt).getTime() : undefined
          if (incoming === stored) {
            data.expiresAt = cartExpiryFrom()
          }
        }

        // Lines copied from another cart arrive with that cart's row ids (see
        // dropForeignRowIds). On update the cart's own rows keep theirs.
        dropForeignRowIds(data.items, operation === 'update' ? originalDoc?.items : undefined)

        if (data.items && Array.isArray(data.items)) {
          // Each line is rounded and then the sum, the same way createOrderFromCart
          // computes an order's line totals and subtotal, so the cart a customer saw and
          // the order made from it agree to the last cent. A fractional quantity gives a
          // line total with a fraction of a cent, which the rounding removes.
          const roundMoney = getRoundMoney(req.payload)

          // Every product is read from the database, once per save, also when the caller
          // sent the line with a whole product document in place of its id: the status,
          // variants and prices that decide below must be the stored ones, not the caller's.
          const products = new Map<string, any>()
          const loadProduct = async (productId: DocumentId) => {
            const key = String(productId)
            if (!products.has(key)) {
              try {
                products.set(
                  key,
                  await req.payload.findByID({
                    collection: slugs.products,
                    id: productId,
                    depth: 0,
                    // A missing product is an answer (null), not an error to log.
                    disableErrors: true,
                    // The product is needed whoever saves the cart, also when it is one
                    // the user cannot read.
                    overrideAccess: true,
                    req,
                  }),
                )
              } catch (error) {
                req.payload.logger.error(`Error fetching product: ${error}`)
                products.set(key, undefined)
              }
            }
            return products.get(key)
          }

          // Lines the stored cart already holds are not checked again. Payload passes the
          // stored items to this hook on every update, also one that only moves the
          // expiry, so checking them would lock a customer out of their whole cart as
          // soon as one product in it is archived or has a variant renamed.
          // createOrderFromCart checks every line when the cart is ordered.
          const storedLines: unknown[] = operation === 'update' ? originalDoc?.items || [] : []
          const allowFractions = getAllowFractionalQuantities(req.payload)
          const variantRule = getVariantRule(req.payload)

          let subtotal = 0
          for (const item of data.items) {
            const productId = getRelationshipId(item.product)
            const product = productId === undefined ? undefined : await loadProduct(productId)

            // A line without a product fails the field's own validation after this hook.
            if (productId === undefined) {
              continue
            }

            const isStoredLine = storedLines.some((line) =>
              isSameCartLine(line as StoredCartLine, productId, item.variant),
            )
            const keepsStoredQuantity = storedLines.some(
              (line) =>
                isSameCartLine(line as StoredCartLine, productId, item.variant) &&
                (line as { quantity?: unknown }).quantity === item.quantity,
            )
            // A product that could not be loaded (no product has this id, or the id is
            // not valid for the database) is refused here like one that is not for sale.
            // Left to the database, the save would fail on Postgres and SQLite with the
            // error of a broken reference, after the cart's stored lines were already
            // replaced, and MongoDB would store a line that no order can be made from.
            //
            // A stored line is only checked when this save changes its quantity, and then
            // only for a missing variant: a line without one, stored before a product
            // that has variants needed one named, stays in the cart until the customer
            // removes it, but cannot be given another quantity. It is skipped once the
            // product is not for sale, which is the checkout's refusal to give.
            const problem = !isStoredLine
              ? findLineProblem(product, productId, item.variant, { requireActive: true, variantRule })
              : !keepsStoredQuantity && !item.variant && product?.status === 'active'
                ? findLineProblem(product, productId, item.variant, { variantRule })
                : undefined
            if (problem) {
              // Thrown before the subtotal is set, so the answer to a refused line never
              // contains the price of a product the customer is not allowed to see.
              throw new OrderRejectedError({
                collection: slugs.carts,
                message: problem.message,
                path: 'items',
                rejection: problem.rejection,
                req,
              })
            }

            // The quantity is checked for a line that is new or whose quantity this save
            // changes. A stored line that is saved back as it was is left alone for the
            // reason given above: a cart that holds 1.5 units from before the shop sold
            // whole units only must still take other changes, among them the one that
            // corrects that line.
            // A missing quantity is left to the field, which is required.
            const quantityProblem =
              keepsStoredQuantity || item.quantity === undefined || item.quantity === null
                ? undefined
                : findQuantityProblem(productId, item.variant, item.quantity, allowFractions)
            if (quantityProblem) {
              throw new OrderRejectedError({
                collection: slugs.carts,
                message: quantityProblem.message,
                path: 'items',
                rejection: quantityProblem.rejection,
                req,
              })
            }

            // The line's title is decided here and never taken from the write. While
            // the product is for sale it is the product's title, which the customer can
            // read anyway, so a line from before the field existed gets one at its next
            // save and a renamed product is followed. Once the product is not for sale,
            // or is gone, the line keeps what the stored cart holds for it: that is the
            // name the customer saw, and a name the product was given afterwards is not
            // theirs to see. Text that a request sends in this field is dropped either way.
            if (product?.status === 'active') {
              item[CART_LINE_TITLE_FIELD] = typeof product.title === 'string' ? product.title : null
            } else {
              const storedLine = storedLines.find((line) => isSameCartLine(line as StoredCartLine, productId, item.variant)) as
                | Record<string, unknown>
                | undefined
              const storedTitle = storedLine?.[CART_LINE_TITLE_FIELD]
              item[CART_LINE_TITLE_FIELD] = typeof storedTitle === 'string' ? storedTitle : null
            }

            // A stored line whose product was deleted since adds nothing to the subtotal.
            if (!product) {
              continue
            }

            subtotal += calculateLineTotal(resolveUnitPrice(product, item.variant), item.quantity, roundMoney)
          }
          data.subtotal = roundMoney(subtotal)
        }

        return data
      },
    ],
  },
})
