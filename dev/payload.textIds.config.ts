import type { CollectionConfig, SanitizedConfig } from 'payload'

import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testAdapterName, testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * A third Payload config, used only by dev/textIds.spec.ts: products, coupons and orders
 * have a custom text id, which the host chooses when it creates a document, the way a shop
 * that keeps its own article numbers or imports ids from another system does. Such an id
 * can hold any character, and it ends up in the SQL text of the plugin's atomic statements.
 *
 * `nonStandardStrings` is for Postgres only. It turns `standard_conforming_strings` off on
 * every connection of the pool, the setting under which Postgres reads a backslash in an
 * ordinary string literal as an escape character. It was the default before Postgres 9.1
 * and a server, a role or a connection can still have it.
 *
 * It has an empty database of its own on the database DATABASE_ADAPTER selects, so the
 * test files can run at the same time. Both Postgres variants are given the same name and
 * therefore share that one database; the test file empties the collections between them.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

/** Puts a required text field `id` in front of a collection's fields, which makes Payload use it as the document id. */
const withTextId = (base: CollectionConfig): CollectionConfig => ({
  ...base,
  fields: [{ name: 'id', type: 'text', required: true }, ...base.fields],
})

export const buildTextIdsConfig = ({
  nonStandardStrings = false,
}: { nonStandardStrings?: boolean } = {}): Promise<SanitizedConfig> => {
  if (nonStandardStrings && testAdapterName() !== 'postgres') {
    throw new Error('nonStandardStrings is a Postgres setting')
  }

  return buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({
      name: 'textIds',
      // Startup options the server applies to each connection the pool opens. They
      // replace the ones `testDatabaseAdapter` gives, so its lock timeout is repeated.
      ...(nonStandardStrings
        ? { postgres: { pool: { options: '-c lock_timeout=5000 -c standard_conforming_strings=off' } } }
        : {}),
    }),
    editor: lexicalEditor(),
    plugins: [
      payloadEcommerce({
        collections: { coupons: withTextId, orders: withTextId, products: withTextId },
      }),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })
}
