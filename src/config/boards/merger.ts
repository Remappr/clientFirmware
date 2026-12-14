// pattern-check: skip — merges source indexes into one catalog; plain functions.
//
// Board sources in priority order → one Catalog (boards plan §4.4, §4.7).
// Only index.json is read up front; a soc/controller/part file is read and
// checked when it is asked for (readCatalogFile), so a GitHub source costs
// one index request until a board is picked.
import { boardIndexSchema, controllerSchema, parseBoardJson, partSchema, socSchema } from './schema'
import type {
    BoardIndex,
    BoardSource,
    Catalog,
    CatalogClashWarning,
    CatalogIndexEntry,
    CatalogKind,
    CatalogLoadResult,
    ControllerEntry,
    PartEntry,
    Provenance,
    SocEntry,
} from './types'

const KINDS: readonly CatalogKind[] = ['socs', 'controllers', 'parts', 'devices']

const freeze = <T>(v: T): T => Object.freeze(v)

/** Reads every source's index.json (in parallel) and merges them in order. */
export async function loadCatalog(sources: readonly BoardSource[]): Promise<CatalogLoadResult> {
    const warnings: CatalogClashWarning[] = []
    const errors: CatalogLoadResult['errors'] = []
    const used: BoardSource[] = []
    const winners = Object.fromEntries(KINDS.map((k) => [k, new Map()])) as {
        [K in CatalogKind]: Map<string, Provenance<CatalogIndexEntry[K]>>
    }
    const qualified = new Map<string, Provenance<unknown>>()

    const seen = new Set<string>()
    const listed = await Promise.allSettled(sources.map((s) => s.list()))
    sources.forEach((src, i) => {
        const fail = (message: string) => errors.push({ sourceId: src.id, message })
        if (!src.id || src.id.includes(':')) return fail(`source id ${JSON.stringify(src.id)} is empty or has ":"`)
        if (seen.has(src.id)) return fail(`source id "${src.id}" is used twice`)
        seen.add(src.id)
        const got = listed[i]
        if (got.status === 'rejected') return fail((got.reason as Error)?.message ?? String(got.reason))
        let index: BoardIndex
        try {
            index = parseBoardJson(boardIndexSchema, got.value, `${src.id}:index.json`)
            for (const kind of KINDS) {
                const ids = new Set<string>()
                for (const e of index[kind]) {
                    if (ids.has(e.id)) throw new Error(`${src.id}:index.json: ${kind} "${e.id}" is listed twice`)
                    ids.add(e.id)
                }
            }
        } catch (e) {
            return fail((e as Error).message)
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
    })

    const catalog: Catalog = freeze({
        sources: freeze(used),
        entries: freeze(winners),
        resolve<K extends CatalogKind>(kind: K, ref: string) {
            const p = ref.includes(':') ? qualified.get(`${kind}\0${ref}`) : winners[kind].get(ref)
            return p as Provenance<CatalogIndexEntry[K]> | undefined
        },
    })
    return { catalog, warnings, errors }
}

/** Parsed file per kind; a device.json is returned as parsed JSON (parseKeymap checks it). */
export interface CatalogFile {
    socs: SocEntry
    controllers: ControllerEntry
    parts: PartEntry
    devices: unknown
}

const FILE_SCHEMA = { socs: socSchema, controllers: controllerSchema, parts: partSchema } as const

/**
 * Reads the file behind a catalog row (`<id>` or `<source>:<id>`) from its
 * own source and checks it: schema version, shape, and that its `id` is the
 * row's. Throws when the ref is unknown.
 */
export async function readCatalogFile<K extends CatalogKind>(
    catalog: Catalog,
    kind: K,
    ref: string,
): Promise<Provenance<CatalogIndexEntry[K]> & { data: CatalogFile[K] }> {
    const row = catalog.resolve(kind, ref)
    if (!row) throw new Error(`no ${kind.slice(0, -1)} "${ref}" in the board sources`)
    const src = catalog.sources.find((s) => s.id === row.sourceId)!
    const where = `${src.id}:${row.entry.path}`
    let raw: unknown
    try {
        raw = JSON.parse(await src.read(row.entry.path))
    } catch (e) {
        throw new Error(`${where}: ${(e as Error).message}`)
    }
    if (kind === 'devices') return { ...row, data: raw as CatalogFile[K] }
    const data = parseBoardJson(FILE_SCHEMA[kind as Exclude<CatalogKind, 'devices'>], raw, where) as { id: string }
    if (data.id !== row.entry.id) throw new Error(`${where}: id "${data.id}" is not the index's "${row.entry.id}"`)
    return { ...row, data: data as CatalogFile[K] }
}
