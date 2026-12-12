import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * A Payload config used only by dev/fractions.spec.ts: the plugin runs with
 * `allowFractionalQuantities: true`, the way a shop that sells by weight or length does,
 * and with `allowLinesWithoutVariant: true`.
 * The quantity fields and the stock statements differ from the default in that state, so
 * it is tested against a real database of every kind.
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
  db: testDatabaseAdapter({ name: 'fractions' }),
  editor: lexicalEditor(),
  // A cap of 2.5 kg, which only a shop that sells fractions can have. The shop also sells
  // a cheese by the kilo next to its variants, so a line needs no variant.
  plugins: [
    payloadEcommerce({ allowFractionalQuantities: true, allowLinesWithoutVariant: true, maxQuantityCap: 2.5 }),
  ],
  secret: 'test-secret_key',
  typescript: { autoGenerate: false },
})
