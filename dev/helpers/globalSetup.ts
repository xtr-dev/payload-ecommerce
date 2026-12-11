// Vitest global setup for every test run. It prepares the database DATABASE_ADAPTER
// selects (a temporary directory for SQLite, an in-memory replica set for MongoDB when
// DATABASE_URI is not set, a prefix for this run's databases on the Postgres server of
// DATABASE_URI) and cleans up afterwards. Vitest wants a file with a default export.
export { globalSetup as default } from '@xtr-dev/payload-tx/testing'
