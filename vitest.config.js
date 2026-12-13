import path from 'path'
import { loadEnv } from 'payload/node'
import { fileURLToPath } from 'url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { defineConfig } from 'vitest/config'

const filename = fileURLToPath(import.meta.url)
const dirname = path.dirname(filename)

export default defineConfig(() => {
  loadEnv(path.resolve(dirname, './dev'))

  // DATABASE_ADAPTER=mongodb (`pnpm test:mongo`) runs the same tests against a MongoDB
  // replica set (in memory, unless DATABASE_URI names one), and DATABASE_ADAPTER=postgres
  // (`pnpm test:postgres`) against new databases on the Postgres server of DATABASE_URI.
  // The global setup prepares the selected database and every Payload config of the tests
  // asks `testDatabaseAdapter` for an empty database on it; SQLite runs use files in a
  // temporary directory, never the developer's dev/payload.db.
  return {
    plugins: [
      tsconfigPaths({
        ignoreConfigErrors: true,
      }),
    ],
    test: {
      // vitest 5 clears every mock's recorded calls before each test by default. vitest 4
      // did not, and these suites were written for that: a test may assert on calls that a
      // beforeAll hook or an earlier test recorded. Keep the old behaviour.
      clearMocks: false,
      env: {
        // The dev seed draws a picture for every product; storing twenty uploads would slow
        // every run down and no test looks at them.
        SEED_SKIP_IMAGES: 'true',
      },
      // `pnpm test:coverage` reports on the plugin itself, not on the demo around it.
      coverage: { include: ['src/**'], reporter: ['text'] },
      environment: 'node',
      globalSetup: ['./dev/helpers/globalSetup.ts'],
      hookTimeout: 30_000,
      testTimeout: 30_000,
    },
  }
})
