#!/usr/bin/env node
// Writes the config JSON Schemas from the zod source (boards plan J5, D3):
//
//   pnpm build && node scripts/export-schemas.mjs [<out dir>]
//
//   keymap.schema.json         the canonical config (`remappr.keymap`), board.* closed
//   device-config.schema.json  the device config document (`remappr.device`)
//
// Default out dir: schema/ in this repo. Reads the built package (dist/), so
// the schema is the one the published client checks with. It does not touch
// the boards repo: its schema/device.schema.json describes the flat catalog
// device.json, a different shape (boards plan step 7 maps one onto the other).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const out = resolve(process.argv[2] ?? join(repo, 'schema'))
const { buildConfigJsonSchema, buildDeviceJsonSchema } = await import(join(repo, 'dist/config.js'))

mkdirSync(out, { recursive: true })
for (const [name, schema] of [
    ['keymap.schema.json', buildConfigJsonSchema()],
    ['device-config.schema.json', buildDeviceJsonSchema()],
]) {
    const path = join(out, name)
    writeFileSync(path, JSON.stringify(schema, null, 2) + '\n')
    console.log(relative(process.cwd(), path))
}
