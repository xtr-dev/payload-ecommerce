import type { CollectionConfig, SanitizedConfig } from 'payload'

import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'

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
 * It uses its own database next to the one of dev/payload.config.ts, derived from the same
 * DATABASE_URI, so the test files can run at the same time. Both Postgres variants use that
 * one database: Payload creates the tables of a schema once per process, so a second
 * database with the same schema would stay empty.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

/** A MongoDB or Postgres connection string for the same server with a suffix added to the database name (the path segment before the query string). */
const withDatabaseSuffix = (uri: string, suffix: string): string => uri.replace(/\/([^/?]+)(\?|$)/, `/$1${suffix}$2`)

/** Puts a required text field `id` in front of a collection's fields, which makes Payload use it as the document id. */
const withTextId = (base: CollectionConfig): CollectionConfig => ({
  ...base,
  fields: [{ name: 'id', type: 'text', required: true }, ...base.fields],
})

export const buildTextIdsConfig = ({
  nonStandardStrings = false,
}: { nonStandardStrings?: boolean } = {}): Promise<SanitizedConfig> => {
  const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'
  const baseUri = process.env.DATABASE_URI || `file:${path.resolve(dirname, 'payload.db')}`
  if (nonStandardStrings && adapterName !== 'postgres') {
    throw new Error('nonStandardStrings is a Postgres setting')
  }

  const databaseAdapter =
    adapterName === 'mongodb'
      ? mongooseAdapter({ ensureIndexes: true, url: withDatabaseSuffix(baseUri, '-textids') })
      : adapterName === 'postgres'
        ? // `pnpm test:postgres` creates this database (see dev/helpers/postgresGlobalSetup.ts).
          postgresAdapter({
            pool: {
              connectionString: withDatabaseSuffix(baseUri, '_textids'),
              // Startup options the server applies to each connection the pool opens.
              ...(nonStandardStrings ? { options: '-c standard_conforming_strings=off' } : {}),
            },
          })
        : sqliteAdapter({ client: { url: baseUri.replace(/\.db$/, '-textids.db') } })

  return buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: databaseAdapter,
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
