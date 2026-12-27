# Upgrading

Notes for upgrading `@xtr-dev/payload-ecommerce`, newest first. They cover what you have to change or check. The full list of changes per version is in [CHANGELOG.md](CHANGELOG.md).

After every upgrade on Postgres or SQLite, create and run a migration (`payload migrate:create`, `payload migrate`) if you manage the schema with migrations, and run `payload generate:types`.

## Unreleased

- **Postgres: the enum of the coupon `status` field has a new name.** It was `enum_coupons_status`. It is now `enum_coupons_coupon_status`. With versions on coupons, the enum of the versions table changes from `enum__coupons_v_version_status` to `enum__coupons_v_version_coupon_status`. A renamed coupons collection uses its own table name in place of `coupons`.

  The old name is the one Payload gives the enum of the `_status` column when drafts are on. With drafts on coupons, both fields shared one enum on Postgres, and coupon saves failed. Coupons with drafts now work on Postgres. This is the same change that 0.14.0 made for products.
  - Who has to act: hosts on Postgres. SQLite and MongoDB need nothing.
  - What to do: rename the enum in a migration. Run `payload migrate:create` in a terminal. Drizzle asks whether `enum_coupons_coupon_status` is created or renamed. Choose the rename from `enum_coupons_status`, and the same for the versions enum. For the `down` function of the migration, Drizzle then asks the reverse question, whether `enum_coupons_status` is created or renamed from `enum_coupons_coupon_status`: choose the rename there too. Then run `payload migrate`.

    Do not choose "create enum". That drops the old enum, and the column with it.
  - The prompt needs a terminal. A migration that is written without one, for example in CI, stops at the question. Create the migration on a developer machine and commit it.
  - With `push` (the default in development), Payload asks the same question at startup.
  - On a database without migrations and without `push`, rename the types yourself:

    ```sql
    ALTER TYPE "public"."enum_coupons_status" RENAME TO "enum_coupons_coupon_status";
    -- Only with versions on coupons:
    ALTER TYPE "public"."enum__coupons_v_version_status" RENAME TO "enum__coupons_v_version_coupon_status";
    ```

- **Money is stored in integer cents.** Every amount is a whole number of cents (minor units): a price of 19.99 is `1999`. This covers product prices, compare-at prices and variant prices, cart subtotals, the minimum purchase, maximum discount and fixed-amount value of coupons, and the subtotal, tax, shipping, discount and total of orders and the price and total of each order line. Percentages, such as the value of a percentage coupon, stay percentages. Before this version a shop could also store major units (19.99), which was the default.
  - Every money field refuses a value with a fraction on create, and on an update that changes the value. The error names the field and says that amounts are in cents, for example `Price has to be a whole number of cents: amounts are stored in cents, so 19.99 is 1999.` An update that leaves a stored fraction as it was is accepted, so an order in major units can still be marked paid by `./billing` before it is converted. A percentage coupon whose value has a fraction cannot become a fixed-amount coupon without a new value in cents.
  - Everything the plugin calculates (cart subtotals, line totals, coupon discounts, the result of `calculateTax` and order totals) is rounded to whole cents with `Math.round`.
  - Who has to act: hosts whose database stores major units. Your `roundMoney` option does not tell: a host that stored cents and rounded with `Math.floor` is on cents too. Look at what is stored for a product whose price you know. A price of 19.99 stored as `1999` is in cents: change nothing in your data, and remove `roundMoney: Math.round`, which is now the default. Stored as `19.99`, or as `18` for a price of 18.00, it is in major units: convert as described below. To look, read a few products:

    ```sql
    -- Postgres and SQLite (a renamed products collection has its own table)
    SELECT title, price FROM products ORDER BY updated_at DESC LIMIT 5;
    ```

    ```javascript
    // MongoDB shell
    db.products.find({}, { title: 1, price: 1 }).sort({ updatedAt: -1 }).limit(5)
    ```

    Or open a product in the admin panel before you upgrade: the price field shows the stored number.
  - At startup the plugin reads up to 50 products and 50 orders. When one holds an amount with decimals, it logs a warning that points here. It does not stop the start.

- **Convert a shop in major units with `convertMoneyToCents`.** Only a shop whose database stores major units (see above) runs it. The function multiplies every amount listed above by 100 and rounds it half up on its decimal digits, so 1.005 becomes 101. It also converts the versions of a collection with versions, such as products with drafts, so that a publish does not bring back an old price, and every locale of a localized money field. It writes through the database adapter, without hooks or validation, and in one transaction on a database that has transactions. The result counts the documents in `updated` and the versions in `updatedVersions`.
  1. Back up the database.
  2. Change the code that writes amounts, so that it writes cents: seed data, imports, the `shipping` and `discount` you pass to `createOrderFromCart`, and your `calculateTax` hook, which receives and returns cents.
  3. Change the code that shows amounts, so that it divides by 100, for example `new Intl.NumberFormat('en-US', { currency: 'USD', style: 'currency' }).format(order.total / 100)`.
  4. Remove the `* 100` from the code that creates a payment for an order: `amount: order.total`. See the `./billing` note below.
  5. Run the conversion once, in a Payload migration (`payload migrate:create money_in_cents`), and deploy it with steps 2 to 4:

     ```typescript
     import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres'

     import { convertMoneyToCents } from '@xtr-dev/payload-ecommerce'

     export async function up({ payload, req }: MigrateUpArgs): Promise<void> {
       const { updated } = await convertMoneyToCents(payload, { force: true, req })
       payload.logger.info(`Converted ${updated} documents to cents`)
     }

     export async function down(_args: MigrateDownArgs): Promise<void> {}
     ```

     Import the types from your adapter (`@payloadcms/db-sqlite`, `@payloadcms/db-mongodb`). Passing `req` runs the conversion in the migration's transaction.

  Running the conversion twice would multiply by 100 twice. Without `force`, the function refuses a database in which every amount is a whole number: it changes nothing, logs a warning and returns `{ converted: false, updated: 0, updatedVersions: 0 }`. That protects a second run from a script, and a host that is on cents already. A shop whose major-unit amounts are all whole numbers (18, never 18.50) looks the same as one in cents, so the migration above passes `force: true`. Add that migration only when you saw major units in your database: on a database in cents, `force: true` turns 1999 into 199900. Payload runs a migration once per database, so `force` is safe there otherwise. Without migrations, call `await convertMoneyToCents(payload)` once from a script, and pass `force: true` only when you saw that every amount is a whole number of major units.

