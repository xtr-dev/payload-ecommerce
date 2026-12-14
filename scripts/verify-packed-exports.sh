#!/bin/sh

# Packs the package, installs the tarball into an empty ESM project and imports every
# subpath in the published `exports` map, so an export that points at a file missing
# from the tarball fails here instead of in a consumer's build. Also fails when the
# tarball holds a declaration map.

set -eu

repository_directory="$(pwd)"
consumer_directory="$(mktemp -d -t payload-ecommerce-esm-XXXXXX)"
trap 'rm -rf "$consumer_directory"' EXIT

package_tarball="$(pnpm pack --pack-destination "$consumer_directory" | tail -n 1)"

cd "$consumer_directory"
node --input-type=module --eval \
  "import { writeFileSync } from 'node:fs'; writeFileSync('package.json', JSON.stringify({ name: 'payload-ecommerce-esm-consumer', private: true, type: 'module' }))"
# The install fetches the package's own dependencies from the registry, as a host's install
# does, so a dependency that is missing from package.json or cannot be imported as
# published fails here too.
npm_config_cache="$consumer_directory/npm-cache" npm install \
  --ignore-scripts \
  --legacy-peer-deps \
  "$package_tarball"

# The main entry point imports Payload at runtime (for its error classes). The install
# above skips peer dependencies, so the consumer borrows the repository's own copy, the
# same way a host application would provide it.
ln -s "$repository_directory/node_modules/payload" node_modules/payload

node --input-type=module --eval '
  import { existsSync } from "node:fs"
  import { readdir, readFile } from "node:fs/promises"
  import { join } from "node:path"

  const packageDirectory = "node_modules/@xtr-dev/payload-ecommerce"
  const packageJson = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8"))

  const expectedSubpaths = [".", "./billing", "./billing/client"]
  const publishedSubpaths = Object.keys(packageJson.exports).sort()
  if (JSON.stringify(publishedSubpaths) !== JSON.stringify(expectedSubpaths)) {
    throw new Error(`Expected exports ${expectedSubpaths.join(", ")} but the tarball has ${publishedSubpaths.join(", ")}`)
  }

  // Every condition of every export (import, types, default) has to point at a packed file.
  for (const [subpath, conditions] of Object.entries(packageJson.exports)) {
    for (const [condition, target] of Object.entries(conditions)) {
      if (!existsSync(join(packageDirectory, target))) {
        throw new Error(`Export "${subpath}" (${condition}) points at ${target}, which is not in the tarball`)
      }
    }
  }

  // The source tree is not published, so main and types must have been rewritten to dist as well.
  for (const field of ["main", "types"]) {
    if (!existsSync(join(packageDirectory, packageJson[field]))) {
      throw new Error(`"${field}" points at ${packageJson[field]}, which is not in the tarball`)
    }
  }

  // A declaration map (`.d.ts.map`) points an editor from a declaration to its TypeScript
  // source in src/, which is not published, so "go to definition" would open a file that
  // does not exist. The source maps of the JavaScript (`.js.map`) embed their source and stay.
  const packedFiles = await readdir(join(packageDirectory, "dist"), { recursive: true })
  const declarationMaps = packedFiles.filter((file) => file.endsWith(".d.ts.map"))
  if (declarationMaps.length > 0) {
    throw new Error(`The tarball holds declaration maps, which point at unpublished sources: ${declarationMaps.join(", ")}`)
  }

  // The main entry has to work in a host without @xtr-dev/payload-billing, which is an
  // optional peer dependency used only by the ./billing entries. It is not installed yet here.
  if (existsSync("node_modules/@xtr-dev/payload-billing")) {
    throw new Error("@xtr-dev/payload-billing was installed, so the main entry is not tested without it")
  }
  await import(packageJson.name)
'

# The ./billing entry, in a host that has billing. ./billing/client is a React component for
# the admin panel's import map; it is only checked to be packed (above), because importing it
# needs the admin UI's own build setup.
npm_config_cache="$consumer_directory/npm-cache" npm install \
  --ignore-scripts \
  --legacy-peer-deps \
  --no-save \
  "@xtr-dev/payload-billing@$(node -p 'require("'"$repository_directory"'/node_modules/@xtr-dev/payload-billing/package.json").version')"
# npm removed the link to Payload as a package it did not install; put it back.
ln -sfn "$repository_directory/node_modules/payload" node_modules/payload
node --input-type=module --eval '
  const entry = await import("@xtr-dev/payload-ecommerce/billing")
  if (typeof entry.ecommerceBilling !== "function") {
    throw new Error("@xtr-dev/payload-ecommerce/billing does not export ecommerceBilling")
  }
'
