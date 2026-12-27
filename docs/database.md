# Database details

Which databases `@xtr-dev/payload-ecommerce` supports and what it does on each, including what happens when a write fails partway.

## Support by adapter

Taking stock, releasing it and counting a coupon use are each one conditional database statement, so two orders placed at the same moment for the last unit cannot both succeed. The plugin's tests assert this on the adapters below, on Payload 3.37 and 3.94.

| Adapter | Atomic stock and coupon statements | Transactions | When creating or cancelling an order fails partway |
| --- | --- | --- | --- |
| `@payloadcms/db-postgres` | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb`, replica set named in the connection URL | Yes | Yes | Everything is rolled back |
| `@payloadcms/db-mongodb` without a replica set | Yes | No | The plugin undoes a failed create itself. A failed cancellation can leave part of the stock unreleased |
| `@payloadcms/db-sqlite` | Yes | No, unless the adapter is given `transactionOptions` | The same as MongoDB without a replica set |
| Other adapters, such as Vercel Postgres and D1 | Not tested | Not tested | |

On an adapter that is not in the table, or when the stock or usage field has a custom `dbName`, the plugin can fall back to reading a number and writing it back, which can oversell under simultaneous orders. It then logs a warning that starts with `[payload-ecommerce] No atomic`.

On a database without transactions the plugin logs one warning at startup. Setting the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true` silences it. The variable is read by `@xtr-dev/payload-tx`, not by this plugin.