- **An order that stayed pending after a payment succeeded.** A build of this version before the fix refused the order update that `./billing` makes when a payment succeeds, when the order still held amounts with decimals. The payment is `succeeded`, the order is still `pending`. Setting the payment's status again does not help, because billing acts only on a change of status. After you have converted, write what billing would have written, for example in the migration after `convertMoneyToCents` or from a script:

  ```typescript
  import { getEcommerceSlugs } from '@xtr-dev/payload-ecommerce'

  const { orders } = getEcommerceSlugs(payload)
  const { docs: payments } = await payload.find({
    collection: 'payments',
    depth: 0,
    pagination: false,
    req,
    where: { and: [{ status: { equals: 'succeeded' } }, { order: { exists: true } }] },
  })
  for (const payment of payments) {
    const orderId = typeof payment.order === 'object' ? payment.order.id : payment.order
    const order = await payload.findByID({ collection: orders, depth: 0, disableErrors: true, id: orderId, req })
    if (order?.status === 'pending') {
      await payload.update({
        collection: orders,
        data: { paymentId: String(payment.providerId), paymentMethod: payment.provider, paymentStatus: 'paid', status: 'processing' },
        id: order.id,
        req,
      })
    }
  }
  ```

  Use the slug of your payments collection if billing renamed it. A payment that succeeded for an order that was cancelled meanwhile is not handled here: refund it. Run `backfillOrderLedger` (below) after this, so that these orders also get their `amountPaid`.

- **`roundMoney` defaults to `Math.round` and has to return an integer.** The plugin throws when the function returns a fraction, at the first amount it rounds. Remove a `roundMoney` that rounds to decimals. A function that rounds to whole cents in another way, such as half to even, still works. `roundToTwoDecimals` is deprecated: it is no valid `roundMoney` any more and will be removed in a later version.

