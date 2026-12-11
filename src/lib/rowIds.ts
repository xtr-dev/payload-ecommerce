/**
 * Removes the `id` of every array row in `rows` that is not the id of one of the
 * document's own stored rows, so that Payload gives the row a new id when it saves.
 * `storedRows` is empty for a new document, which therefore never keeps an incoming id.
 *
 * A row id identifies the row in storage and says nothing about the line. Rows read from
 * one cart or order and written into another (merging a guest cart into a customer's
 * cart, ordering the lines of a cancelled order again) arrive with the ids of the rows
 * they were copied from. Postgres and SQLite keep all rows of an array field in one
 * table with the id as its primary key, so such a save fails there with the database's
 * error about a duplicate key, on SQLite without a transaction after the document
 * itself was already written. MongoDB stores the rows and leaves two documents sharing
 * row ids. Payload's own "duplicate" does the same as this function, for the same reason.
 *
 * Rows the document already has keep their ids, so a save that passes the stored lines
 * back unchanged does not renumber them.
 */
export const dropForeignRowIds = (rows: unknown, storedRows: unknown): void => {
  if (!Array.isArray(rows)) {
    return
  }

  const ownIds = new Set(
    (Array.isArray(storedRows) ? storedRows : [])
      .map((row: { id?: unknown } | null) => row?.id)
      .filter((id) => id !== undefined && id !== null && id !== ''),
  )

  for (const row of rows) {
    if (typeof row === 'object' && row !== null && 'id' in row && !ownIds.has((row as { id?: unknown }).id)) {
      delete (row as { id?: unknown }).id
    }
  }
}
