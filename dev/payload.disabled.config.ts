import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * A Payload config used only by dev/disabled.spec.ts: the plugin runs with
 * `disabled: true`, so its five collections exist with their fields and access rules and
 * none of its collection hooks. What the helpers do in that state is tested against a
 * real database here, because the hooks are what normally fills in an order's fields.
 *
 * It has an empty database of its own on the database DATABASE_ADAPTER selects, so its
 * test file can run at the same time as the others.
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
  db: testDatabaseAdapter({ name: 'disabled' }),
  editor: lexicalEditor(),
  plugins: [payloadEcommerce({ disabled: true })],
  secret: 'test-secret_key',
  typescript: { autoGenerate: false },
})
