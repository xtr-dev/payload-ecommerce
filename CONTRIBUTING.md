# Contributing

## Setup

```bash
pnpm install
pnpm dev    # the demo storefront in dev/, with hot reload, on http://localhost:3000
pnpm build  # build the plugin into dist/
```

The demo runs on SQLite by default (`dev/payload.db`). It runs on MongoDB or Postgres when `DATABASE_ADAPTER` is `mongodb` or `postgres` and `DATABASE_URI` is a connection string for that database.

## Checks

CI runs these:

```bash
pnpm typecheck      # src, then the helper result types against the built declarations (dev/type-tests), then the demo app (dev/tsconfig.typecheck.json), then the integration tests (dev/tsconfig.specs.json)
pnpm lint
pnpm knip           # unused files, exports and dependencies (knip.jsonc)
pnpm test           # integration tests (vitest) on a temporary SQLite database
pnpm test:mongo     # the same tests on a MongoDB replica set, in memory unless DATABASE_URI names one
pnpm test:postgres  # the same tests on a Postgres server, see below
pnpm test:pack      # build, pack and import every published export
```

`pnpm test:coverage` runs the integration tests with a coverage report for `src/`.

The test runs get their databases from `@xtr-dev/payload-tx/testing`. Every Payload config of the tests has an empty database of its own, and a test run never uses the demo's database. `dev/.env` is read by the test runs too.

### MongoDB

`pnpm test:mongo` downloads a MongoDB server binary on its first run (`mongodb-memory-server`). With `DATABASE_URI` set it uses that server instead, which must be a replica set named in the URL (`mongodb://127.0.0.1:27017/?replicaSet=rs0`). The run's databases are left behind there, so use a server you throw away.

### Postgres

`pnpm test:postgres` needs a running Postgres server and `DATABASE_URI` set to a connection string for it. The user must be allowed to create databases: each run creates its databases with a unique prefix and drops them afterwards, and writes nothing to the database named in the URI.

```bash
docker run --rm -d --name ecommerce-test-postgres -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:5432:5432 postgres:16
DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:postgres
docker stop ecommerce-test-postgres
```

## Pull requests

- Give the pull request a [conventional commit](https://www.conventionalcommits.org) title (`fix: ...`, `feat: ...`, `docs: ...`). The changelog is generated from these titles.
- Do not change the version in `package.json`. The release workflow does that.
- The plugin supports Payload from 3.37.0, and CI runs the tests on that version too. Guard any use of a newer Payload API.
- When behaviour changes, update the README in the same pull request. Its statements are checked against the code.
