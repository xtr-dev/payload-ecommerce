# CLAUDE.md

This file provides guidance to Claude Code when working in the @xtr-dev/payload-ecommerce plugin.

## Project Overview

**@xtr-dev/payload-ecommerce** is a PayloadCMS plugin that provides e-commerce collections (products, orders, carts, categories, coupons) and server helpers. It does not process payments or send emails.

## Tech Stack

- **Framework**: PayloadCMS plugin, peer range `^3.37.0`. The dev environment and lockfile use Payload 3.94.2 / Next 16 / vitest 4; the CI jobs "Test (oldest supported Payload)" and "Test (Postgres, oldest supported Payload)" reinstall 3.37.0 and run the suites, so do not use a Payload API newer than 3.37 without a guard (see the schedule test in `dev/renamed.spec.ts`)
- **Build**: SWC for fast transpilation
- **Package Manager**: pnpm
- **Dependencies**: `@xtr-dev/payload-tx` at runtime (transaction lookup, atomic statements, startup warning). @xtr-dev/payload-billing is an optional peer dependency of the `./billing` entry and a dev dependency of the demo and tests

## Development Commands

```bash
pnpm dev              # Start dev server (Next.js app in dev/)
pnpm build            # Build for production
pnpm typecheck        # tsc --noEmit over src/, then pnpm test:types, pnpm typecheck:dev and pnpm typecheck:specs
pnpm typecheck:dev    # Type-check the demo app in dev/ against the built declarations (dev/tsconfig.typecheck.json; no spec files)
pnpm typecheck:specs  # Type-check dev/*.spec.ts and what they import, without the demo's generated Local API types (dev/tsconfig.specs.json)
pnpm test:types       # Compile dev/type-tests against the built declarations in dist
pnpm lint             # Run ESLint
pnpm knip             # Report unused files, exports and dependencies, for the whole repository and for src/ alone (knip.jsonc)
pnpm test             # Integration tests (vitest run) on SQLite
pnpm test:mongo       # Same tests on a MongoDB replica set (in memory unless DATABASE_URI names one)
pnpm test:postgres    # Same tests on a Postgres server; needs DATABASE_URI (see CONTRIBUTING.md)
pnpm test:pack        # Build, pack and import every published export
pnpm test:coverage    # Integration tests with a coverage report for src/
pnpm dev:generate-types    # Regenerate Payload types
```

## Plugin Architecture

### Entry Point
- `src/index.ts` - Main plugin factory function `payloadEcommerce()`

### Collections Created
- **products** - Catalog with title, slug (generated when empty), price, variants, images and optional stock tracking. `inventory.lowStockThreshold` is only a field; nothing alerts on it. `descriptionText` (`PRODUCT_DESCRIPTION_TEXT_FIELD`) is the text of the rich text `description`, written only by the Products hook and searched by `getProducts`
- **orders** - Items, addresses (shipping: name, address1, city, country required; state/postalCode optional; billing all optional), optional `user`, `customerEmail` for guests, a generated `accessToken` for guest order links, status and payment status fields. The total is always computed (`subtotal − discount + tax + shipping`). Creating an order checks and reduces stock and counts the coupon; moving it to cancelled/refunded puts both back
- **carts** - For a user or guest session, expiring 30 days after the last change. Each line stores the product's `title` (`CART_LINE_TITLE_FIELD`), written only by the Carts hook: the product's title while it is `active`, the stored value afterwards, never the value of the write. `toCartView` shows it for a product that is no longer for sale. Expired carts are ignored by the helpers and removed by `deleteExpiredCarts`
- **categories** - Name, slug (generated when empty) and an optional `parent` relationship (no tree helpers)
- **coupons** - Percentage, fixed and free-shipping codes, validated and applied when an order is created

