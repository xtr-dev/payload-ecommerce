import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * A Payload config used only by dev/moneyUnits.spec.ts, which converts every stored amount
 * with `convertMoneyToCents`. That changes every document of the shop, so it has an empty
 * database of its own on the database DATABASE_ADAPTER selects.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

export default buildConfig({
  collections: [
    {
      slug: 'users',
      auth: true,
      fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
    },
    { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
  ],
  db: testDatabaseAdapter({ name: 'moneyUnits' }),
  editor: lexicalEditor(),
  plugins: [payloadEcommerce({})],
  secret: 'test-secret_key',
  typescript: { autoGenerate: false },
})
