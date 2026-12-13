import type { SanitizedConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'

const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Payload config used only by dev/productSearch.spec.ts: a host that added text fields
 * to products and names two of them in the plugin's `productSearchFields` option.
 *
 * - `summary`: a text field, named in the option.
 * - `careNotes`: a textarea inside a collapsible, named in the option. A collapsible adds
 *   no level to the data, so the field is still a top-level one.
 * - `supplierNote`: a text field that is not named, which a search must not look in.
 *
 * It has an empty database of its own on the database DATABASE_ADAPTER selects.
 */
export const buildProductSearchConfig = (): Promise<SanitizedConfig> =>
  buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({ name: 'productSearch' }),
    editor: lexicalEditor(),
    plugins: [
      payloadEcommerce({
        collections: {
          products: (base) => ({
            ...base,
            fields: [
              ...base.fields,
              { name: 'summary', type: 'text' },
              { type: 'collapsible', fields: [{ name: 'careNotes', type: 'textarea' }], label: 'Care' },
              { name: 'supplierNote', type: 'text' },
            ],
          }),
        },
        productSearchFields: ['summary', 'careNotes'],
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
