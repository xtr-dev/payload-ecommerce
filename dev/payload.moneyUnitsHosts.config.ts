import type { CollectionConfig, Field, SanitizedConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'

/**
 * Payload configs used only by dev/moneyUnitsHosts.spec.ts: hosts whose stored money
 * `convertMoneyToCents` has to find outside the plain fields of a collection.
 *
 * - `drafts`: products and coupons have versions with drafts, so amounts are also stored
 *   in the versions collections (the current draft and the history).
 * - `localized`: two locales, with the product `price`, the product `variants` array and
 *   the `price` of each order line localized, so the adapter stores one amount per locale.
 *
 * Each has an empty database of its own on the database DATABASE_ADAPTER selects.
 */
export type MoneyUnitsHost = 'drafts' | 'localized'

const dirname = path.dirname(fileURLToPath(import.meta.url))

const nameOf = (field: Field): string | undefined => ('name' in field ? field.name : undefined)

const localize = (fields: Field[], names: string[]): Field[] =>
  fields.map((field) =>
    names.includes(nameOf(field) ?? '') ? ({ ...field, localized: true } as Field) : field,
  )

const localizeOrderLinePrice = (base: CollectionConfig): CollectionConfig => ({
  ...base,
  fields: base.fields.map((field) =>
    nameOf(field) === 'items' && field.type === 'array'
      ? { ...field, fields: localize(field.fields, ['price']) }
      : field,
  ),
})

export const buildMoneyUnitsHostConfig = (host: MoneyUnitsHost): Promise<SanitizedConfig> =>
  buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [
          {
            name: 'role',
            type: 'select',
            defaultValue: 'customer',
            options: ['admin', 'customer'],
          },
        ],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({ name: `moneyUnits-${host}` }),
    editor: lexicalEditor(),
    ...(host === 'localized'
      ? { localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'nl'] } }
      : {}),
    plugins: [
      payloadEcommerce({
        collections:
          host === 'drafts'
            ? {
                // With drafts, Postgres names the enum of `_status` like the one of the coupon's own
                // `status` field, so that field gets a name of its own, as products have.
                coupons: (base) => ({
                  ...base,
                  fields: base.fields.map((field) =>
                    nameOf(field) === 'status'
                      ? ({ ...field, enumName: 'enum_coupons_coupon_status' } as Field)
                      : field,
                  ),
                  versions: { drafts: true },
                }),
                products: (base) => ({ ...base, versions: { drafts: true } }),
              }
            : {
                orders: localizeOrderLinePrice,
                products: (base) => ({
                  ...base,
                  fields: localize(base.fields, ['price', 'variants']),
                }),
              },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
