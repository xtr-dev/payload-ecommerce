# Access control

The plugin sets access rules on its collections. They apply to REST, GraphQL, the admin panel and Local API calls made with `overrideAccess: false`.

| Collection | Everyone | Signed-in customer | Shop admin |
| --- | --- | --- | --- |
| products | read `active` products | same | read and write all |
| categories | read | same | read and write all |
| coupons | nothing | nothing | read and write all |
| orders | nothing | read their own (`user` is them) | read and write all |
| carts | nothing | read, create and update their own (`user` is them) | read and write all |

- Guest carts (`sessionId`) and guest orders belong to nobody the API can identify. Only shop admins and server code reach them.
- A signed-in customer can create and update their own cart through REST or GraphQL. A line has no price field and the cart's `subtotal` is recomputed on every save, so prices cannot be set this way. Only a shop admin can change a cart's `user` and `sessionId` after it is created, and a customer cannot create a cart with a `sessionId`.
- Customers cannot list or read coupons. Check a code on the server with `validateCoupon`. A coupon's `usageCount` is counted by the plugin and cannot be set or changed through the admin panel, REST or GraphQL: a count sent with a create or an update is ignored. Server code sets it with the Local API.

The `isAdmin` option decides who is a shop admin, as in [step 2 of the quick start](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/getting-started.md#2-add-the-plugin-and-say-who-the-shop-admin-is). When shop admins have an auth collection of their own, pass `isAdmin: ({ req }) => req.user?.collection === 'admins'`. To change a rule, set `access` in a [collection extender](https://github.com/xtr-dev/payload-ecommerce/blob/main/docs/concepts.md).
