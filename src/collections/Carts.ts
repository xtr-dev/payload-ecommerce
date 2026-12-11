import type { CollectionConfig } from 'payload'

import type { EcommerceAccess } from '../lib/access.js'
import type { EcommerceSlugs } from '../lib/slugs.js'

import type { DocumentId } from '../lib/relationships.js'

import { isSameCartLine } from '../lib/cart.js'
import { cartExpiryFrom } from '../lib/cartExpiry.js'
import { getRoundMoney } from '../lib/money.js'
import { OrderRejectedError } from '../lib/orderRejection.js'
import { resolveUnitPrice } from '../lib/pricing.js'
import { findLineProblem } from '../lib/products.js'
import { getRelationshipId } from '../lib/relationships.js'

export const createCarts = (
  slugs: EcommerceSlugs,
  ownerFieldAccess: EcommerceAccess['cartOwnerField'],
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
        {
          name: 'quantity',
          type: 'number',
          required: true,
          min: 1,
        },
      ],
    },
    {
      name: 'subtotal',
      type: 'number',
      defaultValue: 0,
      min: 0,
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
  ],
  hooks: {
    beforeChange: [
      async ({ data, operation, originalDoc, req }) => {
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

        if (data.items && Array.isArray(data.items)) {
          // Each line is rounded and then the sum, the same way createOrderFromCart
          // computes an order's line totals and subtotal, so the cart a customer saw and
          // the order made from it agree to the last unit. Without rounding, prices in
          // major units leave floating point noise: 0.1 × 3 is 0.30000000000000004.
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

          let subtotal = 0
          for (const item of data.items) {
            const productId = getRelationshipId(item.product)
            const product = productId === undefined ? undefined : await loadProduct(productId)

            // A line whose product could not be loaded adds nothing to the subtotal.
            if (productId === undefined || !product) {
              continue
            }

            const isStoredLine = storedLines.some((line) =>
              isSameCartLine(line as Parameters<typeof isSameCartLine>[0], productId, item.variant),
            )
            const problem = isStoredLine
              ? undefined
              : findLineProblem(product, productId, item.variant, { requireActive: true })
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

            subtotal += roundMoney(resolveUnitPrice(product, item.variant) * item.quantity)
          }
          data.subtotal = roundMoney(subtotal)
        }

        return data
      },
    ],
  },
})
