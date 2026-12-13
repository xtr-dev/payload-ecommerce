import type { Field, Payload, Where } from 'payload'

import type { LocalApiAccess } from './access.js'

import { hasDescriptionTextField, PRODUCT_DESCRIPTION_TEXT_FIELD } from './descriptionText.js'
import { ECOMMERCE_CUSTOM_KEY } from './slugs.js'

const PLUGIN_PACKAGE_NAME = '@xtr-dev/payload-ecommerce'

/** The product fields `getProducts({ search })` always looks in, next to `descriptionText`. */
const BUILT_IN_SEARCH_FIELDS = ['title', 'sku']

/**
 * Checks the shape of the `productSearchFields` option and returns the names without
 * repeats. Throws while the config is built, with the option's name in the message, for
 * anything that is not a list of field names.
 *
 * A name with a dot is refused: the search reads top-level fields only, and a path such as
 * `specs.material` would be accepted by the database on one adapter and not on another.
 * Whether the products collection has a field of each name is checked later, when Payload
 * starts (`assertProductSearchFields`), because a plugin listed after this one can still
 * add fields.
 */
export const resolveProductSearchFields = (option: unknown): string[] => {
  if (option === undefined) {
    return []
  }

  const describe = (value: unknown): string => (typeof value === 'string' ? JSON.stringify(value) : String(value))

  if (!Array.isArray(option)) {
    throw new Error(
      `${PLUGIN_PACKAGE_NAME}: productSearchFields is ${describe(option)}, but it has to be a list of field names ` +
        "of the products collection, for example ['summary'].",
    )
  }

  for (const name of option) {
    if (typeof name !== 'string' || name.trim() === '' || name !== name.trim() || name.includes('.')) {
      throw new Error(
        `${PLUGIN_PACKAGE_NAME}: productSearchFields contains ${describe(name)}, but every entry has to be the name ` +
          'of a top-level text or textarea field of the products collection. A field inside a group or an array ' +
          'cannot be searched.',
      )
    }
  }

  return [...new Set(option as string[])]
}

/**
 * The fields that are columns of the collection's own row: the top-level fields, and those
 * inside the layout fields that add no level to the data (rows, collapsibles and tabs
 * without a name).
 */
const topLevelFields = (fields: Field[]): Field[] =>
  fields.flatMap((field): Field[] => {
    if (field.type === 'row' || field.type === 'collapsible') {
      return topLevelFields(field.fields)
    }
    if (field.type === 'tabs') {
      return field.tabs.flatMap((tab) => ('name' in tab && tab.name ? [] : topLevelFields(tab.fields)))
    }
    return [field]
  })

const findField = (fields: Field[], name: string): Field | undefined =>
  topLevelFields(fields).find((field) => 'name' in field && field.name === name)

/**
 * Tells why a field cannot be searched as text, or returns `undefined` when it can: a
 * `text` or `textarea` field that holds one value and is stored in the database.
 */
const findSearchFieldProblem = (field: Field): string | undefined => {
  if (field.type === 'richText') {
    return (
      'is a rich text field, whose value is stored as JSON that the databases do not search alike. Keep its text ' +
      `in a text field and name that one, the way the plugin keeps the text of "description" in "${PRODUCT_DESCRIPTION_TEXT_FIELD}"`
    )
  }
  if (field.type !== 'text' && field.type !== 'textarea') {
    return `is a ${field.type} field, and only text and textarea fields can be searched`
  }
  if ('hasMany' in field && field.hasMany) {
    return 'holds several values (hasMany), and only a field with one text value can be searched'
  }
  if ('virtual' in field && field.virtual) {
    return 'is a virtual field, which is not stored in the database and so cannot be searched'
  }
  return undefined
}

/**
 * Throws when a name of the `productSearchFields` option is not a searchable field of the
 * products collection: no such top-level field, or a field of a type that cannot be
 * searched as text.
 *
 * Without this check a misspelt name would only show when a visitor searches: as an error
 * of the query on every search, on a storefront that otherwise works. The plugin calls it
 * from `onInit` with the fields as Payload runs them, so the mistake stops the start with
 * the name, the collection and the fields that can be named in one message.
 */
export const assertProductSearchFields = (productsSlug: string, fields: Field[], names: string[]): void => {
  for (const name of names) {
    const field = findField(fields, name)

    if (!field) {
      const searchable = topLevelFields(fields)
        .filter((candidate) => 'name' in candidate && findSearchFieldProblem(candidate) === undefined)
        .map((candidate) => (candidate as { name: string }).name)

      throw new Error(
        `${PLUGIN_PACKAGE_NAME}: productSearchFields names "${name}", but collection "${productsSlug}" has no ` +
          `top-level field with that name. Its text and textarea fields are: ${searchable.join(', ')}. Correct the ` +
          "name, or add the field through the plugin's `collections.products` option.",
      )
    }

    const problem = findSearchFieldProblem(field)
    if (problem) {
      throw new Error(
        `${PLUGIN_PACKAGE_NAME}: productSearchFields names "${name}", but that field of collection "${productsSlug}" ${problem}.`,
      )
    }
  }
}

