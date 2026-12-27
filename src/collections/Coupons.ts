import type { CollectionConfig } from 'payload'
import { rememberOriginalDoc, validateMoney } from './moneyField.js'

import { ValidationError } from 'payload'

import type { EcommerceSlugs } from '../lib/slugs.js'

export const createCoupons = (slugs: EcommerceSlugs): CollectionConfig => ({
  slug: slugs.coupons,
  admin: {
    useAsTitle: 'code',
    defaultColumns: ['code', 'type', 'value', 'status', 'validUntil'],
  },
  fields: [
    {
      name: 'code',
      type: 'text',
      required: true,
      unique: true,
      index: true,
      admin: {
        description: 'Stored in upper case; customers can enter it in any case',
      },
      hooks: {
        beforeValidate: [
          // Coupon lookups compare against the upper-cased code a customer typed, so the
          // stored code has to be upper case too or the coupon could never be found.
          ({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
        ],
      },
    },
    {
      name: 'description',
      type: 'textarea',
      admin: {
        description: 'Internal description',
      },
    },
    {
      name: 'type',
      type: 'select',
      options: [
        {
          label: 'Percentage',
          value: 'percentage',
        },
        {
          label: 'Fixed Amount',
          value: 'fixed',
        },
        {
          label: 'Free Shipping',
          value: 'freeShipping',
        },
      ],
      required: true,
      defaultValue: 'percentage',
    },
    {
      name: 'value',
      type: 'number',
      min: 0,
      validate: validateMoney('Value', (coupon) => coupon.type === 'fixed'),
      admin: {
        description: 'Discount value (percentage or fixed amount). Not used for free shipping.',
        condition: (data) => data.type !== 'freeShipping',
      },
    },
    {
      name: 'minPurchase',
      type: 'number',
      min: 0,
      validate: validateMoney('Minimum purchase'),
      admin: {
        description: 'Minimum order amount required',
      },
    },
    {
      name: 'maxDiscount',
      type: 'number',
      min: 0,
      validate: validateMoney('Maximum discount'),
      admin: {
        description: 'Maximum discount cap',
        condition: (data) => data.type === 'percentage',
      },
    },
    {
      name: 'usageLimit',
      type: 'number',
      min: 0,
      admin: {
        description: 'Total usage limit (0 = unlimited)',
      },
    },
    {
      name: 'usageCount',
      type: 'number',
      defaultValue: 0,
      min: 0,
      // The count belongs to the orders that use the coupon. The admin panel submits
      // read-only fields along with the rest of the form, holding the value from when the
      // form was opened, so without this rule saving a coupon would wipe out the uses
      // counted since. REST and GraphQL updates are refused the same way, and so is a
      // count sent with a create: a new coupon has no orders yet, and one born at its
      // usage limit could never be used. Server code that really means to set the count
      // (a correction, an import from another shop) does so through the Local API.
      access: {
        create: () => false,
        update: () => false,
      },
      admin: {
        description:
          'Orders that currently use this coupon. Counted when an order is created and given back when it is cancelled or refunded.',
        readOnly: true,
      },
    },
    {
      name: 'customerLimit',
      type: 'number',
      min: 0,
      admin: {
        description: 'Per-customer usage limit (0 = unlimited)',
      },
    },
    {
      name: 'validFrom',
      type: 'date',
      admin: {
        description: 'Start date',
      },
    },
    {
      name: 'validUntil',
      type: 'date',
      admin: {
        description: 'End date',
      },
    },
    {
      name: 'status',
      type: 'select',
      options: [
        {
          label: 'Active',
          value: 'active',
        },
        {
          label: 'Inactive',
          value: 'inactive',
        },
        {
          label: 'Expired',
          value: 'expired',
        },
      ],
      defaultValue: 'active',
      required: true,
      // Postgres: without a name of its own the enum of this field would be
      // `enum_<table>_status`, the name Payload gives the enum of the `_status` column
      // when the host turns on drafts for coupons. Both fields would then share one
      // enum type with the wrong values, and every coupon save would fail.
      enumName: ({ tableName }) => `enum_${tableName}_coupon_status`,
      admin: {
        position: 'sidebar',
      },
    },
    {
      name: 'appliesToProducts',
      type: 'relationship',
      relationTo: slugs.products,
      hasMany: true,
      admin: {
        description: 'Specific products this coupon applies to (empty = all products)',
      },
    },
    {
      name: 'appliesToCategories',
      type: 'relationship',
      relationTo: slugs.categories,
      hasMany: true,
      admin: {
        description: 'Specific categories this coupon applies to (empty = all categories)',
      },
    },
  ],
  hooks: {
    // The original coupon, for the rule of `validateMoney` on `value` when `type` changes.
    beforeValidate: [rememberOriginalDoc],
    beforeChange: [
      ({ collection, data, operation, originalDoc, req }) => {
        // Payload fills `data` with the stored value of every field an update leaves out
        // and then saves all of `data`. For `usageCount` that would write back the count
        // read at the start of this update, undoing an order that counted a use in
        // between. Removing an unchanged count from `data` leaves the stored value alone;
        // a count the caller actually changes is still saved.
        if (operation === 'update' && data.usageCount === originalDoc?.usageCount) {
          delete data.usageCount
        }

        if (data.validUntil) {
          const now = new Date()
          const validUntil = new Date(data.validUntil)

          if (validUntil < now && data.status === 'active') {
            data.status = 'expired'
          }
        }

        // A percentage above 100 would take more than the whole subtotal. The discount is
        // capped at the subtotal, so such a coupon silently makes the order free; it is
        // almost always a typo (150 for 15). On an update `data` holds the stored type and
        // value, so switching a fixed coupon of more than 100 to a percentage is refused too.
        if (data.type === 'percentage' && typeof data.value === 'number' && data.value > 100) {
          const message = 'A percentage coupon takes at most 100'
          const error = new ValidationError(
            { collection: collection.slug, errors: [{ message, path: 'value' }] },
            req.t,
          )
          error.message = message
          throw error
        }

        if (data.validFrom && data.validUntil) {
          const validFrom = new Date(data.validFrom)
          const validUntil = new Date(data.validUntil)

          if (validFrom > validUntil) {
            // A ValidationError and not a plain Error: Payload answers a plain Error with
            // status 500 and "Something went wrong.", which tells neither an API client
            // nor the admin form which field to correct. On an update `data` holds the
            // stored value of the date the caller left out, so the error is put on
            // `validUntil` whichever of the two was changed.
            const message = 'Valid until must not be before valid from'
            const error = new ValidationError(
              { collection: collection.slug, errors: [{ message, path: 'validUntil' }] },
              req.t,
            )
            // Payload's own message only names the field; the reason is more useful to a
            // caller of the Local API.
            error.message = message
            throw error
          }
        }

        return data
      },
    ],
  },
})
