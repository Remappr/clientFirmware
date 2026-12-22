// pattern-check: skip — pure lookups over a Catalog: a controller by id or target, its SoC and family.
//
// What board-gen needs from the catalog (boards plan §4.4, J3): the
// controller a device names, by its catalog id (`promicro_nrf52840`) or by
// a Zephyr target (`promicro_nrf52840/nrf52840/uf2`, a variant's
// `promicro_nrf52840/nrf52840`), with its SoC and the SoC's family.
import { parseBoardJson, socFamilySchema } from './schema'
import type { Catalog, CatalogFileRow, ControllerEntry, SocEntry, SocFamily } from './types'

export interface ResolvedController {
    /** The controller with the matched variant's fields over its own. */
    data: ControllerEntry
    /** The Zephyr board target to build for. */
    target: string
    /** Its source, and its folder there (memory maps are relative to it). */
    sourceId: string
    dir: string
    soc?: SocEntry
    family?: SocFamily
}

const dirOf = (path: string): string => path.replace(/\/[^/]*$/, '')

/** The family.json beside a SoC file, checked; undefined when there is none. */
function familyOf(catalog: Catalog, soc: CatalogFileRow<'socs'>): SocFamily | undefined {
    const path = `${dirOf(soc.filePath)}/family.json`
    let text: string | undefined
    try {
        text = catalog.text(soc.sourceId, path)
    } catch {
        return undefined
    }
    return text === undefined ? undefined : parseBoardJson(socFamilySchema, JSON.parse(text), `${soc.sourceId}:${path}`)
}

/** A SoC by id and its family; undefined when the catalog does not know it. */
export function socFacts(catalog: Catalog, id: string): { soc: SocEntry; family?: SocFamily } | undefined {
    const row = catalog.file('socs', id)
    return row && { soc: row.data, family: familyOf(catalog, row) }
}

/** Every family the catalog's SoCs belong to, once each. */
export function catalogFamilies(catalog: Catalog): SocFamily[] {
    const out = new Map<string, SocFamily>()
    for (const id of catalog.entries.socs.keys()) {
        const f = socFacts(catalog, id)?.family
        if (f && !out.has(f.id)) out.set(f.id, f)
    }
    return [...out.values()]
}

/**
 * The controller `ref` names: a catalog id (or `<source>:<id>`), else a
 * Zephyr target whose board part is an id, else a controller whose target or
 * a variant's target it is, else the one ZMK calls `ref` (`seeeduino_xiao_ble`
 * is Zephyr's `xiao_ble`). Undefined when none matches. Throws when the
 * controller's file is bad.
 */
export function resolveCatalogController(catalog: Catalog, ref: string): ResolvedController | undefined {
    const byTarget = () =>
        [...catalog.entries.controllers.values()].find((r) => r.entry.target === ref)?.entry.id
    const byZmkName = () =>
        [...catalog.entries.controllers.keys()].find((k) => catalog.file('controllers', k)?.data.zmk?.board === ref)
    const id = catalog.resolve('controllers', ref)
        ? ref
        : catalog.resolve('controllers', ref.split('/')[0])
          ? ref.split('/')[0]
          : (byTarget() ?? byZmkName())
    const row = id === undefined ? undefined : catalog.file('controllers', id)
    if (!row) return undefined
    let data = row.data
    let target = data.target
    if (ref.includes('/') && ref !== data.target) {
        const variant = Object.values(data.variants ?? {}).find((v) => v.target === ref)
        if (variant) data = { ...data, ...variant, update: { ...data.update, ...variant.update } } as ControllerEntry
        target = ref
    }
    const facts = socFacts(catalog, data.soc)
    return { data, target, sourceId: row.sourceId, dir: dirOf(row.filePath), soc: facts?.soc, family: facts?.family }
}
