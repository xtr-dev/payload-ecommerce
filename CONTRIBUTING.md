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
pnpm test:upgrade   # build, then upgrade a database that a published version filled, see below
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

### Upgrade test

`pnpm test:upgrade` installs a host application with a published version of the plugin (the latest, and 0.6.1), creates the schema and stores data with it, installs this build in its place and upgrades the database. Then it does the upgrade a second time, which must find nothing left to do. The other tests start on empty databases and cannot show a migration that fails on what an earlier version stored.

The runner is shared by the xtr-dev plugins. [Its README](https://github.com/xtr-dev/.github/blob/main/upgrade-test/README.md) describes the phases of a run and the files a plugin supplies. `upgrade-test/run.mjs` downloads it, so the test needs the network: for the runner, and for the npm registry.

```bash
pnpm test:upgrade                              # SQLite, with migrations and with schema push
pnpm test:upgrade --mode migrations            # one mode: migrations or push
pnpm test:upgrade --from 0.6.1                 # one version of upgrade-test/config.json
DATABASE_ADAPTER=mongodb pnpm test:upgrade     # starts an in-memory replica set
DATABASE_ADAPTER=postgres pnpm test:upgrade    # starts a Postgres container with Docker
DATABASE_ADAPTER=postgres DATABASE_URI=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm test:upgrade
```

With `DATABASE_URI` the test creates databases of its own on that server, named `upgrade_test_…`, and drops them when it is done. A failure names the phase it happened in, for example `seed`, `upgrade-schema` or `assert`.

What this plugin supplies is in `upgrade-test/`: `config.json` lists the databases and the versions to upgrade from, `seed.mjs` runs with the old version and stores a small shop (categories, products, coupons, carts and orders in several states), and `assert.mjs` runs with this build, reads every seeded document back, places an order and writes to each collection. `steps.mjs` hands the runner `backfillProductDescriptionText`: 0.6.1 is in the list because it is the last version that stored products without `descriptionText`, so that the step has work to do. The test fails when a product with a description has no copy after the step, or when a second run of the step writes a product. When a change alters what the plugin stores, add a document of the old shape to the seed and a check to the assertions.

## Documentation style

Write the README, the pages in `docs/` and code comments by [DOCS-STYLE.md](https://github.com/xtr-dev/.github/blob/main/DOCS-STYLE.md), the writing rule for all xtr-dev plugins. Run its checklist before you merge a documentation change and before every release.

## Pull requests

- Give the pull request a [conventional commit](https://www.conventionalcommits.org) title (`fix: ...`, `feat: ...`, `docs: ...`). The changelog is generated from these titles.
- Do not change the version in `package.json`. The release workflow does that.
- The plugin supports Payload from 3.37.0, and CI runs the tests on that version too. Guard any use of a newer Payload API.
- When behaviour changes, update the README in the same pull request. Its statements are checked against the code.
