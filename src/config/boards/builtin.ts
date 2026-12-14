// pattern-check: skip — the built-in board source over the bundled snapshot; two memoized getters.
//
// The offline catalog (boards plan §4.4, D1): the boards repo at a pinned
// commit, bundled as a JSON module by scripts/sync-boards-snapshot.mjs.
// Board-gen's default catalog and what the tests use.
import snapshot from './builtinSnapshot.json'
import { createMemoryBoardSource } from './memorySource'
import { mergeCatalog } from './merger'
import type { BoardSource, Catalog } from './types'

/** The built-in source's id (`remappr:<id>` names its entries). */
export const BUILTIN_SOURCE_ID = 'remappr'

let source: BoardSource | undefined
let catalog: Catalog | undefined

/** The bundled boards repo as a read-only source, class `official`. */
export function builtinBoardSource(): BoardSource {
    source ??= createMemoryBoardSource({
        id: BUILTIN_SOURCE_ID,
        kind: 'builtin',
        files: snapshot.files as Record<string, string>,
        commitSha: (snapshot as { commitSha?: string }).commitSha,
    })
    return source
}

/** The catalog of the built-in source alone; synchronous, made once. */
export function getBuiltinCatalog(): Catalog {
    if (!catalog) {
        const src = builtinBoardSource()
        const r = mergeCatalog([{ source: src, index: JSON.parse(src.readSync!('index.json')) }])
        if (r.errors.length) throw new Error(`built-in boards snapshot: ${r.errors[0].message}`)
        catalog = r.catalog
    }
    return catalog
}
