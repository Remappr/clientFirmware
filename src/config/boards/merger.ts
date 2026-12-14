// pattern-check: skip — merges source indexes into one catalog; plain functions.
//
// Board sources in priority order → one Catalog (boards plan §4.4, §4.7).
// Only index.json is read up front; a soc/controller/part file is read and
// checked when it is asked for (readCatalogFile, or Catalog.file for a source
// that holds its files), so a GitHub source costs one index request until a
// board is picked.
import { boardIndexSchema, controllerSchema, parseBoardJson, partSchema, socSchema } from './schema'
import type {
    BoardIndex,
    BoardSource,
    Catalog,
    CatalogClashWarning,
    CatalogFileByKind,
    CatalogFileRow,
    CatalogIndexEntry,
    CatalogKind,
    CatalogLoadResult,
    FileKind,
    Provenance,
} from './types'

const KINDS: readonly CatalogKind[] = ['socs', 'controllers', 'parts', 'devices']

const freeze = <T>(v: T): T => Object.freeze(v)

/** Reads every source's index.json (in parallel) and merges them in order. */
export async function loadCatalog(sources: readonly BoardSource[]): Promise<CatalogLoadResult> {
    const listed = await Promise.allSettled(sources.map((s) => s.list()))
    return mergeCatalog(
        sources.map((source, i) => {
            const got = listed[i]
            return got.status === 'fulfilled'
                ? { source, index: got.value }
                : { source, error: (got.reason as Error)?.message ?? String(got.reason) }
        }),
    )
}

/** One source and its index.json as read (or why it could not be). */
export interface ListedSource {
    source: BoardSource
    index?: unknown
    error?: string
}

/** The file a row names: a controller or device row may name its folder. */
function filePathOf(kind: CatalogKind, path: string): string {
    if (path.endsWith('.json')) return path
    return `${path}/${kind === 'devices' ? 'device' : 'controller'}.json`
}

const FILE_SCHEMA = { socs: socSchema, controllers: controllerSchema, parts: partSchema } as const

/** Merges listed sources in priority order; synchronous once each index is in hand. */
export function mergeCatalog(listed: readonly ListedSource[]): CatalogLoadResult {
    const warnings: CatalogClashWarning[] = []
    const errors: CatalogLoadResult['errors'] = []
    const used: BoardSource[] = []
    const winners = Object.fromEntries(KINDS.map((k) => [k, new Map()])) as {
        [K in CatalogKind]: Map<string, Provenance<CatalogIndexEntry[K]>>
    }
    const qualified = new Map<string, Provenance<unknown>>()

    const seen = new Set<string>()
    for (const { source: src, index: raw, error } of listed) {
        const fail = (message: string) => errors.push({ sourceId: src.id, message })
        if (!src.id || src.id.includes(':')) {
            fail(`source id ${JSON.stringify(src.id)} is empty or has ":"`)
            continue
        }
        if (seen.has(src.id)) {
            fail(`source id "${src.id}" is used twice`)
            continue
        }
        seen.add(src.id)
        if (error !== undefined) {
            fail(error)
            continue
        }
        let index: BoardIndex
        try {
            index = parseBoardJson(boardIndexSchema, raw, `${src.id}:index.json`)
            for (const kind of KINDS) {
                const ids = new Set<string>()
                for (const e of index[kind]) {
                    if (ids.has(e.id)) throw new Error(`${src.id}:index.json: ${kind} "${e.id}" is listed twice`)
                    ids.add(e.id)
                }
            }
        } catch (e) {
            fail((e as Error).message)
            continue
        }
        used.push(src)
        for (const kind of KINDS) {
            for (const entry of index[kind]) {
                const prov = freeze({
                    entry: freeze(entry),
                    sourceId: src.id,
                    sourceClass: src.sourceClass,
                    commitSha: src.commitSha,
                }) as Provenance<never>
                qualified.set(`${kind}\0${src.id}:${entry.id}`, prov)
                const won = winners[kind].get(entry.id)
                if (!won) winners[kind].set(entry.id, prov)
                else
                    warnings.push(
                        freeze({
                            kind,
                            id: entry.id,
                            winner: won.sourceId,
                            shadowed: src.id,
                            message: `${kind.slice(0, -1)} "${entry.id}" is in sources "${won.sourceId}" and "${src.id}"; using "${won.sourceId}" (name "${src.id}:${entry.id}" for the other)`,
                        }),
                    )
            }
        }
    }

    const texts = new Map<string, string>()
    const files = new Map<string, CatalogFileRow<FileKind>>()
    const sourceOf = (id: string) => used.find((s) => s.id === id)
    const resolve = <K extends CatalogKind>(kind: K, ref: string) =>
        (ref.includes(':') ? qualified.get(`${kind}\0${ref}`) : winners[kind].get(ref)) as
            | Provenance<CatalogIndexEntry[K]>
            | undefined

    /** Checks one file's text against its row; caches the result. */
    const check = <K extends FileKind>(kind: K, row: Provenance<CatalogIndexEntry[K]>, text: string) => {
        const filePath = filePathOf(kind, row.entry.path)
        const where = `${row.sourceId}:${filePath}`
        let raw: unknown
        try {
            raw = JSON.parse(text)
        } catch (e) {
            throw new Error(`${where}: ${(e as Error).message}`)
        }
        const data = parseBoardJson(FILE_SCHEMA[kind], raw, where) as { id: string }
        if (data.id !== row.entry.id) throw new Error(`${where}: id "${data.id}" is not the index's "${row.entry.id}"`)
        const out = freeze({ ...row, data: data as CatalogFileByKind[K], filePath }) as CatalogFileRow<K>
        files.set(`${kind}\0${row.sourceId}:${row.entry.id}`, out as CatalogFileRow<FileKind>)
        return out
    }

    const catalog: Catalog & { [CHECK]: typeof check; [TEXTS]: typeof texts } = freeze({
        sources: freeze(used),
        entries: freeze(winners),
        resolve,
        file<K extends FileKind>(kind: K, ref: string) {
            const row = resolve(kind, ref)
            if (!row) return undefined
            const hit = files.get(`${kind}\0${row.sourceId}:${row.entry.id}`)
            if (hit) return hit as CatalogFileRow<K>
            const text = catalog.text(row.sourceId, filePathOf(kind, row.entry.path))
            return text === undefined ? undefined : check(kind, row, text)
        },
        text(sourceId: string, path: string) {
            const key = `${sourceId}\0${path}`
            const hit = texts.get(key)
            if (hit !== undefined) return hit
            const src = sourceOf(sourceId)
            if (!src?.readSync) return undefined
            const text = src.readSync(path)
            texts.set(key, text)
            return text
        },
        [CHECK]: check,
        [TEXTS]: texts,
    })
    return { catalog, warnings, errors }
}

