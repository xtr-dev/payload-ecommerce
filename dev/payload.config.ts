import { mongooseAdapter } from '@payloadcms/db-mongodb'
import { postgresAdapter } from '@payloadcms/db-postgres'
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { lexicalEditor } from '@payloadcms/richtext-lexical'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import sharp from 'sharp'
import { fileURLToPath } from 'url'
import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'

import { MAX_QUANTITY_CAP } from './lib/maxQuantity.js'
import { testEmailAdapter } from './helpers/testEmailAdapter.js'
import { seed } from './seed.js'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

if (!process.env.ROOT_DIR) {
  process.env.ROOT_DIR = dirname
}

// SQLite is the default. DATABASE_ADAPTER=mongodb or DATABASE_ADAPTER=postgres switches to
// that database; DATABASE_URI must then be a connection string for it.
const adapterName = process.env.DATABASE_ADAPTER || 'sqlite'

if (!['mongodb', 'postgres', 'sqlite'].includes(adapterName)) {
  throw new Error(`DATABASE_ADAPTER must be sqlite, mongodb or postgres, but is "${adapterName}"`)
}

/** The database of the demo (`pnpm dev`): the one DATABASE_URI names, or dev/payload.db. */
const demoDatabaseAdapter = () => {
  if (adapterName !== 'sqlite' && !process.env.DATABASE_URI) {
    throw new Error(`DATABASE_ADAPTER=${adapterName} needs DATABASE_URI set to a connection string for that database`)
  }

  return adapterName === 'mongodb'
    ? mongooseAdapter({
        // Creates every collection and its indexes while connecting. Without this MongoDB
        // creates them in the background on first use, and a transaction that touches a
        // collection still being created fails with "Collection namespace is already in use".
        ensureIndexes: true,
        url: process.env.DATABASE_URI || '',
      })
    : adapterName === 'postgres'
      ? postgresAdapter({ pool: { connectionString: process.env.DATABASE_URI } })
      : sqliteAdapter({
          client: {
            url: process.env.DATABASE_URI || `file:${path.resolve(dirname, 'payload.db')}`,
          },
        })
}

// A test run (Vitest sets VITEST) never uses the demo's database: every run gets an empty
// one of its own on the database DATABASE_ADAPTER selects, so tests that create unique
// values (coupon codes, slugs) pass on every run and demo data is never touched. That is
// how `pnpm test`, `pnpm test:mongo` and `pnpm test:postgres` run the same tests against
// the plugin's adapter-specific code (see vitest.config.js).
const databaseAdapter = process.env.VITEST ? testDatabaseAdapter({ name: 'main' }) : demoDatabaseAdapter()

