import type { CollectionSlug, JsonObject, Payload, TypeWithID } from 'payload'

import { readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

// Read from the file: the package does not export its package.json.
const payloadVersion: string = JSON.parse(
  readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/payload/package.json'),
    'utf8',
  ),
).version

/**
 * Whether the database adapter stores the `updatedAt` a write gives it. Payload 3.37, the
 * oldest version the plugin supports, replaces it with the time of the write on every
 * adapter; 3.94, the version of the lockfile, stores it. Tests of
 * `backfillProductDescriptionText` expect an unchanged `updatedAt` only where this is true.
 */
export const adapterKeepsUpdatedAt = !payloadVersion.startsWith('3.37.')

/**
 * Empties the plain-text copy of a product's description past every hook, which leaves
 * the product as a release without the field stored it. `value` is what to store: `null`,
 * or `null` per locale for a localized field.
 *
 * The whole stored document is written back. Payload 3.37 turns a write of some fields
 * into an insert of those fields on the SQL adapters, which the required columns refuse.
 */
export const forgetDescriptionText = async (
  payload: Payload,
  id: number | string,
  value: null | Record<string, null> = null,
  collection: CollectionSlug = 'products',
): Promise<void> => {
  const stored = await payload.db.findOne<JsonObject & TypeWithID>({ collection, where: { id: { equals: id } } })
  const { id: _id, ...fields } = stored ?? ({} as JsonObject)

  await payload.db.updateOne({
    collection,
    data: { ...fields, descriptionText: value },
    where: { id: { equals: id } },
  })
}
