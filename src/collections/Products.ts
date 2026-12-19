import type { CollectionConfig } from 'payload'
import { validateMoney } from './moneyField.js'

import type { EcommerceSlugs } from '../lib/slugs.js'

import { PRODUCT_DESCRIPTION_TEXT_FIELD, writeDescriptionText } from '../lib/descriptionText.js'
import { createSlugHook } from '../lib/slug.js'

export const createProducts = (slugs: EcommerceSlugs): CollectionConfig => ({
  slug: slugs.products,
  admin: {
    useAsTitle: 'title',
    defaultColumns: ['title', 'price', 'status', 'updatedAt'],
  },
  fields: [
    {
      name: 'title',
      type: 'text',
      required: true,
    },
    {
      name: 'slug',
      type: 'text',
      unique: true,
      index: true,
      admin: {
        position: 'sidebar',
        description: 'Leave empty to generate it from the title. Must be unique.',
      },
    },
    {
      name: 'description',
      type: 'richText',
    },
    {
      // The text of `description` without its rich text structure, for `getProducts` to
      // search: a rich text value is JSON, which SQLite matches including its node names,
      // MongoDB does not match at all and Postgres refuses to compare with text. Written
      // only by `writeDescriptionText`, and not shown in the admin form because nobody
      // edits it there.
      name: PRODUCT_DESCRIPTION_TEXT_FIELD,
      type: 'text',
      admin: {
        description: 'The text of the description, which the product search looks in. Set by the plugin.',
        hidden: true,
        readOnly: true,
      },
    },
    {
      name: 'price',
      type: 'number',
      required: true,
      min: 0,
      validate: validateMoney('Price'),
    },
    {
      name: 'compareAtPrice',
      type: 'number',
      min: 0,
      validate: validateMoney('Compare-at price'),
      admin: {
        description: 'Original price for showing discounts',
      },
    },
    {
      name: 'sku',
      type: 'text',
      admin: {
        description: 'Stock keeping unit',
      },
    },
    {
      name: 'barcode',
      type: 'text',
    },
    {
      name: 'inventory',
      type: 'group',
      fields: [
        {
          name: 'trackQuantity',
          type: 'checkbox',
          defaultValue: false,
        },
        {
          name: 'quantity',
          type: 'number',
          min: 0,
          admin: {
            condition: (data, siblingData) => siblingData?.trackQuantity === true,
          },
        },
        {
          name: 'lowStockThreshold',
          type: 'number',
          min: 0,
          admin: {
            description: 'Alert threshold for low stock',
            condition: (data, siblingData) => siblingData?.trackQuantity === true,
          },
        },
      ],
    },
    {
      name: 'images',
      type: 'relationship',
      relationTo: slugs.media,
      hasMany: true,
    },
    {
      name: 'categories',
      type: 'relationship',
      relationTo: slugs.categories,
      hasMany: true,
    },
    {
      name: 'variants',
      type: 'array',
      fields: [
        {
          name: 'name',
          type: 'text',
          required: true,
        },
        {
          name: 'sku',
          type: 'text',
        },
        {
          name: 'price',
          type: 'number',
          min: 0,
          validate: validateMoney('Price'),
          admin: {
            description: 'Price override for this variant',
          },
        },
        {
          name: 'inventory',
          type: 'number',
          min: 0,
          admin: {
            description:
              'Units of this variant in stock. When filled in, every order for the variant is checked against it and takes from it, also when "Track Quantity" is off for the product, and 0 means sold out. Leave empty to follow the product: its quantity when the product tracks one, no limit otherwise.',
          },
        },
      ],
    },
    {
      name: 'status',
      type: 'select',
      options: [
        {
          label: 'Draft',
          value: 'draft',
        },
        {
          label: 'Active',
          value: 'active',
        },
        {
          label: 'Archived',
          value: 'archived',
        },
      ],
      defaultValue: 'draft',
      required: true,
      // Postgres: without a name of its own the enum of this field would be
      // `enum_<table>_status`, the name Payload gives the enum of the `_status` column
      // when the host turns on drafts for products. Both fields would then share one
      // enum type with the wrong values, and every product save would fail.
      enumName: ({ tableName }) => `enum_${tableName}_product_status`,
      admin: {
        position: 'sidebar',
      },
    },
  ],
  hooks: {
    beforeChange: [createSlugHook('title'), writeDescriptionText],
    beforeValidate: [
      ({ data }) => {
        if (data && data.price && data.compareAtPrice) {
          if (data.compareAtPrice < data.price) {
            data.compareAtPrice = undefined
          }
        }
        return data
      },
    ],
  },
})