export default buildConfig({
  admin: {
    importMap: {
      baseDir: path.resolve(dirname),
    },
  },
  collections: [
    {
      slug: 'users',
      admin: { useAsTitle: 'email' },
      auth: true,
      fields: [
        // The plugin's default access rules treat users with role 'admin' as shop admins;
        // everyone else is a customer who only reaches their own orders and carts.
        {
          name: 'role',
          type: 'select',
          access: {
            // Without this a customer could make themselves an admin through the REST API.
            create: ({ req }) => req.user?.role === 'admin',
            update: ({ req }) => req.user?.role === 'admin',
          },
          defaultValue: 'customer',
          options: ['admin', 'customer'],
          required: true,
        },
      ],
    },
    {
      slug: 'posts',
      fields: [],
    },
    {
      slug: 'media',
      fields: [],
      upload: {
        staticDir: path.resolve(dirname, 'media'),
      },
      access: {
        read: () => true, // Allow public read access to media files
      },
    },
  ],
  db: databaseAdapter,
  editor: lexicalEditor(),
  email: testEmailAdapter,
  onInit: async (payload) => {
    await seed(payload);
  },
  plugins: [
    payloadEcommerce({
      // Registers the jobs task that deletes expired carts. The demo does not schedule it;
      // queue it with payload.jobs.queue({ task: 'ecommerce-delete-expired-carts', input: {} }).
      cartCleanupTask: true,
      // The most a cart line says can be ordered. The cart page uses the same number to
      // tell "Only 3 left" from "enough in stock" (see lib/maxQuantity.ts).
      maxQuantityCap: MAX_QUANTITY_CAP,
      hooks: {
        // Used by the integration tests to check that a failing afterCreateOrder hook
        // leaves no order and no stock change behind. Real orders never carry this note.
        afterCreateOrder: async (order) => {
          if (order.notes === 'test: fail in afterCreateOrder') {
            throw new Error('afterCreateOrder failed');
          }
        },
        // Example tax calculation hook - calculates 10% tax on taxable amount
        calculateTax: async (orderData) => {
          // You can implement complex logic here based on:
          // - Shipping address (state/country)
          // - Product tax categories
          // - Integration with tax services (Stripe Tax, Avalara, etc.)

          // Used by the integration tests to check that a failing calculateTax hook
          // fails the order instead of saving it without tax.
          if (orderData.shippingAddress?.address2 === 'test: fail in calculateTax') {
            throw new Error('tax service unavailable');
          }

          const taxableAmount = orderData.subtotal - orderData.discount;
          const taxRate = 0.10; // 10% tax rate

          // Amounts are in cents. The plugin rounds the result to whole cents.
          return taxableAmount * taxRate;
        },
      },
    }),
    billingPlugin({
      providers: [
        testProvider({
          enabled: true,
          testModeIndicators: {
            showWarningBanners: true,
            showTestBadges: true,
            consoleWarnings: true,
          },
          customUiRoute: '/test-payment',
          baseUrl: process.env.NEXT_PUBLIC_SERVER_URL || 'http://localhost:3000',
        }),
      ],
      collections: {
        payments: {
          slug: 'payments',
          extend: (config: any) => ({
            ...config,
            hooks: {
              ...config.hooks,
              afterChange: [
                ...(config.hooks?.afterChange || []),
                // Hook to sync payment status to order
                async ({ doc, operation, req }: any) => {
                  // Sync payment status to order when payment status changes
                  if ((operation === 'update' || operation === 'create') && doc.metadata?.orderId) {
                    const orderId = doc.metadata.orderId;

                    // Map billing plugin status to order payment status
                    const paymentStatusMap: Record<string, string> = {
                      'succeeded': 'paid',
                      'paid': 'paid',
                      'failed': 'failed',
                      'canceled': 'failed',
                      'cancelled': 'failed',
                      'pending': 'pending',
                      'processing': 'pending',
                    };

                    // Map billing plugin status to order status
                    const orderStatusMap: Record<string, string> = {
                      'succeeded': 'processing',
                      'paid': 'processing',
                      'failed': 'cancelled',
                      'canceled': 'cancelled',
                      'cancelled': 'cancelled',
                      'pending': 'pending',
                      'processing': 'pending',
                    };

                    const paymentStatus = paymentStatusMap[doc.status] || 'pending';
                    const orderStatus = orderStatusMap[doc.status] || 'pending';

                    try {
                      await req.payload.update({
                        collection: 'orders',
                        id: orderId,
                        data: {
                          paymentStatus: paymentStatus as 'pending' | 'paid' | 'failed' | 'refunded',
                          status: orderStatus as 'pending' | 'processing' | 'shipped' | 'delivered' | 'cancelled' | 'refunded',
                        },
                      });
                    } catch (error) {
                      req.payload.logger.error(`[Billing Sync] Failed to update order ${orderId}:`, error);
                    }
                  }
                },
              ],
            },
          }),
        },
        invoices: {
          slug: 'invoices',
          // Use extend to add custom fields and hooks to the invoice collection
          extend: (config: any) => ({
            ...config,
            fields: [
              ...(config.fields || []),
              // Add a custom field to track the associated order
              {
                name: 'order',
                type: 'relationship',
                relationTo: 'orders',
                admin: {
                  description: 'Associated ecommerce order',
                },
              },
            ],
            hooks: {
              ...config.hooks,
              beforeChange: [
                ...(config.hooks?.beforeChange || []),
                // Hook to auto-populate invoice from order data if order is provided
                async ({ data, req, operation }: any) => {
                  if (operation === 'create' && data.order) {
                    try {
                      const order = await req.payload.findByID({
                        collection: 'orders',
                        id: typeof data.order === 'object' ? data.order.id : data.order,
                      })

                      // Auto-populate customer info from order if not provided
                      if (!data.customerInfo && order.billingAddress) {
                        data.customerInfo = {
                          name: `${order.billingAddress.firstName} ${order.billingAddress.lastName}`,
                          email: order.user?.email || '',
                          phone: order.billingAddress.phone || '',
                        }
                      }

                      // Auto-populate billing address from order if not provided
                      if (!data.billingAddress && order.billingAddress) {
                        data.billingAddress = {
                          line1: order.billingAddress.address1,
                          line2: order.billingAddress.address2,
                          city: order.billingAddress.city,
                          state: order.billingAddress.state,
                          postalCode: order.billingAddress.postalCode,
                          country: order.billingAddress.country,
                        }
                      }
                    } catch (error) {
                      req.payload.logger.error('Failed to populate invoice from order:', error)
                    }
                  }
                  return data
                },
              ],
            },
          }),
        },
        refunds: 'refunds',
      },
    }),
  ],
  secret: process.env.PAYLOAD_SECRET || 'test-secret_key',
  sharp,
  typescript: {
    // Types are regenerated explicitly with `pnpm generate:types`; generating them on every
    // config load would rewrite dev/payload-types.ts during test and dev runs.
    autoGenerate: false,
    // The generated file only describes the collections. The statement that applies those
    // types to Payload's Local API (`declare module 'payload'`) is in payload-generated.d.ts,
    // so that a program can read the generated interfaces without the Local API being typed
    // for the SQLite demo: the integration tests import this config and the seed, and run
    // on three databases and with renamed slugs (see tsconfig.specs.json).
    declare: false,
    outputFile: path.resolve(dirname, 'payload-types.ts'),
  },
})
