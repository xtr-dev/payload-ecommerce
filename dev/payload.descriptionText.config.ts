import type { CollectionConfig, Field, SanitizedConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * Payload configs used only by dev/descriptionText.spec.ts: hosts that changed the
 * products collection in a way that touches the description or its plain-text copy
 * (`descriptionText`), which `getProducts({ search })` searches.
 *
 * - `localized`: two locales, with `title` and `description` localized.
 * - `drafts`: products have versions with drafts.
 * - `textarea`: `description` is a textarea, so its value is a plain string.
 * - `noDescription`: the host removed `description`.
 * - `noDescriptionText`: the host removed the plain-text copy.
 *
 * Each has an empty database of its own on the database DATABASE_ADAPTER selects.
 */
export type DescriptionTextHost = 'drafts' | 'localized' | 'noDescription' | 'noDescriptionText' | 'textarea'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/** Counts the saves of products that ran the host's hooks, per database name. */
export const hostHookRuns: Record<string, number> = {}

const nameOf = (field: Field): string | undefined => ('name' in field ? field.name : undefined)

const mapFields = (base: CollectionConfig, change: (field: Field) => Field | undefined): CollectionConfig => ({
  ...base,
  fields: base.fields.map(change).filter((field): field is Field => field !== undefined),
})

const extenders: Record<DescriptionTextHost, (base: CollectionConfig) => CollectionConfig> = {
  drafts: (base) => ({ ...base, versions: { drafts: true } }),
  localized: (base) =>
    mapFields(base, (field) =>
      nameOf(field) === 'title' || nameOf(field) === 'description' ? ({ ...field, localized: true } as Field) : field,
    ),
  noDescription: (base) => mapFields(base, (field) => (nameOf(field) === 'description' ? undefined : field)),
  noDescriptionText: (base) => mapFields(base, (field) => (nameOf(field) === 'descriptionText' ? undefined : field)),
  textarea: (base) =>
    mapFields(base, (field) =>
      nameOf(field) === 'description' ? { name: 'description', type: 'textarea' } : field,
    ),
}

export const buildDescriptionTextConfig = (host: DescriptionTextHost): Promise<SanitizedConfig> => {
  const name = `descriptionText-${host}`

  return buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({ name }),
    editor: lexicalEditor(),
    ...(host === 'localized' ? { localization: { defaultLocale: 'en', fallback: true, locales: ['en', 'nl'] } } : {}),
    plugins: [
      payloadEcommerce({
        collections: {
          products: (base) => {
            const extended = extenders[host](base)

            return {
              ...extended,
              hooks: {
                ...extended.hooks,
                beforeChange: [
                  ...(extended.hooks?.beforeChange ?? []),
                  ({ data }) => {
                    hostHookRuns[name] = (hostHookRuns[name] ?? 0) + 1
                    return data
                  },
                ],
              },
            }
          },
        },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
}
