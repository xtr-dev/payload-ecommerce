import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

/**
 * A second Payload config, used only by dev/renamed.spec.ts: every plugin collection has
 * another slug than its default (some renamed by a string, some by a CollectionExtender),
 * and the users and media collections have other slugs too. Nothing in this config is
 * called `products`, `orders`, `carts`, `coupons`, `categories`, `users` or `media`, so
 * any place in the plugin that still assumes a default slug fails here.
 *
 * This shop also keeps its prices in integer cents, the way a host with `roundMoney:
 * Math.round` does, and charges 21% tax that is deliberately not rounded by its hook.
 *
 * It has an empty database of its own on the database DATABASE_ADAPTER selects, so its
 * test file can run at the same time as the others.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

export default buildConfig({
  admin: { user: 'customers' },
  collections: [
    {
      slug: 'customers',
      auth: true,
      fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
    },
    { slug: 'uploads', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
  ],
  db: testDatabaseAdapter({ name: 'renamed' }),
  editor: lexicalEditor(),
  plugins: [
    payloadEcommerce({
      // Scheduled every second on its own queue, so the test can let Payload queue it.
      cartCleanupTask: { schedule: [{ cron: '* * * * * *', queue: 'cart-cleanup' }] },
      collections: {
        // The baskets, products and vouchers each get a field of the host's own, which the
        // plugin knows nothing about: the tests check that none of them reaches a
        // customer through the cart and coupon helpers.
        carts: (base) => ({
          ...base,
          slug: 'baskets',
          fields: [...base.fields, { name: 'staffRemark', type: 'text' }],
        }),
        categories: 'shop-categories',
        // Renamed from inside an extender, which the plugin only learns by calling it.
        coupons: (base) => ({
          ...base,
          slug: 'vouchers',
          fields: [...base.fields, { name: 'campaignBudget', type: 'number' }],
        }),
        orders: (base) => ({
          ...base,
          slug: 'shopOrders',
          fields: [...base.fields, { name: 'reference', type: 'text' }],
        }),
        products: (base) => ({
          ...base,
          slug: 'shop-products',
          fields: [...base.fields, { name: 'purchaseCost', type: 'number' }],
        }),
      },
      hooks: {
        calculateTax: ({ discount, subtotal }) => (subtotal - discount) * 0.21,
      },
      mediaCollection: 'uploads',
      roundMoney: Math.round,
      userCollection: 'customers',
    }),
  ],
  secret: 'test-secret_key',
  typescript: { autoGenerate: false },
})
