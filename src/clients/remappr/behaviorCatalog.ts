// Pattern check: no GoF pattern (-) — rejected — typed lookups over the generated
// manifest data (behaviorCatalog.generated.ts); plain functions, no abstraction.
//
// The editor's catalog of what could exist: every behavior (frozen ID, aliases,
// parameters, outputs, recommendations) and every rule table that has no
// behavior ID of its own (combos, conditional layers, stored macros, ...). The
// data is generated from the firmware's behavior manifests; what a DEVICE has
// is a separate question (behaviorInventory.ts, tableLimits.ts).

import { CATALOG_DATA } from './behaviorCatalog.generated'
import type { BEHAVIOR_OUTPUT_NAMES } from './protocol'

export type CatalogOutput = (typeof BEHAVIOR_OUTPUT_NAMES)[number]
export type CatalogDeviceType = 'keyboard' | 'mouse' | 'joystick'
export type CatalogEditor = 'binding' | 'definition'

export interface CatalogParam {
    name: string
    /** Firmware parameter type (key, mods, layer, ms, macro_slot, ...). */
    type: string
    slot: 'tap' | 'hold'
    /** Read by the engine but takes no keymap cell. */
    optional?: boolean
}

export interface CatalogBehavior {
    /** Frozen wire ID; 0x80..0xBF are aliases and never reach a blob. */
    id: number
    name: string
    const: string
    /** Build-out group: core, tap_hold, combos, macros, sequences, ... */
    family: string
    category: string
    summary: string
    params: CatalogParam[]
    recommendedFor: CatalogDeviceType[]
    requires: CatalogOutput[]
    /** A keymap can name it directly (&name). */
    token: boolean
    editor: CatalogEditor
    latches: boolean
    /** Key of the rule table that stores this behavior's definitions. */
    table?: string
    /** Alias: the behavior it lowers to and the fixed [slot, constant] fields. */
    alias?: { target: string; targetId: number; fixed: [string, string][] }
}

export type CatalogTableEditor = 'collection' | 'bindings' | 'keymap'

export interface CatalogTable {
    /** Collection name (KeyboardService.behaviorEditing). */
    key: string
    /** REMAPPR_TBL_<table> and its blob table ID. */
    table: string
    id: number
    family: string
    editor: CatalogTableEditor
    summary: string
    /** GET_TABLE_LIMITS resource IDs this table may report. */
    resources: number[]
    /** False when GET_TABLE_LIMITS never lists the table, so a missing record
     *  proves nothing about it. */
    listed: boolean
}

export interface CatalogData {
    schema: number
    outputs: CatalogOutput[]
    families: string[]
    resources: Record<string, number>
    /** Largest value per parameter type; null where it depends on the image. */
    paramMax: Record<string, number | null>
    behaviors: CatalogBehavior[]
    tables: CatalogTable[]
}

export const BEHAVIOR_CATALOG: CatalogData = CATALOG_DATA

const byId = new Map(BEHAVIOR_CATALOG.behaviors.map((b) => [b.id, b]))
const byName = new Map(BEHAVIOR_CATALOG.behaviors.map((b) => [b.name, b]))
const tableByKeyMap = new Map(BEHAVIOR_CATALOG.tables.map((t) => [t.key, t]))

export const catalogById = (id: number): CatalogBehavior | undefined => byId.get(id)

/** Look up by keymap token, with or without the leading `&`. */
export const catalogByName = (name: string): CatalogBehavior | undefined =>
    byName.get(name.startsWith('&') ? name.slice(1) : name)

export const tableByKey = (key: string): CatalogTable | undefined => tableByKeyMap.get(key)

/** Every rule table, in catalog order. */
export const catalogTables = (): readonly CatalogTable[] => BEHAVIOR_CATALOG.tables

/** The behavior a keymap token really runs: an alias resolves to its target with
 *  the alias's fixed fields; any other behavior is its own target. */
export function resolveAlias(b: CatalogBehavior): {
    target: CatalogBehavior
    fixed: [string, string][]
} {
    if (!b.alias) return { target: b, fixed: [] }
    const target = byId.get(b.alias.targetId)
    if (!target) throw new Error(`alias &${b.name} targets unknown behavior ${b.alias.targetId}`)
    return { target, fixed: b.alias.fixed }
}

/** Behaviors whose definitions live in rule table `key`. */
export const behaviorsOfTable = (key: string): CatalogBehavior[] =>
    BEHAVIOR_CATALOG.behaviors.filter((b) => b.table === key)