- **Orders record what was paid: `amountPaid`, `amountRefunded` and `amountDue`.** Three number fields in cents, and the value `partially_paid` in the options of `paymentStatus`. The plugin sets the amounts. Writes through REST, GraphQL and the admin panel leave them out, and `amountDue` (`total − amountPaid + amountRefunded`) is computed on every save. `amountDue` is stored, so you can query it: `where: { amountDue: { greater_than: 0 } }`. See [The payment ledger](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/collections.md#the-payment-ledger).
  - Who has to act: every host on Postgres or SQLite. Create and run a migration (`payload migrate:create order_ledger`, `payload migrate`). The orders table gets the columns `amount_paid`, `amount_refunded` and `amount_due` (with an index), and on Postgres the enum `enum_orders_payment_status` gets the value `partially_paid`. On MongoDB nothing changes in the schema.
  - Without the `./billing` entry, the amounts follow `paymentStatus` (`paid` is the total paid, `refunded` the total paid and refunded). If you use `partially_paid`, write `amountPaid` yourself with the Local API. If you mark orders paid with `claimUpdate`, as in the outline of [Connecting payments](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/payments.md#the-payment-ledger), run an update without data after it to fill the ledger.

- **Fill the ledger of existing orders with `backfillOrderLedger`.** Every host with orders from an earlier version runs it once, after the migration above and after `convertMoneyToCents` when you convert too, because it reads the totals in cents. With the `./billing` entry it sums each order's billing payments and refunds. Without it, the amounts follow `paymentStatus`. It writes only orders whose amounts differ, through the database adapter (no hooks, `updatedAt` stays), so a second run writes nothing. Run it in a migration of its own after the schema migration, or after `convertMoneyToCents` in the migration of step 5 above:

  ```typescript
  import type { MigrateDownArgs, MigrateUpArgs } from '@payloadcms/db-postgres'

  import { backfillOrderLedger } from '@xtr-dev/payload-ecommerce'

  export async function up({ payload, req }: MigrateUpArgs): Promise<void> {
    const { updated } = await backfillOrderLedger(payload, { req })
    payload.logger.info(`Filled the payment ledger of ${updated} orders`)
  }

  export async function down(_args: MigrateDownArgs): Promise<void> {}
  ```

  Without migrations, call `await backfillOrderLedger(payload)` once from a script. Until it runs, an order's next write through Payload fills its ledger from `paymentStatus` on a host without `./billing`, and with `./billing` the next status change of one of its payments does.

- **`./billing` accepts an order paid in several payments.** A payment for an order may be for any whole number of cents above 0, up to what the order has left to pay: its `total`, less what its payments paid net of refunds. A larger amount is refused with a 400 error that gives the amounts. Payments and orders are both in cents, so create the payment with `amount: order.amountDue` (the `total` for a new order), without `* 100`. A single payment for the whole total works as before. For a correction by hand, write the payment with `context: { ecommerceBillingSkipOrderSync: true }` (the exported `SKIP_ORDER_SYNC`), which also leaves the order alone.
  - Retries and the new `reservePendingPayments` option (default `false`). By default an open (`pending` or `processing`) payment holds nothing, so a customer who abandoned a payment page can start a new payment for the whole total. Two open payments of one order can then both succeed. The order's `amountDue` goes below 0, the entry does not refund the excess, and you refund it yourself. Find such orders with `where: { amountDue: { less_than: 0 } }`. See [Open payments and retries](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md#open-payments-and-retries).
  - With `ecommerceBilling({ reservePendingPayments: true })`, an open payment holds its amount, and the entry locks the order's row while it checks a new payment, so the payments of an order never add up to more than its total. A checkout that starts a second payment for the whole total while the first one is still open is then refused. Pick one of these:
    - Send the customer to the open payment's `checkoutUrl` again.
    - Cancel the open payment first, with `context: { [SKIP_ORDER_SYNC]: true }` so that the order stays `pending`, and then create the new payment.
    - Let billing expire the open payment, with billing's `pendingPaymentExpiry` option in the billing versions that have it. An expired payment is cancelled, which cancels an order that has nothing paid and no other open payment.
  - A payment above 0 and below what is left makes the order `paymentStatus: partially_paid`, and it stays `pending`. It becomes `processing` and `paid` when its payments reach the total, and your order hooks see that change once per order. Code that reads `paymentStatus` has to expect the new value.
  - A payment that fails or is cancelled cancels a `pending` order only when nothing is paid and no other payment of the order is open. A second payment that fails for an order with a first open payment no longer cancels it.
  - A cancel of a `partially_paid` order refunds what was paid, as for a late payment.

- **The refund endpoint of `./billing` takes an amount, and stops at a payment it cannot refund.** `POST /api/orders/:id/refund` refunds everything paid net of refunds without a body, and `amount` cents of it with `{ "amount": 2500 }`, newest payment first. The same is available from code as `refundOrder(payload, { orderId, amount, idempotencyKey })`. The answer's `order` also has `amountPaid`, `amountRefunded` and `amountDue`. When billing refuses a payment's refund (a Stripe payment) or a refund fails, the endpoint stops there and answers `400` with what was refunded, where it used to go on with the order's other payments. See [Refund an order](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/billing.md#refund-an-order).

- `convertMoneyToCents`, `backfillOrderLedger` and the types `ConvertMoneyToCentsOptions`, `ConvertMoneyToCentsResult`, `BackfillOrderLedgerOptions` and `BackfillOrderLedgerResult` are new exports. `./billing` exports `refundOrder` and the types `RefundOrderArgs`, `RefundOrderResult` and `OrderRefund`.

## 0.14.0

- **Postgres: the enum of the product `status` field has a new name.** It was `enum_products_status`. It is now `enum_products_product_status`. With versions on products, the enum of the versions table changes from `enum__products_v_version_status` to `enum__products_v_version_product_status`. A renamed products collection uses its own table name in place of `products`.

  The old name is the one Payload gives the enum of the `_status` column when drafts are on. With drafts on products, both fields shared one enum on Postgres, and every product save failed with `invalid input value for enum enum_products_status`. Products with drafts now work on Postgres.
  - Who has to act: hosts on Postgres. SQLite and MongoDB need nothing.
  - What to do: rename the enum in a migration. Run `payload migrate:create` in a terminal. Drizzle asks whether `enum_products_product_status` is created or renamed. Choose the rename from `enum_products_status`, and the same for the versions enum. For the `down` function of the migration, Drizzle then asks the reverse question, whether `enum_products_status` is created or renamed from `enum_products_product_status`: choose the rename there too. Then run `payload migrate`.

    Do not choose "create enum". That drops the old enum, and the column with it.
  - The prompt needs a terminal. A migration that is written without one, for example in CI, stops at the question. Create the migration on a developer machine and commit it.
  - With `push` (the default in development), Payload asks the same question at startup.
  - On a database without migrations and without `push`, rename the types yourself:

    ```sql
    ALTER TYPE "public"."enum_products_status" RENAME TO "enum_products_product_status";
    -- Only with versions on products:
    ALTER TYPE "public"."enum__products_v_version_status" RENAME TO "enum__products_v_version_product_status";
    ```

## 0.12.0

- **A percentage coupon with a `value` above 100 is refused.** Creating one, or saving an existing one, now fails with a validation error on `value`. Such a coupon took off the whole subtotal.
  - What to do: look for stored coupons with `type` `percentage` and `value` above 100, and correct them. Until then, any update of such a coupon is refused, also one from your own code.

## 0.11.0

- **New, optional: the `@xtr-dev/payload-ecommerce/billing` entry** connects the shop to `@xtr-dev/payload-billing`. Nothing changes for a host that does not import it. See [Payments and refunds with payload-billing](docs/billing.md).
  - The package now lists `@xtr-dev/payload-billing` (`>=0.16.0 <0.18.0`), `@payloadcms/ui` and `react` as optional peer dependencies. They are not installed for you. If your project has an older `@xtr-dev/payload-billing`, npm reports a peer dependency conflict (`ERESOLVE`) on install. Upgrade billing to 0.16 or later, or install with `--legacy-peer-deps` while you stay on the older billing.
  - If you copied the payment sync from the demo or from Kiln into your config and switch to the entry, remove your own hook on the payments collection, or the order is updated twice. Payments then find their order through the `order` field, not through `metadata.orderId`.

## 0.10.0

- **Breaking: Node.js 18 and 20 are no longer supported.** `engines.node` was `^18.20.2 || >=20.9.0` and is now `^22.23.5 || ^24.22.3 || >=26.13.1`: Node.js 22 from 22.23.5, Node.js 24 from 24.22.3, or 26.13.1 and newer.

  It is the range Payload 3.96.0 declares, the version the plugin's tests run on. This affects you if your project runs on Node.js 18 or 20, or on an older release of 22 or 24 (`node --version` shows it).
  - What you see: on a Node.js outside the range, npm prints `npm warn EBADENGINE Unsupported engine` for the package and installs it anyway, and pnpm installs it without a message. With `engine-strict` set, both refuse to install: npm with `EBADENGINE`, pnpm with `ERR_PNPM_UNSUPPORTED_ENGINE`. No code was changed for this, so nothing new fails at run time.
  - What to do: move the project to a Node.js release in the range. If you cannot yet, stay on 0.9.0, the last version that declares the old range.
  - Why: the plugin is developed and tested against Payload 3.96.0, which needs this range itself, and no CI job runs the plugin on Node.js 18 or 20. The old range promised versions that nothing checked.
  - For an older Payload this is stricter than Payload's own requirement. The plugin still accepts `payload` `^3.37.0`, and Payload up to 3.90 declares `^18.20.2 || >=20.9.0` (3.91: `>=20.18.1`; 3.92 and 3.93: `^22.23.4 || >=24.22.1`). A project on such a Payload and on Node.js 20 satisfies Payload but not this package, and gets the engines message above from the plugin alone.

## 0.8.0

- **Breaking: `createDeleteExpiredCartsTask` is no longer exported.** It built the jobs task that deletes expired carts, for a host that added the task to `jobs.tasks` itself. Set the plugin option `cartCleanupTask` instead, which registers the same task under the same slug (`ecommerce-delete-expired-carts`, exported as `DELETE_EXPIRED_CARTS_TASK_SLUG`):

  ```ts
  // Before
  jobs: { tasks: [createDeleteExpiredCartsTask('carts', [{ cron: '0 3 * * *', queue: 'nightly' }])] }

  // After
  payloadEcommerce({ cartCleanupTask: { schedule: [{ cron: '0 3 * * *', queue: 'nightly' }] } })
  ```

  - Without a schedule, the option is `cartCleanupTask: true`. The plugin uses the carts slug it was configured with, so a renamed carts collection needs no argument.
  - Remove the task from your own `jobs.tasks` when you set the option. Jobs that are already queued for the task still run, because its slug is the same.
  - To keep a task of your own, with another slug or with more work in its handler, call `deleteExpiredCarts(req.payload, { req })` from that handler. It is the function the plugin's task calls.
  - With `disabled: true` the option registers no task. If you added the task by hand for that reason, write your own task that calls `deleteExpiredCarts`.
  - If you did not import `createDeleteExpiredCartsTask`, nothing changes. `deleteExpiredCarts`, `DELETE_EXPIRED_CARTS_TASK_SLUG` and the types `DeleteExpiredCartsOptions` and `CartCleanupSchedule` are still exported.

## 0.7.0

- **Breaking: run a migration before this version serves requests. Products have a `descriptionText` field**, which is a new column (`description_text` on the `products` table) on Postgres and SQLite. If you manage the schema with migrations, create and run one (`payload migrate:create`, `payload migrate`).

  Without the column Payload still starts, and then every read and write of a product fails with the database's error (`no such column: description_text` on SQLite, `column products.description_text does not exist` on Postgres). That stops product pages and the products list in the admin panel, and nothing can be added to a cart: `addToCart` refuses every product as `product_unavailable`, because it cannot read the product.

  With `push` (the default in development) the column is added at startup. MongoDB needs nothing. Run `payload generate:types` as well.
  - On a database that is managed without migrations and without `push`, add the column yourself, with your table name when you renamed the products collection. SQLite: ``ALTER TABLE `products` ADD `description_text` text;``. Postgres: `ALTER TABLE "products" ADD COLUMN "description_text" varchar;`.
  - If you turned versions on for products, the versions table needs the column too. SQLite: ``ALTER TABLE `_products_v` ADD `version_description_text` text;``. Postgres: `ALTER TABLE "_products_v" ADD COLUMN "version_description_text" varchar;`. If you made `description` localized, the column is not on those two tables but on `products_locales` (and `_products_v_locales`, as `version_description_text`).

    A generated migration covers all of these.
  - The field holds the text of the product's `description` without its rich text structure. The products collection writes it on every save. A value that a request sends for it is replaced.

    It is hidden in the admin panel and present in the product documents that REST, GraphQL and the Local API return. If you added a field named `descriptionText` to products yourself, rename yours before you upgrade: Payload refuses two fields with one name.
  - **`getProducts({ search })` searches the description through this field, the same way on every database.** What changes per database:
    - SQLite: until 0.6.1 the search matched the stored JSON of the description, so `paragraph`, `children` or part of a link's URL found every product with a description. Those no longer match. Text that runs across a change of formatting ("solid **oak** top") now matches as one run.
    - Postgres: until 0.6.1 the description was not searched. It is now.
    - MongoDB: until 0.6.1 a description written with the Lexical editor was never matched. It is now.
  - **Products saved before the upgrade have no copy yet.** They are found by their title and SKU as before, and not by their description, on SQLite too, where they were found by it until 0.6.1. A product gets the copy the next time it is saved. To fill it for all products, run this once after the migration, from a script or at the end of the migration itself:

    ```ts
    import { backfillProductDescriptionText } from '@xtr-dev/payload-ecommerce'

    const { checked, updated } = await backfillProductDescriptionText(payload)
    ```

    It reads every product in batches of 100 and writes those whose copy differs from the text of their description, straight to the database. None of your hooks run and no version is created.

    `updatedAt` keeps its value on Payload 3.94; Payload 3.37 stamps every write, so there `updatedAt` becomes the time of the run. A second run writes nothing. See [Filling `descriptionText` for existing products](docs/helpers.md#filling-descriptiontext-for-existing-products).
  - With `disabled: true` the hook that writes the field does not run. `getProducts({ search })` still searches the field, so descriptions saved in that state are not found.
  - `backfillProductDescriptionText`, `PRODUCT_DESCRIPTION_TEXT_FIELD` and the type `BackfillProductDescriptionTextOptions` are new exports.
  - The demo's product list searches the title and `descriptionText`, where it searched the title.
- **Breaking: a cart or order line for a product that has variants has to name one of them.** Until 0.6.1 a line without a variant was accepted for such a product, priced at the product's `price` and taken from the product's stock, while no variant's stock changed. It is now refused with an `OrderRejectedError` whose rejection is `{ type: 'line', reason: 'variant_required', product, variantChoices }`. A product without variants is ordered as before.
  - It is refused by `addToCart`, by a save of the carts collection that adds such a line (Local API, REST, GraphQL, the admin panel), by `createOrderFromCart`, and by a direct create of an order. `variantChoices` lists the product's variants as `{ name, price, available, maxQuantity }`, the shape of a cart line's `variant`, so a route can send them to the storefront to ask for a choice.
  - To keep the old behaviour, set the plugin option `allowLinesWithoutVariant: true`. It applies to the whole shop, there is no setting per product, and it changes no schema.
  - TypeScript: `LineOrderRejection['reason']` and `CartLineAvailability` each have the new value `'variant_required'`. A `switch` over either that has to be exhaustive needs a case for it.
  - Carts stored before the upgrade keep such a line. Nothing removes it. The cart helpers return it with `availability: 'variant_required'`, `unitPrice` 0, `total` 0, `maxQuantity` 0 and the product's variants as `variantChoices`, and it adds nothing to the cart's `subtotal`.

    The other lines of the cart can still be changed. The line itself can be removed (`removeFromCart`, or `updateCartItem` with quantity 0) but not given another quantity, and `createOrderFromCart` refuses the cart until it is gone.

    Show it on your cart page the way you show an `unavailable` line, with the choices: add the chosen variant with `addToCart`, then remove the line.
  - To find the stored carts that hold such a line, run this once with the Local API (use your own slugs if you renamed the collections):

    ```ts
    const products = await payload.find({
      collection: 'products',
      depth: 0,
      pagination: false,
      where: { 'variants.name': { exists: true } },
    })
    const productIds = products.docs.map((product) => product.id)
    const carts = await payload.find({
      collection: 'carts',
      depth: 0,
      pagination: false,
      where: { 'items.product': { in: productIds } },
    })
    const affected = carts.docs.filter((cart) =>
      (cart.items ?? []).some(
        (line) => !line.variant && productIds.some((id) => String(id) === String(line.product)),
      ),
    )
    ```

    The list includes expired carts, which the helpers ignore. Leave the carts as they are and let the customer choose, or remove the lines yourself with `removeFromCart`.
  - Existing orders are not checked again. An order that holds such a line can still be updated, cancelled and refunded, and its stock goes back to the product's number, where it came from.
  - `product.available` and `product.maxQuantity` on a cart line still describe the product's own stock. They do not say that the product can be ordered without a variant.
  - With `disabled: true` the carts and orders collections check nothing, as before. `createOrderFromCart` does refuse the line in that state.
  - The demo's cart route no longer has a check of its own. It answers 400 with `{ error, rejection }`, where it answered `{ error, code: 'variant_required', variants }`.

## 0.6.1

- **Generated order numbers end in six random digits, not three**: `ORD-1797001548698-790412` where it was `ORD-1797001548698-790`. Two servers that write an order in the same millisecond now draw the same number once in a million times, where it was once in a thousand.

  The change matters for a direct create (`payload.create`, REST, GraphQL, the admin panel), which fails on such a collision. `createOrderFromCart` already wrote its order again.

  Change code that checks or parses a generated number by its length or with a pattern like `/^ORD-\d{13}-\d{3}$/`. Stored orders keep their numbers, an `orderNumber` you pass yourself is stored as given, and the column needs no migration.
- **On MongoDB with a replica set, `createOrderFromCart` repeats an order that met a write conflict.** Simultaneous orders for one product, or two servers generating the same order number, made the call fail with MongoDB's transient write conflict (`code` 112, error label `TransientTransactionError`), and you had to call it again.

  `createOrderFromCart` now writes the order again itself, after a wait of some tens of milliseconds, up to five times in all. Code that repeats the call can stay, because the error is still thrown in these cases:

  - after five conflicts in a row
  - for a call inside a transaction of your own (`getEcommerce(payload, { req })`)
  - for a direct create

  The `beforeCreateOrder` option, `calculateTax` and the `beforeValidate` and `beforeChange` hooks you added to the orders collection run once for every attempt, as they already did for an order number that was in use.

  SQLite and Postgres are not affected. See [MongoDB write conflicts](docs/database.md#mongodb-write-conflicts).

## 0.6.0

- **Run a migration before this version serves requests: cart lines have a `title` field**, which is a new column (`title` on the `carts_items` table) on Postgres and SQLite. If you manage the schema with migrations, create and run one (`payload migrate:create`, `payload migrate`).

  Without the column Payload still starts, and then every read and write of a cart fails with the database's error (`no such column: title` on SQLite, `column carts_items.title does not exist` on Postgres): `getCart`, also for a visitor who has no cart, `addToCart`, `createOrderFromCart` and the carts list in the admin panel. A site whose layout reads the cart answers 500 on every page. Products and orders are not affected.

  With `push` (the default in development) the column is added at startup. MongoDB needs nothing. Run `payload generate:types` as well.
  - On a database that is managed without migrations and without `push`, add the column yourself, with your table name when you renamed the carts collection (`<slug>_items`). SQLite: `ALTER TABLE carts_items ADD COLUMN title text;`. Postgres: `ALTER TABLE "carts_items" ADD COLUMN "title" varchar;`.
  - The carts collection fills the field in on every save of a cart: the product's title while the product is `active`. Once the product is archived, set back to draft or deleted, the line keeps the title it has.
  - A line whose product is no longer for sale was `product: { id, available: false }` in the cart the helpers return, and is now `product: { id, title, available: false, maxQuantity: 0 }`, so a cart page can name the item it asks the customer to remove. The title is the stored one, not the product's current title. A line whose product is for sale shows the product's own title, as before.
  - A line that was saved before the upgrade has no stored title. It gets one the next time its cart is saved while the product is for sale (any `addToCart`, `updateCartItem` or `removeFromCart` on that cart). A line whose product is already not for sale stays without a title.
  - A `title` that a request writes into a cart line is replaced, for customers and admins alike, so a line cannot be given a made-up name. If you added a field named `title` to the cart's `items` yourself, rename yours before you upgrade: Payload refuses two fields with one name.
  - With `disabled: true` the hook that writes the title does not run, so lines get no title.
- **Cart lines say how many can be ordered.** Every line of the cart the cart helpers return has a `maxQuantity`, and so have its `product` and its `variant`: the most the customer can order now, for the upper limit of a quantity selector and for "Only 3 left".

  It is never more than the new plugin option `maxQuantityCap` (default `10`), so the stock of a product is told only when it is below that number. What you notice:
  - The default cart result has more fields. A test that compares a whole cart with `toEqual` has to add them. Code that needed `{ fullDocument: true }` only to read the stock for a quantity selector can use the default result again.
  - A customer can now read from the cart how many are left of a product with less than 10 in stock. Until now the cart only said whether the line's own quantity was in stock. Pass `maxQuantityCap: false` to leave the fields out, or a lower number to tell less.
  - It is not a purchase limit: quantities above the cap are accepted as before, and `addToCart` still checks no stock.
  - A wrong `maxQuantityCap` (`0`, a negative number, `Infinity`, a fraction without `allowFractionalQuantities`, text) throws when the config is built.
  - See [How many can be ordered](docs/helpers.md#how-many-can-be-ordered).
- **`isSameCartLine` takes a line of the default cart result.** `isSameCartLine(line, productId, 'Large')` now also works when `line.variant` is `{ name, ... }`. A line of a cart document works as before.
- **Order results have a `couponCode`**: the code of the order's coupon, so an order page no longer has to read the coupons collection. It is absent on an order without a coupon. A helper call that returns an order with a coupon makes one more read, of the coupons. If you added a `couponCode` field of your own to the orders collection, its stored value is what you get.
- `DEFAULT_MAX_QUANTITY_CAP` and the types `StoredCartLine` and `CartViewLineIdentity` are new exports.

## 0.5.0

- **The cart helpers and `validateCoupon` return customer-safe results, not documents.** Until 0.4.0 `addToCart`, `getCart`, `updateCartItem`, `removeFromCart` and `clearCart` returned the cart document with its relationships populated (the `sessionId`, the whole user document, whole products with their stock numbers), and `validateCoupon` and `applyCoupon` returned the whole coupon document as `coupon`, with its usage count and limits. A route that answered a browser with one of these sent all of that along.

  They now return fields picked by name. What to change:
  - A cart is a `CartView`: `{ id, items, subtotal }`. Code that read `cart.sessionId`, `cart.user`, `cart.expiresAt` or a field you added to the carts collection gets `undefined`.
  - A line is `{ id, product, variant?, quantity, unitPrice, total, availability }`. `line.variant` was the variant's name and is now `{ name, price, available }`, or absent: replace `line.variant` with `line.variant?.name` where you pass it on to `updateCartItem`, `removeFromCart` or `isSameCartLine`.
  - `line.product` is `{ id, title, slug, price, image, categories, available }`. `image` is the product's first picture, where `product.images` was all of them, and `categories` holds ids. `product.inventory`, `product.variants`, `product.sku`, `product.description` and fields you added to the products collection are gone. A line whose product is no longer `active`, or was deleted, has `product: { id, available: false }`, a `unitPrice` and `total` of 0 and the `availability` `unavailable`.
  - `cart.subtotal` is now the sum of the lines at the products' current prices, without the lines that are `unavailable`. It was the amount stored at the cart's last save.
  - `validateCoupon` returns a `CouponPreview`: `{ valid, code, type, value, discount, freeShipping }`, or `{ valid: false, code, reason, error, discount, freeShipping, minPurchase? }`. There is no `coupon` on it. Replace `result.coupon.code` with `result.code`. If you passed `result.coupon.id` to `createOrderFromCart` as `orderData.coupon`, pass `orderData.couponCode: result.code` instead.
  - To get the documents as before, pass `{ fullDocument: true }` as the last argument: `addToCart(params, { fullDocument: true })`, `getCart(userId, sessionId, { fullDocument: true })`, `updateCartItem(params, { fullDocument: true })`, `removeFromCart(params, { fullDocument: true })`, `clearCart(cartId, owner, { fullDocument: true })`, `validateCoupon(params, { fullDocument: true })` and `applyCoupon(code, cartTotal, userId, productIds, categoryIds, { fullDocument: true })`.

    Only the boolean `true` counts. Do not copy it from a request, and pick the fields you send to a browser from what you get.
  - If you reduced a cart or a coupon result to a few fields before answering a browser, as earlier READMEs told you to, you can send the default result as it is.
  - The TypeScript result types changed with it, from your `Cart` type to `CartView` and from `ApplyCouponResult<Coupon>` to `CouponPreview`, so reads of fields that are gone fail to compile. `Awaited<ReturnType<typeof ecommerce.cart.getCart>>` is the default result.
  - Every cart helper call makes one more read, of the products in the cart. `createOrderFromCart`, `findCouponByCode`, `incrementCouponUsage`, `decrementCouponUsage` and the product helpers are unchanged.
  - See [What the cart helpers return](docs/helpers.md#what-the-cart-helpers-return) and [Previewing a coupon](docs/helpers.md#previewing-a-coupon).
- **Quantities have to be whole numbers.** Until 0.4.0 a cart or order line could have any quantity of at least 1, so an order for 1.5 units was created and took 1.5 units of stock. Now a quantity that is not a whole number of at least 1 is refused with an `OrderRejectedError` whose rejection is `{ type: 'line', reason: 'invalid_quantity', product, variant?, quantity? }` (status 400). What you notice:
  - `addToCart`, `updateCartItem`, a cart or an order saved through the Local API, REST, GraphQL or the admin panel, and `createOrderFromCart` all refuse a fraction, `NaN`, `Infinity` and text that is not a whole number. `updateCartItem` still removes the line for 0 or less.
  - `addToCart` with a quantity below 1 used to fail with Payload's `ValidationError` for the field's minimum. It now fails with the `OrderRejectedError` above, before a cart is read or created.
  - `reduceInventory` and `restoreInventory` throw for such a quantity. `checkInventory` does not check it.
  - `LineOrderRejection` has the new reason `invalid_quantity` and the optional field `quantity`, so TypeScript code that handles every reason has to handle it.
  - A cart that already holds a fraction keeps its lines and can still be changed. Adding to that line is refused while the sum is not a whole number.

    `createOrderFromCart` rejects the cart with `invalid_quantity` until the line is set to a whole number with `updateCartItem` or removed. Existing orders with a fraction can be updated, cancelled and refunded as before.
  - To keep selling fractions, by weight or length for example, pass `allowFractionalQuantities: true` to the plugin. A quantity is then a number above 0 with at most six decimals. Until 0.4.0 a quantity below 1 was refused and one with more decimals accepted, so this is not exactly the old rule. See [Quantities](docs/quantities.md).
  - If you added the carts hook from the earlier README that refused fractions, you can remove it. It does no harm if it stays.
- **A variant's own stock number always counts.** Until 0.4.0 a variant's `inventory` was ignored unless the product had `inventory.trackQuantity` on, so an order for 5 of a variant with a stock of 1 was accepted. Now a variant that has a number is checked against it and reduced by every order, and gets the units back when the order is cancelled or refunded, whatever `trackQuantity` says. What you notice:
  - On a product with `trackQuantity` off, a variant whose `inventory` is filled in can no longer be ordered beyond that number, and a variant with `0` is sold out. Before you upgrade, go through the products that have `trackQuantity` off and look at the `inventory` of their variants.
  - To get the old behaviour for a variant, empty its `inventory` field (save it as `null`). A variant without a number follows the product: unlimited when `trackQuantity` is off, the product's `inventory.quantity` when it is on. There is no option that restores the old rule for the whole shop.
  - Products with `trackQuantity` on are unchanged, and so are lines without a variant.
  - `checkInventory`, `reduceInventory` and `restoreInventory` follow the same rule: for such a variant they now report and move its number, where they reported `Infinity` and did nothing.
  - An order placed before the upgrade took nothing from such a variant. When an order from before the upgrade also has a line that did take stock and is cancelled or refunded after the upgrade, the release adds the variant line's units to the variant's number although they were never taken. Correct that number by hand, or cancel such orders before you upgrade.
  - The demo's product page shows a variant with a number of 0 as out of stock on a product that does not track its quantity.
- **Drafts on the carts or orders collection stop Payload from starting.** The plugin now requires `@xtr-dev/payload-tx` `^0.2.0`, whose `claimUpdate` refuses a collection with `versions.drafts`. Until 0.4.0 drafts on carts gave a warning at startup and drafts on orders gave nothing, while the checkout claim and the release of a cancelled order did not hold on such a collection.

  Now a config that turns drafts on for one of the two throws an error that names the collection, while the config is built and again when Payload initializes.

  Remove `versions.drafts` from that collection; `versions` without drafts is accepted. With `disabled: true` only the carts collection is checked. See [Collections with drafts](docs/database.md#collections-with-drafts).
- A line total with a fractional quantity (only possible with `allowFractionalQuantities`) rounds half of the smallest unit up: 0.5 at 19.99 is 10.00. Totals of whole quantities are computed as before.
- `calculateLineTotal`, `isValidQuantity` and `QUANTITY_DECIMALS` are new exports.
- **`getProducts` and `getProduct` return `active` products only, unless you pass `allowAnyStatus: true`.** Until 0.4.0, `getProducts({ status: 'draft' })` returned drafts and `getProduct(id)` returned a product of any status, both with the helpers' default full access. A route that passed a `status` from its query string, or an id from its URL, showed visitors products that were not for sale. What to change:
  - `getProducts({ status: 'draft' })` and `getProducts({ status: 'archived' })` now throw an error that names the option. Add `allowAnyStatus: true` where server code is meant to list those products.
  - `getProduct(id)` throws Payload's `NotFound` for a draft or an archived product, the same error as for an id no product has. Pass `getProduct(id, { allowAnyStatus: true })` where you need them, for example to show the product of an old order line.
  - Only the boolean `true` counts, so the option cannot be switched on from a query string. Do not copy it from a request.
  - `getProducts()` without a `status`, and with `status: 'active'`, is unchanged. The inventory helpers (`checkInventory`, `reduceInventory`, `restoreInventory`) are unchanged and work on a product of any status.
- **`createOrderFromCart` no longer fails on an order number that is in use.** A generated number (`ORD-<timestamp>-<3 random digits>`) could be the number of another order created in the same millisecond, and the create then failed with a `ValidationError` on `orderNumber`. Now one server never generates the same number twice, a number that a stored order has is replaced before the write, and `createOrderFromCart` writes its order again with a new number when the unique index still refuses it.

  Code that caught this error to repeat the checkout can stop doing so. A direct `payload.create` can still get the error when two servers generate the same number at the same moment, and on MongoDB with a replica set that case is the transient write conflict you already repeat the call for. Creating an order costs one more indexed read.

  See [Order numbers](docs/collections.md#order-numbers).
- **Row ids that come from another document are replaced when an order or a cart is saved.** Until 0.4.0, creating an order with `items` read from another order, or saving a cart with the lines of another cart, failed on Postgres and SQLite with the database's duplicate key error for `orders_items.id` or `carts_items.id`. On SQLite without transactions the order was left behind without its lines. On MongoDB the save succeeded and both documents had the same row ids. Now those rows get new ids.

  If you pass row ids of your own choosing when you create an order or a cart, they are no longer stored: read the ids from the saved document.
- **With `disabled: true`, `createOrderFromCart` stores the order.** It failed with a validation error on `total`. It now passes the total of the amounts it was given. Nothing else changes in that state: no order number, access token, coupon check or stock change.
- The demo in `dev/` answers the browser with the cart helpers' default results and no longer deletes the cart after checkout. This is not part of the published package.

## 0.4.0

- **Carts have a `checkoutClaimedAt` field**, which is a new column (`checkout_claimed_at`) on Postgres and SQLite. If you manage the schema with migrations, create and run one (`payload migrate:create`, `payload migrate`) before the new version serves requests: without the column every read and write of a cart fails with the database's error, and a site whose layout reads the cart, for a cart count in the header for example, answers 500 on every page.

  With `push` (the default in development) the column is added at startup. MongoDB needs nothing.

  On a database that is managed without migrations and without `push`, add the column yourself, with your table name when you renamed the carts collection. SQLite: `ALTER TABLE carts ADD COLUMN checkout_claimed_at text;`. Postgres: `ALTER TABLE "carts" ADD COLUMN "checkout_claimed_at" timestamp(3) with time zone;`. Run `payload generate:types` as well. Existing carts need no change.
- **`createOrderFromCart` claims the cart, so a second call for the same cart creates no second order.** Until 0.3.2 two simultaneous calls each created an order and each took stock. Now the second call throws an `OrderRejectedError` with `{ type: 'cart', reason: 'checkout_in_progress' }`, or `{ type: 'cart', reason: 'already_ordered' }` once the first call has made the order. What to check:
  - A call for a cart that was ordered less than 15 minutes ago and has no new lines throws `already_ordered`. Until 0.3.2 it threw the plain error `Cart is empty or not found`.
  - `OrderRejection` has this fifth kind, so TypeScript code that handles every kind has to handle `cart`. In a checkout route, answer both reasons like a repeated request, for example with status 409.
  - If you added your own guard against double submits, such as the `checkout-locks` collection of an earlier README, you can remove it. It does no harm if it stays.
  - `addToCart`, `updateCartItem`, `removeFromCart` and other saves of a cart's lines throw the same error with `checkout_in_progress` while an order is being made from that cart.
  - A checkout that stops between the claim and the order (the process dies) holds its cart for 15 minutes.
  - See [Double submits and a failed cart update](docs/helpers.md#double-submits-and-a-failed-cart-update).
- **`createOrderFromCart` returns the order when emptying the cart fails afterwards.** Until 0.3.2 it threw the error of the cart update, and the caller never received the order that existed. The failure is now logged with `payload.logger.error`, and the cart keeps its lines until you empty it with `clearCart`. Inside a transaction of your own `req` the error is still thrown, because Payload rolls that transaction back and the order with it.
- **A cart line for a product that does not exist is refused** with `{ type: 'line', reason: 'product_unavailable' }`. Until 0.3.2 `addToCart` with such an id failed with a database error on Postgres and SQLite and the cart lost its lines, and on MongoDB the line was stored. `createOrderFromCart` rejects a cart whose product was deleted with the same reason instead of the plain error `Product not found: <id>`.
- The plugin depends on [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), which your package manager installs with it.
- When Payload starts on a database without transactions (SQLite by default, MongoDB without a replica set in the connection URL), the plugin logs one warning. Set `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true` if you run that way on purpose. See [Database support](docs/database.md).
- **A cart or order line with a variant name the product does not have is refused.** Until 0.3.2 such a line was priced at the product's price and took the product's stock. The name has to match a variant's `name` exactly, and a product without variants accepts no variant name. A line without a variant is still accepted. See [Lines that are refused](docs/order-rejections.md#lines-that-are-refused).
- **A product that is not `active` cannot be added to a cart**, and `createOrderFromCart` refuses a cart that holds one. Carts stored before the upgrade keep their lines and can still be changed; the refusal comes at checkout. Creating an order directly (Local API, admin panel) does not check the status.
- **`createOrderFromCart` rejects an `orderData.subtotal` that is not the subtotal of the cart's lines.** Until 0.3.2 the value replaced the computed subtotal and was charged. Now the lines are priced from the products, both amounts are rounded with `roundMoney`, and a difference throws an `OrderRejectedError` with `{ type: 'amount', reason: 'subtotal_mismatch', expected, received }`, reported on `subtotal`.

  The usual cause is passing `cart.subtotal`, which is out of date when a price changed after the cart was last saved. Remove `subtotal` from `orderData`. The stored subtotal is always the computed one.

  `OrderRejection` has this fourth kind, so TypeScript code that treats every rejection that is not `stock` or `line` as a coupon rejection has to handle `amount`.
- **A `discount` larger than the subtotal is lowered to the subtotal**, on orders made with `createOrderFromCart` and on orders created or updated through the Local API, REST or the admin panel. Until 0.3.2 it was stored as given and took the order's tax and shipping off the total as well. A coupon's discount was already bounded this way. A negative discount is refused as before.
- `orderData.tax`, `shipping`, `status` and `paymentStatus` are still stored as your server code passes them. They must never be copied from a request. See [Security](docs/security.md).
- **The order helpers return customer-facing fields only.** `createOrderFromCart`, `getOrder`, `getOrderByToken`, `getUserOrders` and `updateOrderStatus` returned the order with its relationships populated two levels deep: the whole user document, the whole coupon document and whole products with their stock. They now return an `OrderResult`:
  - `order.user` and `order.coupon` are ids. Code that read `order.user.email` or `order.coupon.code` has to load that document, or use `order.customerEmail`.
  - `order.items[].product` is `{ id, title, slug, sku, images }`, and each image is `{ id, url, thumbnailURL, filename, mimeType, width, height, alt, sizes }`. Code that read `product.price`, `product.variants` or `product.inventory` from an order has to load the product. The price the customer paid is `items[].price`.
  - The TypeScript result type changed with it, from your `Order` type to `OrderResult<Order>`, so these reads fail to compile.

  To get the documents as before, read the order yourself in server code and keep the result on the server:

  ```typescript
  const order = await payload.findByID({ collection: 'orders', id: orderId, depth: 2 })
  ```

- `updateCartItem`, `removeFromCart`, `clearCart` and `createOrderFromCart` take an optional `owner` (`{ userId }` or `{ sessionId }`) and refuse a cart that belongs to someone else. Nothing changes when it is not passed.
- **`addToCart` and other cart writes can throw `OrderRejectedError`**, and `OrderRejection` has a third kind, `{ type: 'line', reason: 'unknown_variant' | 'product_unavailable' }`. TypeScript code that treats every rejection that is not `stock` as a coupon rejection stops compiling until it handles `line`.

## 0.3.0

- **`createOrderFromCart` reads the order's fields from `orderData` only.** 0.2.0 and earlier also read `shippingAddress`, `billingAddress`, `paymentMethod` and `notes` next to `cartId`. Move them into `orderData`. A call without `orderData.shippingAddress` throws `Shipping address is required: pass it as orderData.shippingAddress`.
- **A coupon with status `expired` is refused with `Coupon has expired`.** 0.2.0 said `Coupon is not active`. Match on `reason` (`expired`) instead of the text.
- **Orders have an `accessToken` field**, which is a new column on Postgres and SQLite. Orders created before the upgrade have no token and are never returned by `getOrderByToken`. An update through the Local API cannot set the field, so to give old orders a token, write it through the database adapter, which runs no hooks:

  ```typescript
  import { randomBytes } from 'crypto'

  const { docs } = await payload.find({ collection: 'orders', depth: 0, pagination: false })

  for (const order of docs) {
    if (!order.accessToken) {
      await payload.db.updateOne({
        collection: 'orders',
        data: { accessToken: randomBytes(32).toString('base64url') },
        where: { id: { equals: order.id } },
      })
    }
  }
  ```

- An order that is refused for stock or coupon carries its cause as data. See [When an order is rejected](docs/order-rejections.md).

## 0.2.0

- **`useEcommerce` is renamed to `getEcommerce`.** The old name still works and is deprecated. It is not a React hook, and the `use` prefix makes the `react-hooks/rules-of-hooks` lint rule reject calls from server actions and route handlers.
- **The helpers return your generated document types** instead of untyped documents. Code that cast the results may no longer need to, and code that relied on `any` may show type errors. See [Typed results](docs/helpers.md#typed-results).
- **A coupon refusal has a `reason`**, and a coupon with a `customerLimit` is refused for an order without a user (`customer_required`).

## 0.1.0

0.1.0 changed access rules, totals, stock handling, coupons and cart expiry. See the [0.1.0 section of the changelog](CHANGELOG.md).
