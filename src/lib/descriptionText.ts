import type { CollectionBeforeChangeHook, CollectionConfig, Field, Payload, PayloadRequest } from 'payload'

import { getEcommerceSlugs } from './slugs.js'

/**
 * Name of the products field that holds the text of the product's `description` without
 * its rich text structure. `getProducts({ search })` searches this field, because a rich
 * text value cannot be searched the same way on every database.
 */
export const PRODUCT_DESCRIPTION_TEXT_FIELD = 'descriptionText'

/** Name of the products field the text is taken from. */
const DESCRIPTION_FIELD = 'description'

/**
 * Rich text nodes that sit inside a line of text. Their text joins the text around them
 * without a space, so "see the <link>guide</link>." stays "see the guide.". Every other
 * node with children (paragraph, heading, list, list item, quote, table cell, a node type
 * this file has never heard of) is a block, whose text is separated from its neighbours.
 */
const INLINE_ELEMENT_TYPES = new Set(['autolink', 'link'])

/**
 * Nodes nested deeper than this are ignored. A stored description is JSON and cannot
 * contain itself, but the value also arrives straight from a caller of the Local API.
 */
const MAX_NODE_DEPTH = 100

const collapseWhitespace = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * Returns the text of a rich text value as one line: the text nodes in document order,
 * blocks and line breaks separated by one space, no node types, formats or URLs.
 *
 * Accepts what a description can hold: a Lexical document (`{ root: { children } }`), a
 * Slate value (an array of nodes), or a plain string, which is returned with its
 * whitespace collapsed. Anything else gives an empty string, and so do `null`, an empty
 * document and nodes without text such as uploads and blocks. Never throws.
 *
 * @internal Not part of the package's API: exported for dev/descriptionText.spec.ts only.
 */
export const richTextToPlainText = (value: unknown): string => {
  if (typeof value === 'string') {
    return collapseWhitespace(value)
  }

  const parts: string[] = []

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_NODE_DEPTH || typeof node !== 'object' || node === null) {
      return
    }

    if (Array.isArray(node)) {
      for (const child of node) {
        visit(child, depth + 1)
      }
      return
    }

    const { type, children, text } = node as { children?: unknown; text?: unknown; type?: unknown }

    if (typeof text === 'string') {
      parts.push(text)
      return
    }

    if (type === 'linebreak' || type === 'tab') {
      parts.push(' ')
      return
    }

    if (!Array.isArray(children)) {
      return
    }

    const separator = typeof type === 'string' && INLINE_ELEMENT_TYPES.has(type) ? '' : ' '
    parts.push(separator)
    visit(children, depth + 1)
    parts.push(separator)
  }

  const root = typeof value === 'object' && value !== null ? (value as { root?: unknown }).root : undefined
  visit(root ?? value, 0)

  return collapseWhitespace(parts.join(''))
}

/** The field with this name among the collection's top-level fields, where the plugin puts it. */
const findTopLevelField = (fields: Field[], name: string): (Field & { localized?: boolean }) | undefined =>
  fields.find((field) => 'name' in field && field.name === name)

/** Tells whether the collection still has the plain-text field; a host can remove it. */
export const hasDescriptionTextField = (fields: Field[]): boolean =>
  findTopLevelField(fields, PRODUCT_DESCRIPTION_TEXT_FIELD) !== undefined

/**
 * Returns the products collection with the plain-text field localized when the host made
 * `description` localized, so every locale gets the text of its own description and a
 * search finds a product by the description of the locale it is asked in.
 *
 * Applied to what the host's `CollectionExtender` returned. Only top-level fields are
 * looked at: a description the host moved into a group or a tab is not followed.
 */
export const alignDescriptionTextField = (collection: CollectionConfig): CollectionConfig => {
  const description = findTopLevelField(collection.fields, DESCRIPTION_FIELD)
  const descriptionText = findTopLevelField(collection.fields, PRODUCT_DESCRIPTION_TEXT_FIELD)

  if (!description?.localized || !descriptionText || descriptionText.localized) {
    return collection
  }

  return {
    ...collection,
    fields: collection.fields.map((field) =>
      field === descriptionText ? ({ ...field, localized: true } as Field) : field,
    ),
  }
}

/**
 * The `beforeChange` hook of products that writes the plain-text field. It is the only
 * writer: a value a request sends for the field is replaced, for customers and admins
 * alike.
 *
 * The text is taken from the description of the save. Payload fills `data` with the
 * stored description when an update leaves it out (an update of the price only), so such
 * a save also fills the field for a product that was saved before the field existed.
 *
 * With a localized description, `data` holds the description of the request's locale and
 * Payload stores the text under that locale; the other locales keep theirs.
 */