The sections below cover [the fallback](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#atomic-statements-and-the-fallback), [the startup warning](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#startup-warning-on-databases-without-transactions), [MongoDB's write conflicts](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#mongodb-write-conflicts) under simultaneous orders, and [how to repair a cancellation that failed partway](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/database.md#cancelling-without-transactions).

## Atomic statements and the fallback

Taking stock, releasing it and counting a coupon use are each one conditional database statement ("subtract 2, but only if at least 2 are left"). That is what keeps two simultaneous orders from both getting the last unit.

The atomic statements use parts of the adapters that are not public API. They are used when the adapter's name is `postgres`, `sqlite` or `mongoose` and the tables have the expected columns.

Otherwise, for example when the stock or usage field has a custom `dbName`, the plugin falls back to reading the value and writing it back, which can oversell or release twice under concurrent requests. It logs a warning the first time that happens, starting with `[payload-ecommerce] No atomic`.

There is no option that turns the fallback into an error. To fail hard, watch your logs for that prefix. If you see it after a Payload upgrade, please [open an issue](https://github.com/xtr-dev/payload-ecommerce/issues).

## Fractional quantities

With the `allowFractionalQuantities` option, and for any stock change that is not a whole number, the statement rounds the new stock number to six decimals: `ROUND(…, 6)` on Postgres and SQLite, and an update pipeline with `$round` on MongoDB. SQLite and MongoDB store these numbers in binary floating point, where 0.3 − 0.1 − 0.1 − 0.1 leaves a remainder just above or below 0.

Unrounded, the first would refuse an order for stock that is there, and the second is a negative number that the products collection does not save. Postgres stores a `numeric` and has no such remainder.

Quantities themselves have at most six decimals, and the lines of an order that draw from the same stock number are added up and rounded before the statement runs.

## Collections with drafts

The checkout claim on a cart and the release of a cancelled order are statements written straight to the document's row, through `claimUpdate` of [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx). With drafts (`versions.drafts`), Payload reads a document at the start of every update from its latest version and would write the old value back, so `claimUpdate` refuses a collection with drafts. The plugin therefore refuses the configuration when Payload starts:

```text
@xtr-dev/payload-ecommerce: collection "carts" has drafts enabled (versions.drafts), which is not supported. …
```

- The error is thrown while the config is built, and again when Payload initializes, before your own `onInit`, for drafts that a plugin listed later turned on.
- It is thrown for the carts collection, and for the orders collection unless the plugin is `disabled`.
- Remove `versions.drafts` from that collection. `versions: true` and `versions: { maxPerDoc }` keep a history without drafts and are accepted.
- Products, categories and coupons are not claimed on, so drafts on them are not refused. The plugin's tests run with drafts on products and coupons, on every database. They do not run with drafts on categories.

## Startup warning on databases without transactions

When Payload starts, the plugin checks whether the database runs Payload's operations in transactions and logs one warning when it does not:

```text
WARN: Writes spanning several documents are not atomic on this database (SQLite). Reported for: @xtr-dev/payload-ecommerce. Set PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING=true to silence this warning.
```

You get it on SQLite (unless the adapter was given `transactionOptions`), on MongoDB whose connection URL names no replica set, and on any adapter set up with `transactionOptions: false`. A fresh SQLite quick start shows it. The shop works, with the caveats on this page.

The check opens a transaction and rolls it back at once. It writes nothing. When the check itself fails, the reason is logged at debug level and Payload starts as usual.

If you run without transactions on purpose, set the environment variable `PAYLOAD_TX_SILENCE_NO_TRANSACTIONS_WARNING` to `true`. The check comes from [`@xtr-dev/payload-tx`](https://github.com/xtr-dev/payload-tx), a dependency of this plugin that other plugins use too. A Payload instance gets the warning once, naming the plugins that asked, and the variable silences it for all of them.

## MongoDB write conflicts

On MongoDB with a replica set, simultaneous orders for the same product can fail with MongoDB's transient write conflict even when enough stock is left. Nothing is oversold and nothing of the failed order is stored. The error is a `MongoServerError` with `code` 112 or with `'TransientTransactionError'` in its `errorLabels` array.

`createOrderFromCart` writes the order again when it gets this error, after a short wait, up to five times in all. Your code sees the error in three cases, and repeats the call:

- A direct create of an order (`payload.create`, REST, GraphQL, the admin panel). The plugin's part in it is a hook, which cannot repeat the write.
- `createOrderFromCart` inside a transaction of your own (`getEcommerce(payload, { req })`). MongoDB aborted that whole transaction, so repeat your unit of work from its start.
- `createOrderFromCart` when all five attempts met a conflict, which takes many orders for one product arriving together. The cart is given back, so the call can be repeated.

The `beforeCreateOrder` option, `calculateTax` and the `beforeValidate` and `beforeChange` hooks you added to the orders collection run once for every attempt.

## Cancelling without transactions

Releasing a cancelled or refunded order's stock is one statement per product or variant. Inside a transaction, a database error halfway rolls the whole update back, the cancellation included, and it can be repeated.

Without transactions nothing is rolled back. The update fails with the database's error, but the order is already cancelled, the stock of the lines before the failing one is back and the rest is not, and `inventoryReduced` is already cleared, so cancelling again releases nothing more.

To repair it, compare the order's lines with the products' stock and correct the rest with `ecommerce.products.restoreInventory`. The plugin cannot repair this itself, because the lines live in different rows and no single statement covers them.

Creating an order does not have this gap, because a new order can be deleted again. Use a database with transactions if this matters to you.

## Details of the SQL statements

- The adapters' raw `execute` takes no parameters, so the statements carry their values in the SQL text. Ids and variant names are written as literals that hold any text. Custom text ids may contain any character except NUL. On Postgres, text with a backslash is written as an escape string (`E'…'`), which reads the same whether or not `standard_conforming_strings` is on.
- Ids and variant names cannot break out of a statement: every value in it is escaped. [`dev/textIds.spec.ts`](https://github.com/xtr-dev/payload-ecommerce/blob/main/dev/textIds.spec.ts) runs orders with ids and variant names made of quotes, backslashes and SQL fragments. This says nothing about whose cart or order an id belongs to; see [Security](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/security.md) for that.
- A statement that joins a Postgres transaction runs inside a savepoint. When the database refuses it and your code catches the error, the transaction is still usable.
- The error of a refused statement has the database's reason as its message and the database's own error as `cause`. The statement and its values are not in the message.
- The statement that clears `inventoryReduced` or `couponUsageCounted` goes straight to the database and sets the order's `updatedAt` as well. The stored `updatedAt` of a cancelled order is therefore a moment later than the one in the document the update returned.

## Simultaneous updates of one order

Payload and the database handle simultaneous updates of the same order, not the plugin. Without transactions Payload can reject all but one of them, and an edit that was read before a cancellation and written after it can put the old status back. Across all of those updates the order's stock and coupon use are released at most once. Read the order afterwards, and cancel it again when it is still open.

## Tested versions

CI runs the tests, including the ones that fail when the fallback is taken, on Payload 3.37.0 and 3.94.2 with the Postgres, MongoDB and SQLite adapters. Other Payload versions and other adapters are not tested, so look for the `No atomic` warning after you upgrade Payload.
