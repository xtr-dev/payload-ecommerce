import { lexicalEditor } from '@payloadcms/richtext-lexical'
import { billingPlugin, testProvider } from '@xtr-dev/payload-billing'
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
 * the entry changes nothing when it is not added.
 */
const dirname = path.dirname(fileURLToPath(import.meta.url))

export const buildBillingTestConfig = ({ withEntry }: { withEntry: boolean }) =>
  buildConfig({
    collections: [
      {
        slug: 'users',
        auth: true,
        fields: [{ name: 'role', type: 'select', defaultValue: 'customer', options: ['admin', 'customer'] }],
      },
      { slug: 'media', fields: [], upload: { staticDir: path.resolve(dirname, 'media') } },
    ],
    db: testDatabaseAdapter({ name: withEntry ? 'billing' : 'billing-without-entry' }),
    editor: lexicalEditor(),
    plugins: [
      payloadEcommerce({
        collections: {
          // Customers may update their own orders (for example their notes), but not the status
          // fields. A host like this must still not let customers refund (review of PR #93).
          orders: (collection) => ({
            ...collection,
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
      billingPlugin({ customerRelationSlug: 'users', providers: [testProvider({ enabled: true })] }),
      ...(withEntry ? [ecommerceBilling()] : []),
    ],
    secret: 'test-secret_key',
    typescript: { autoGenerate: false },
  })

export default buildBillingTestConfig({ withEntry: true })
