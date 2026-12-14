# Showing products

Everyone can read products with status `active` through Payload's REST and GraphQL API, for example `GET /api/products?where[slug][equals]=blue-shirt`. The response holds every field of the product, including `inventory`, each variant's `inventory`, `sku`, `barcode` and `compareAtPrice`, so keep nothing on a product that visitors may not see. Products with status `draft` or `archived` are returned to shop admins only.

In server code, `ecommerce.products.getProducts()` returns a page of `active` products. It takes these optional filters:

- `category`: a category's id.
- `search`: text in the title, the SKU or the description, ignoring case, and in the fields of the `productSearchFields` option.
- `minPrice` and `maxPrice`.

`ecommerce.products.getProduct(id)` returns one `active` product and throws Payload's `NotFound` for any other id. Both are safe to call with an id or filters from a URL.

For drafts and archived products, in an admin screen of your own for example, pass `allowAnyStatus: true`: `getProducts({ status: 'draft', allowAnyStatus: true })` or `getProduct(id, { allowAnyStatus: true })`. Only the boolean `true` counts, which a query string cannot contain.

Your own `payload.find({ collection: 'products' })` calls bypass access control like every Local API call, so add `where: { status: { equals: 'active' } }` or pass `overrideAccess: false`.

Categories have a `name`, a `slug` and an optional `parent`, and serve to group products and to restrict coupons.