/**
 * Returns the extra fields `getProducts({ search })` looks in, as the plugin recorded
 * them in the Payload config from its `productSearchFields` option. Empty when the option
 * is not set or the plugin is not in the config.
 */
const getProductSearchFields = (payload: Payload): string[] => {
  const custom = payload.config.custom?.[ECOMMERCE_CUSTOM_KEY] as { productSearchFields?: unknown } | undefined
  const names = custom?.productSearchFields

  return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : []
}

/**
 * The names of the product fields a search looks in: title, SKU, the plain-text copy of
 * the description and the fields of the `productSearchFields` option.
 *
 * A field the collection does not have is left out, because a query that names a missing
 * field fails: a host can have removed `descriptionText`, and the option is checked at
 * startup but read here on every search.
 */
const searchFieldsOf = (payload: Payload, productsSlug: string): string[] => {
  const { fields } = payload.collections[productsSlug].config
  const names = [
    ...BUILT_IN_SEARCH_FIELDS,
    ...(hasDescriptionTextField(fields) ? [PRODUCT_DESCRIPTION_TEXT_FIELD] : []),
    ...getProductSearchFields(payload).filter((name) => findField(fields, name) !== undefined),
  ]

  return [...new Set(names)]
}

/**
 * How the database adapter of `payload` matches the text of a `contains` condition.
 *
 * - `like-backslash` (Postgres): `ILIKE '%text%'`, where `%` and `_` in the text are
 *   wildcards and a backslash before them makes them ordinary characters.
 * - `like-no-escape` (SQLite): `LIKE '%text%'` with the same wildcards and no way to
 *   switch them off, because Payload builds the condition without an `ESCAPE` clause.
 * - `literal` (MongoDB, and any adapter this file does not know): the text is matched as
 *   it is.
 */
type ContainsDialect = 'like-backslash' | 'like-no-escape' | 'literal'

const containsDialectOf = (payload: Payload): ContainsDialect => {
  const name = String(payload.db?.name ?? '')

  if (name.includes('sqlite')) {
    return 'like-no-escape'
  }
  return name.includes('postgres') ? 'like-backslash' : 'literal'
}

/** The text values of a field as a read returns it: one string, or one per locale. */
const textValuesOf = (value: unknown): string[] => {
  if (typeof value === 'string') {
    return [value]
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).filter((entry): entry is string => typeof entry === 'string')
  }
  return []
}

/** A condition that no document meets: every document has an id. */
const MATCHES_NOTHING: Where = { id: { exists: false } }

/**
 * Returns the condition that selects the products whose title, SKU, description text or
 * one of the `productSearchFields` contains `search`, ignoring case. The text is matched
 * as written: `%` and `_`, which SQL's `LIKE` reads as "any text" and "any character",
 * only find products that contain those characters, so a search for `%` does not return
 * the whole catalogue.
 *
 * `where` is the rest of the query (status, category, price), and `caller` the access
 * the query runs with. They are only used on SQLite for a search text with a wildcard
 * character: there the wildcard cannot be switched off in the query, so the products the
 * wildcard query finds are read once with their searched fields, compared with the text
 * in code, and the condition names the ids that are left. That read is not paginated; it
 * is limited by the other filters and by what the wildcard query matches.
 */
export const buildProductSearchWhere = async (
  payload: Payload,
  {
    caller,
    productsSlug,
    search,
    where,
  }: { caller: LocalApiAccess['caller']; productsSlug: string; search: string; where: Where },
): Promise<Where> => {
  const fields = searchFieldsOf(payload, productsSlug)
  const containing = (text: string): Where => ({ or: fields.map((field) => ({ [field]: { contains: text } })) })

  // Text that did not arrive as a string (an array from a repeated query parameter) is
  // handed to Payload as it always was; there is nothing in it to escape.
  if (typeof search !== 'string') {
    return containing(search)
  }

  const dialect = containsDialectOf(payload)

  if (dialect === 'like-backslash') {
    // The backslash itself is escaped too: unescaped it would make the character after it
    // ordinary, and at the end of the text Postgres refuses the pattern.
    return containing(search.replace(/[\\%_]/g, '\\$&'))
  }

  if (dialect === 'literal' || !/[%_]/.test(search)) {
    return containing(search)
  }

  const candidates = await payload.find({
    ...caller,
    collection: productsSlug,
    depth: 0,
    pagination: false,
    select: Object.fromEntries(fields.map((field) => [field, true])),
    where: { and: [where, containing(search)] },
  })

  const needle = search.toLowerCase()
  const ids = candidates.docs
    .filter((product: Record<string, unknown>) =>
      fields.some((field) => textValuesOf(product[field]).some((text) => text.toLowerCase().includes(needle))),
    )
    .map((product: { id: number | string }) => product.id)

  return ids.length > 0 ? { id: { in: ids } } : MATCHES_NOTHING
}
