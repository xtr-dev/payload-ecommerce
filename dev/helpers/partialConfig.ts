import type { Config } from 'payload'

/**
 * Types the part of a host config a test hands to the plugin function as the `Config` a
 * Payload plugin receives. `Config` also requires `db` and `secret`; the plugin reads
 * neither, and a test that only looks at what the plugin adds to the config has no
 * database to name. The keys the test does give are still checked against `Config`.
 */
export const partialConfig = (config: Partial<Config>): Config => config as Config