### Exports
- `.` - Plugin, collections, `getEcommerce(payload)` server helpers and utilities (`calculateOrderTotal`, `deleteExpiredCarts`, `slugify`, `getRelationshipId`, ...)
- `./billing` - `ecommerceBilling()` (`src/billing/index.ts`): optional glue with @xtr-dev/payload-billing (`order` field on payments, payment → order status sync, refund of a late payment after commit, `POST /api/<orders>/:id/refund`). Billing is an optional peer dependency; the main entry must never import it or this directory (`pnpm test:pack` imports `.` without billing installed). It reads `isAdmin` from `config.custom['payload-ecommerce']`. Rules: only admins/host code may set `payments.order` (field access); payment writes by non-admins without `overrideAccess: true` (REST, GraphQL, admin panel; marked in a payments `beforeOperation` hook) never change an order, and their status changes on order-linked payments are refused with 403; the same requests cannot create or change refunds of order-linked payments (403, refunds `beforeChange` hook, first in the list); first line: the entry wraps billing's payments/refunds access (update/delete narrowed to documents without an order for non-admins, refund create refused for order-linked payments; `restrictToUnlinked`), tested per operation in `dev/billing.spec.ts` ("fifth review"); invoices are not consulted; `pending → processing` is a `claimUpdate` on `status = pending` and a lost claim refunds the payment; an orders `afterChange` hook refunds succeeded payments of an order cancelled while not marked paid; the endpoint refunds every paid payment, with a fresh key after a failed refund
- `./billing/client` - `RefundOrderButton` (`src/billing/client.tsx`), the admin sidebar button, referenced from the import map

The main entry has no React code and no endpoints.

### Configuration Options

```typescript
payloadEcommerce({
  collections: {
    products: 'products' | CollectionExtender,
    orders: 'orders' | CollectionExtender,
    categories: 'categories' | CollectionExtender,
    carts: 'carts' | CollectionExtender,
    coupons: 'coupons' | CollectionExtender,
  },
  userCollection: 'users', // relationTo of orders.user and carts.user; owners in the access rules
  mediaCollection: 'media', // relationTo of products.images
  roundMoney: (amount) => number, // default: two decimals
  allowFractionalQuantities: boolean, // default false: quantities are whole numbers >= 1
  allowLinesWithoutVariant: boolean, // default false: a line for a product that has variants must name one
  maxQuantityCap: number | false, // default 10: the highest maxQuantity a cart reports; false leaves it out
  productSearchFields: ['summary'], // default none: extra top-level text/textarea fields of products that getProducts({ search }) looks in
  // Who manages the shop; default: user.role === 'admin' or user.roles includes 'admin'
  isAdmin: ({ req }) => boolean,
  // Registers the 'ecommerce-delete-expired-carts' jobs task; { schedule } lets Payload queue it
  cartCleanupTask: boolean | { schedule: [{ cron, queue }] },
  hooks: {
    beforeCreateOrder: async (order) => order,
    afterCreateOrder: async (order) => {}, // throwing here fails the order
    calculateTax: (orderData) => number,
  },
  disabled: boolean, // keep collections (fields + access), drop the plugin's collection hooks and the task
})
```

Every option is implemented; do not add options that nothing reads.

### Slugs
No collection slug is hardcoded. The collections are factories (`createProducts(slugs)`, ...) in `src/collections/`; `src/index.ts` builds them twice (first to learn the slug a CollectionExtender returns, then with the final slugs in every `relationTo` and hook) and records the result in `config.custom['payload-ecommerce'].slugs`. Helpers read it with `getEcommerceSlugs(payload)` (`src/lib/slugs.ts`). `dev/payload.renamed.config.ts` + `dev/renamed.spec.ts` run the plugin with every slug renamed.

### Access control
`src/lib/access.ts` builds the default `access` of every collection (products/categories: public read, admin write; coupons: admin only; orders: owner read, admin write; carts: owner read/create/update, admin all; guest carts and orders: admin only). The plugin applies it before a CollectionExtender runs. Hooks and internal bookkeeping call the Local API with an explicit `overrideAccess: true`; the `getEcommerce` helpers do too unless the caller passes `{ overrideAccess: false, user | req }`. The dev app's `users` collection has a `role` field for this.