const CHECK = Symbol('check')
const TEXTS = Symbol('texts')

/** Parsed file per kind; a device.json is returned as parsed JSON (parseKeymap checks it). */
export interface CatalogFile extends CatalogFileByKind {
    devices: unknown
}

/**
 * Reads the file behind a catalog row (`<id>` or `<source>:<id>`) from its
 * own source and checks it: schema version, shape, and that its `id` is the
 * row's. Throws when the ref is unknown. The file is then cached, so
 * `catalog.file()` (what board-gen reads) has it without waiting.
 */
export async function readCatalogFile<K extends CatalogKind>(
    catalog: Catalog,
    kind: K,
    ref: string,
): Promise<Provenance<CatalogIndexEntry[K]> & { data: CatalogFile[K] }> {
    const row = catalog.resolve(kind, ref)
    if (!row) throw new Error(`no ${kind.slice(0, -1)} "${ref}" in the board sources`)
    const src = catalog.sources.find((s) => s.id === row.sourceId)!
    const path = filePathOf(kind, row.entry.path)
    const where = `${src.id}:${path}`
    let text: string
    try {
        text = await src.read(path)
    } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`)
    }
    if (kind === 'devices') {
        try {
            return { ...row, data: JSON.parse(text) as CatalogFile[K] }
        } catch (e) {
            throw new Error(`${where}: ${(e as Error).message}`)
        }
    }
    const internal = catalog as Catalog & { [CHECK]?: CheckFn; [TEXTS]?: Map<string, string> }
    internal[TEXTS]?.set(`${src.id}\0${path}`, text)
    if (!internal[CHECK]) throw new Error('readCatalogFile: catalog was not made by loadCatalog/mergeCatalog')
    return internal[CHECK](kind as FileKind, row as Provenance<never>, text) as never
}

type CheckFn = <K extends FileKind>(kind: K, row: Provenance<CatalogIndexEntry[K]>, text: string) => CatalogFileRow<K>

/** Reads every text file a controller names (its memory maps) into the
 *  cache, so board-gen can copy them for a source without `readSync`. */
export async function preloadControllerFiles(catalog: Catalog, ref: string): Promise<void> {
    const ctl = await readCatalogFile(catalog, 'controllers', ref)
    const src = catalog.sources.find((s) => s.id === ctl.sourceId)!
    const dir = filePathOf('controllers', ctl.entry.path).replace(/\/[^/]*$/, '')
    const internal = catalog as Catalog & { [TEXTS]?: Map<string, string> }
    for (const rel of Object.values(ctl.data.update?.flashmaps ?? {})) {
        const path = `${dir}/${rel}`
        internal[TEXTS]?.set(`${src.id}\0${path}`, await src.read(path))
    }
}