export const writeDescriptionText: CollectionBeforeChangeHook = ({ collection, data, originalDoc }) => {
  if (!data || !hasDescriptionTextField(collection.fields)) {
    return data
  }

  data[PRODUCT_DESCRIPTION_TEXT_FIELD] = richTextToPlainText(
    data[DESCRIPTION_FIELD] !== undefined ? data[DESCRIPTION_FIELD] : originalDoc?.[DESCRIPTION_FIELD],
  )

  return data
}

export interface BackfillProductDescriptionTextOptions {
  /** How many products are read per query: a whole number of at least 1. Default: 100. */
  batchSize?: number
  /** Slug of the products collection. Default: the slug the plugin was configured with. */
  productsSlug?: string
  /** Request to read and write with, for example to join its transaction. */
  req?: PayloadRequest
}

/**
 * Fills the plain-text copy of the description (`descriptionText`) for products that were
 * saved before the field existed, so `getProducts({ search })` finds them by a word of
 * their description. Run it once after the upgrade that adds the field; running it again
 * is harmless.
 *
 * Reads every product, in batches, and writes those whose stored text differs from the
 * text of their description. The write goes straight to the database adapter: no
 * collection or field hook runs, no access rule is checked and no version is created.
 * `updatedAt` keeps its value when the adapter stores the one it is given, as Payload
 * 3.94 does. Payload 3.37 stamps every write, and `updatedAt` then becomes the time of
 * the backfill. With a localized description every locale is filled.
 *
 * Returns how many products were read (`checked`) and how many were written (`updated`).
 * Both are 0 when the products collection no longer has the field.
 *
 * A product that is saved between the read and the write of its batch can get the text
 * of the description it had before that save. Its next save corrects that.
 */
export const backfillProductDescriptionText = async (
  payload: Payload,
  {
    batchSize = 100,
    productsSlug = getEcommerceSlugs(payload).products,
    req,
  }: BackfillProductDescriptionTextOptions = {},
): Promise<{ checked: number; updated: number }> => {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`backfillProductDescriptionText: batchSize ${String(batchSize)} is not a whole number of at least 1`)
  }

  const field = findTopLevelField(
    payload.collections[productsSlug]?.config.fields ?? [],
    PRODUCT_DESCRIPTION_TEXT_FIELD,
  )
  if (!field) {
    return { checked: 0, updated: 0 }
  }

  const localeCodes: string[] =
    field.localized && payload.config.localization ? payload.config.localization.localeCodes : []
  const isLocalized = localeCodes.length > 0
  const isDescriptionLocalized = Boolean(
    findTopLevelField(payload.collections[productsSlug].config.fields, DESCRIPTION_FIELD)?.localized,
  )

  let checked = 0
  let updated = 0

  // The id of the last product of the previous batch. Each batch asks for the products
  // after it, in id order, so products that are created or deleted while this runs do
  // not shift the batches. Page numbers are not used: for a query without conditions
  // MongoDB works out the pages from an estimated total, which can be too low, and
  // Payload then returns the first page again for every later one.
  let lastId: number | string | undefined

  for (;;) {
    // Read through the database adapter and not through `payload.find`: it returns the
    // stored document with every locale of a localized field and runs no read hooks, so
    // the write below can put the document back as it was stored.
    const batch = await payload.db.find<Record<string, any>>({
      collection: productsSlug,
      limit: batchSize,
      req,
      sort: 'id',
      where: lastId === undefined ? {} : { id: { greater_than: lastId } },
    })

    for (const product of batch.docs) {
      checked += 1

      const description = product[DESCRIPTION_FIELD]
      const stored = product[PRODUCT_DESCRIPTION_TEXT_FIELD]

      let text: Record<string, string> | string
      let differs: boolean

      if (isLocalized) {
        text = {}
        differs = false
        for (const locale of localeCodes) {
          // `description` is keyed by locale only when the host localized it as well.
          text[locale] = richTextToPlainText(isDescriptionLocalized ? description?.[locale] : description)
          differs ||= (stored?.[locale] ?? '') !== text[locale]
        }
      } else {
        text = richTextToPlainText(description)
        differs = (stored ?? '') !== text
      }

      if (!differs) {
        continue
      }

      // The whole stored document is written back, not the one field. On the SQL adapters
      // a write of one localized field replaces all rows of the document's locales table,
      // which would empty its other localized fields, and Payload 3.37 turns a write of
      // some fields into an insert that the required columns refuse. `updatedAt` goes
      // along with the value it has, which adapters that do not stamp every write keep.
      const { id, ...fields } = product
      await payload.db.updateOne({
        collection: productsSlug,
        data: { ...fields, [PRODUCT_DESCRIPTION_TEXT_FIELD]: text },
        req,
        where: { id: { equals: id } },
      })
      updated += 1
    }

    if (batch.docs.length < batchSize) {
      break
    }
    lastId = batch.docs[batch.docs.length - 1].id
  }

  return { checked, updated }
}