### Where the logic lives
- `src/lib/access.ts` - default access rules, `defaultIsAdmin`, and how helpers pass `overrideAccess`/`req`/`user`
- `src/lib/money.ts` - `roundMoney` (default two decimals; `Math.round` for integer cents), read by hooks and helpers through `getRoundMoney(payload)` and applied to cart subtotal, the line totals and subtotal of `createOrderFromCart`, coupon discount, hook tax and order total
- `src/lib/quantity.ts` - the quantity rule (`isValidQuantity`: a whole number of at least 1, or with `allowFractionalQuantities` a number above 0 with at most `QUANTITY_DECIMALS` decimals), `findQuantityProblem` (the `invalid_quantity` line rejection), `toQuantity` (text from a form) and `roundQuantity`. The rule is applied by the Carts and Orders `beforeChange` hooks to new and changed lines only, by `addToCart`/`updateCartItem`, by `createOrderFromCart` to every line, and by `reduceInventory`/`restoreInventory`. The `quantity` field (`src/collections/quantityField.ts`) only holds a floor, because field validation runs for stored lines too. `calculateLineTotal` in `src/lib/money.ts` is the only place a line total is computed
- `src/lib/ids.ts` - `toDocumentId`: every helper converts incoming ids to the collection's id type (numeric strings on SQL)
- `src/lib/totals.ts` - the only place an order total is computed
- `src/lib/coupons.ts` - coupon rules (`evaluateCoupon`), shared by `validateCoupon` and the Orders hook
- `src/lib/orderRejection.ts` - `OrderRejectedError` (a ValidationError with the cause as `rejection` and `data.rejection`) and `getOrderRejection`; every stock, coupon or line refusal of an order is thrown through it, as is `createOrderFromCart`'s refusal of an `orderData.subtotal` that differs from the priced lines (`type: 'amount'`), and so is a cart line the Carts hook refuses (`findLineProblem` in `src/lib/products.ts`: unknown variant name, no variant for a product that has variants (`variant_required`, with `variantChoices`; off with `allowLinesWithoutVariant`), product not `active`)
- `src/lib/orderAccessToken.ts` - generation and constant-time comparison of `orders.accessToken`. The field has field access `false` for create/read/update, the Orders hook sets it on create and drops it from updates, and `getOrderByToken` (`src/lib/orders.ts`) is the lookup for guests
- `src/lib/orderResult.ts` - `toOrderResults`: what every order helper returns (`OrderResult`). Orders are read at depth 0, `user` and `coupon` stay ids, `couponCode` is added from a read of the order's coupon (the code only; the order stores no code), and each line's product is read with the plugin's own access and reduced to id, title, slug, sku and images. Fields are picked in code, not with `select`/`populate`. Do not return an order from a helper without passing it through this function
- `src/lib/cartView.ts` - `toCartView`: what every cart helper returns by default (`CartView`). The cart is read at depth 0 and the products of its lines are read on behalf of the caller; only an `active` product is shown, any other is `{ id, title, available: false, maxQuantity: 0 }` with the title the cart line stored, never one read from the product. Every field is copied by name, never by spreading a document and deleting from it, so a field a host adds to carts or products cannot appear. Each line, product and variant also has `maxQuantity` (`maxQuantityOf`): the most that can be ordered now, capped at the `maxQuantityCap` option (`resolveMaxQuantityCap`, `getMaxQuantityCap` and `largestOrderableQuantity` in `src/lib/quantity.ts`). A line's number subtracts the other lines of the cart that draw from the same stock number, keyed the way `collectStockDemand` in Orders.ts adds lines up, so it must change together with that function. It is information only: nothing refuses a quantity above the cap. Do not add a field without deciding that every customer may see it A stored line without a variant for a product that has variants is kept and shown with `availability: 'variant_required'`, price 0 and `variantChoices` (`toVariantChoices` in `src/lib/products.ts`)
- `src/lib/resultOptions.ts` - `fullDocument`, the per-call option with which a cart helper returns the cart document and `validateCoupon`/`applyCoupon` an `ApplyCouponResult` with the coupon document. `wantsFullDocument` compares with `=== true`; keep that comparison strict, for the same reason as `allowAnyStatus`. The default coupon result is `toCouponPreview` in `src/lib/coupons.ts`, also built by naming fields. `createOrderFromCart` and the Orders hook read carts and coupons with the Local API and `evaluateCoupon` directly and never go through these results
- `src/lib/atomic.ts` - conditional single-statement stock and coupon-usage updates (SQL via the adapter's `execute`, MongoDB via `$inc`) and the order flag claim, with a non-atomic fallback that logs a one-time warning. The transaction lookup, SQL literals, statement execution (savepoint on Postgres) and `claimUpdate` come from `@xtr-dev/payload-tx`; this file keeps the plugin's field names and null semantics. The plugin's `onInit` calls that library's `warnIfNoTransactions`. `claimUpdate` throws a plain `Error` for a collection with `versions.drafts`; `assertNoDrafts` in `src/index.ts` refuses such a carts or orders collection at config time and in `onInit`, and the two callers only take the fallback for `AtomicUpdateUnavailableError`. With a fractional delta or `allowFractionalQuantities`, `adjustStock` rounds the new stock in the statement (`ROUND`, `$round` in an update pipeline). The "atomic updates" tests in `dev/int.spec.ts` fail when the fallback is taken
- `src/lib/cartCheckout.ts` - the checkout claim on a cart (`carts.checkoutClaimedAt`): `createOrderFromCart` claims the cart with `claimUpdate` before it reads the lines, releases the claim when no order is made, and leaves the moment of the order in the field when one is. The Carts hook refuses line changes while a claim is live (15 minutes, `CHECKOUT_CLAIM_MINUTES`), clears the field when an ordered cart gets new lines, and otherwise drops the field from the write so a save cannot overwrite a claim made after it read the cart. Tests: "checkout claims the cart" in `dev/int.spec.ts`
- `src/lib/orderNumber.ts` - order number generation (`ORD-<ms>-<6 digits>`, never the same number twice from one process), the lookup the Orders hook does for a stored order with the generated number, and `isOrderNumberCollision`, which `createOrderFromCart` uses to write its order again (up to `ORDER_NUMBER_ATTEMPTS`) when the unique index refuses the number. A hook cannot repeat a failed write, so a direct create is not retried
- `src/lib/rowIds.ts` - `dropForeignRowIds`: the Orders and Carts hooks remove array row ids that are not the saved document's own, so lines copied from another order or cart get new ids instead of failing on the array table's primary key
- `src/lib/products.ts` - `resolveStockTarget` decides which stock number a line draws from: a variant's own `inventory` number always (also with `trackQuantity` off, and 0 is sold out), otherwise the product's `inventory.quantity` when it has `trackQuantity`, otherwise none. Every stock check, take and release goes through it (`collectStockDemand` in Orders.ts, the inventory helpers). Also the product helpers. `getProduct` and `getProducts` return `active` products only, whatever access the helpers run with; a draft or archived product needs `allowAnyStatus: true`, compared with `=== true` so that text from a query string never switches it on. Keep that comparison strict `findLineProblem` is the one check of a line's product and variant, used by the Carts hook, the Orders hook (create) and `createOrderFromCart`; `getVariantRule(payload)` gives it the `allowLinesWithoutVariant` option
- `src/lib/descriptionText.ts` - the plain-text copy of a product's description: `richTextToPlainText` (Lexical, Slate or a string; never throws), the `beforeChange` hook that writes `descriptionText`, `alignDescriptionTextField` (localizes the copy when a host localized `description`; applied in `src/index.ts` after the CollectionExtender) and `backfillProductDescriptionText`, which reads and writes through `payload.db` in id order. `getProducts` searches the copy only when the collection still has the field. Tests: "the plain-text copy of the description" in `dev/int.spec.ts` and `dev/descriptionText.spec.ts` (hosts with a localized, textarea or removed description, and drafts)
- `src/lib/productSearch.ts` - what `getProducts({ search })` looks in and how the text is matched. `resolveProductSearchFields` checks the shape of the `productSearchFields` option at config time, `assertProductSearchFields` checks the names against the products collection in `onInit` (a later plugin can still add fields), and `buildProductSearchWhere` builds the condition: title, SKU, `descriptionText` and the option's fields, with `%`, `_` and `\` matched as ordinary characters (escaped with a backslash on Postgres; on SQLite, where Payload's `LIKE` has no escape, a text with `%` or `_` is settled by an unpaginated read of the candidates' searched fields and an `id in` condition; MongoDB matches literally already). Tests: `dev/productSearch.spec.ts`
- `src/lib/cartExpiry.ts` - cart lifetime, `deleteExpiredCarts` and the optional jobs task
- `src/lib/slug.ts` - slug generation hook shared by products and categories
- `src/collections/Orders.ts` - hooks that apply the coupon, check stock, compute tax and total, take stock, and reverse on cancel/refund

Payload fills `data` with the stored value of fields an update leaves out before collection hooks run; compare with `originalDoc` to detect a change (see Orders and Carts hooks).

## Key Files

| File | Purpose |
|------|---------|
| `src/index.ts` | Plugin factory and exports |
| `src/collections/Products.ts` | Product catalog collection |
| `src/collections/Orders.ts` | Order management collection |
| `src/collections/Carts.ts` | Shopping cart collection |
| `src/collections/Categories.ts` | Product categories |
| `src/collections/Coupons.ts` | Discount codes |
| `src/lib/getEcommerce.ts` | Server helpers (`cart`, `orders`, `coupons`, `products`) |
| `src/lib/documents.ts` | Document types of the helper results (generated types or type arguments) |
| `src/lib/slugs.ts` | Resolved collection slugs (`getEcommerceSlugs`) |
| `dev/payload.config.ts` | Development configuration |

## Integration with payload-billing

Payments are not part of the main entry. The optional `./billing` entry (above, docs/billing.md, tests in `dev/billing.spec.ts` with `dev/payload.billing.config.ts`) does the sync for hosts that use both plugins. The demo in `dev/` still pairs it with @xtr-dev/payload-billing through a hook of its own. Setting an order to `cancelled` or `refunded` this way also puts its stock back:

```typescript
// Example: Extend payments collection to sync order status
billingPlugin({
  collections: {
    payments: {
      extend: (config) => ({
        hooks: {
          afterChange: [
            async ({ doc, req }) => {
              if (doc.metadata?.orderId && doc.status === 'succeeded') {
                await req.payload.update({
                  collection: 'orders',
                  id: doc.metadata.orderId,
                  data: { paymentStatus: 'paid' }
                })
              }
            }
          ]
        }
      })
    }
  }
})
```

## Tests

Integration tests are in `dev/int.spec.ts` (default slugs), `dev/renamed.spec.ts` (every collection renamed, own database), `dev/disabled.spec.ts` (the plugin with `disabled: true`, own database), `dev/fractions.spec.ts` (the plugin with `allowFractionalQuantities: true`, own database), `dev/descriptionText.spec.ts` (five hosts that changed the products' description, a database each), `dev/productSearch.spec.ts` (a host with extra product fields in `productSearchFields`, and the search characters `%`, `_` and `\`, own database), `dev/billing.spec.ts` (the `./billing` entry with billing's test provider, own database) and `dev/textIds.spec.ts` (custom text ids on products, coupons and orders, own database; on Postgres it runs a second time with `standard_conforming_strings` off, for the literals in `src/lib/atomic.ts`). The database of each test config comes from `testDatabaseAdapter` of `@xtr-dev/payload-tx/testing` (global setup in `dev/helpers/globalSetup.ts`); `dev/payload.config.ts` uses it only under Vitest and the demo's own database otherwise. `pnpm test` runs them against temporary SQLite files (numeric ids, no transactions) `pnpm test:mongo` against a MongoDB replica set, in memory unless `DATABASE_URI` names one (string ids, transactions) and `pnpm test:postgres` against new databases on a Postgres server (numeric ids, transactions); CI runs all three, so a test must not assume an id type or that a write is visible outside its transaction before it commits. For operations started at the same time, use the `settleConcurrently` helper in that file: it retries MongoDB's transient write conflicts. Use `getRelationshipId` / `isSameDocument` from `src/lib/relationships.ts` when comparing ids.

There are no browser tests. The demo's storefront flow is covered in `dev/int.spec.ts` ("demo storefront routes") by calling the route handlers in `dev/app/api` directly. The dev seed draws its product pictures locally (`dev/seed-data/placeholderImage.ts`) and must not use the network.

The spec files are not type-checked. The types of the helper results are tested in `dev/type-tests/`: each directory is a host program (generated types with default slugs, generated types with renamed slugs) compiled against `dist/*.d.ts` by `pnpm test:types`. The helper signatures in `src/lib` are written out as interfaces (`CartHelpers`, ...) because an inferred return type would be resolved when the plugin is built, before the host's generated types exist.
