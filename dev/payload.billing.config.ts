import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { billingPlugin, isAdminCollectionUser, testProvider } from '@xtr-dev/payload-billing'
import { testDatabaseAdapter } from '@xtr-dev/payload-tx/testing'
import path from 'path'
import { buildConfig } from 'payload'
import { payloadEcommerce } from 'payload-ecommerce'
import { fileURLToPath } from 'url'

import { ecommerceBilling } from '../src/billing/index.js'

/**
 * A Payload config used only by dev/billing.spec.ts: the shop with @xtr-dev/payload-billing and
 * the `@xtr-dev/payload-ecommerce/billing` entry, which links payments to orders. Its own empty
 * database on the database DATABASE_ADAPTER selects, so the test file can run at the same time
 * as the others.
 *
 * `BILLING_TEST_WITHOUT_ENTRY=true` builds the same host without the entry, for the test that
 * the entry changes nothing when it is not added. `reservePendingPayments` builds a host whose
 * open payments hold their amount, with its own database.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Billing 0.16.0's default for writes, which billing 0.17 exports as `isAdminCollectionUser`:
 * every user of the admin collection may create, update and delete payments, invoices and
 * refunds. Customers sign in through that collection here, so the tests can show that the entry
 * keeps them away from order-linked payments and refunds even on a host whose billing access
 * lets them write.
 */
const adminCollectionWrites = { create: isAdminCollectionUser, delete: isAdminCollectionUser, update: isAdminCollectionUser }

/**
 * How often each order's hooks saw it become paid, by order id: a host's afterChange hook that
 * sends a confirmation mail must run once per order, however many payments paid it.
 */
export const paidTransitions = new Map<string, number>()

export const buildBillingTestConfig = ({
  reservePendingPayments = false,
  withEntry,
}: {
  /** Passed to the entry's option of that name; dev/billing.reservePending.spec.ts sets it. */
  reservePendingPayments?: boolean
  withEntry: boolean
}) =>
  buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({
      name: !withEntry ? 'billing-without-entry' : reservePendingPayments ? 'billing-reserve-pending' : 'billing',
    }),
    editor: lexicalEditor(),
    plugins: [
      payloadEcommerce({
        collections: {
          // Customers may update their own orders (for example their notes), but not the status
          // fields. A host like this must still not let customers refund (review of PR #93).
          orders: (collection) => ({
            ...collection,
            hooks: {
              ...collection.hooks,
              afterChange: [
                ...(collection.hooks?.afterChange || []),
                ({ doc, previousDoc }) => {
                  if (doc.paymentStatus === 'paid' && previousDoc?.paymentStatus !== 'paid') {
                    paidTransitions.set(String(doc.id), (paidTransitions.get(String(doc.id)) ?? 0) + 1)
                  }
                  return doc
                },
              ],
            },
            access: {
              ...collection.access,
              update: ({ req }) => (req.user?.role === 'admin' ? true : req.user ? { user: { equals: req.user.id } } : false),
            },
            fields: collection.fields.map((field) =>
              'name' in field && (field.name === 'status' || field.name === 'paymentStatus')
                ? ({ ...field, access: { update: ({ req }) => req.user?.role === 'admin' } } as typeof field)
                : field,
            ),
          }),
        },
      }),
      // Invoices relate to users, as on a host where a customer could link an invoice to another customer's payment.
      billingPlugin({
        collections: {
          invoices: { access: adminCollectionWrites },
          payments: { access: adminCollectionWrites },
          refunds: { access: adminCollectionWrites },
        },
        customerRelationSlug: 'users',
        providers: [testProvider({ enabled: true })],
      }),
      ...(withEntry ? [ecommerceBilling({ reservePendingPayments })] : []),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })

export default buildBillingTestConfig({ withEntry: true })
