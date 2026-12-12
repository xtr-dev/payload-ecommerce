/**
 * Types Payload's Local API (`payload.find`, `payload.create`, ...) with the demo's
 * generated collection types, for every file of a program that contains this file.
 *
 * `payload generate:types` normally writes this statement at the end of payload-types.ts.
 * The demo's config turns that off (`typescript.declare: false`) and keeps it here, so that
 * importing an interface from payload-types.ts does not type the Local API as a side
 * effect. The demo's own check (tsconfig.typecheck.json) and the default-slugs type test
 * list this file; the check of the integration tests (tsconfig.specs.json) leaves it out,
 * because those tests run on databases and with slugs the SQLite demo's types do not
 * describe.
 */
import type { Config } from './payload-types.js'

declare module 'payload' {
  export interface GeneratedTypes extends Config {}
}
