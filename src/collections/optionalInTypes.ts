/**
 * A `typescriptSchema` for a required field that the plugin fills in on save, through a
 * hook or a `defaultValue`. `payload generate:types` then writes the property as optional
 * (`total?: number`), so a direct `payload.create` without it compiles. The field stays
 * `required: true`: the database column keeps `NOT NULL` and Payload still refuses a
 * document that ends up without a value.
 *
 * Payload reads `required: false` on the JSON schema of a field and leaves the field out of
 * the object's list of required properties. The property type is not made nullable.
 */
export const optionalInGeneratedTypes = [
  ({ jsonSchema }: { jsonSchema: Record<string, unknown> }) => ({ ...jsonSchema, required: false }),
]
