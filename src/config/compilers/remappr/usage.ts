// Pattern check: no GoF pattern (-) — rejected — plain DTOs plus two pure
// functions (merge limits, build the report); one caller, the remappr compiler.
//
// Resource accounting for the remappr blob. The compiler measures what the
// compiled records take (after dedup, per-layer expansion, unbound
// definitions); this module sets each measure against the device's
// GET_TABLE_LIMITS record for the same (table, resource), or the firmware's
// default when the device reported none, and turns every overrun into an
// error the editors, export and commit share. One report, one count.

import type { DiagnosticBag } from '../../diagnostics'
import { TableId } from './blobWriter'

export type LimitUnit = 'count' | 'bytes' | 'depth'
export type LimitKind = 'pool' | 'per-item' | 'constraint'

/** GET_TABLE_LIMITS resource ids. */
export const Resource = {
    Primary: 0,
    Children: 1,
    PerItemChildren: 2,
    Depth: 3,
    RecordingSlots: 4,
    RecordingLength: 5,
    LayerStack: 6,
    FormatVersion: 7,
} as const

/** Table 0 in a limit record: a constraint spanning tables. */
export const GLOBAL_TABLE = 0

/** One GET_TABLE_LIMITS record. */
export interface TableLimit {
    table: number
    resource: number
    unit: LimitUnit
    kind: LimitKind
    max: number
}

/** A parsed GET_TABLE_LIMITS listing. `complete` only when every page was read
 *  and understood: then a rule table with no record is absent from the image. */
export interface TableLimits {
    complete: boolean
    records: readonly TableLimit[]
}

export interface ResourceUsage {
    table: number
    resource: number
    unit: LimitUnit
    kind: LimitKind
    /** pool: total; per-item: the largest item; constraint: the worst value. */
    used: number
    max: number | null
    source: 'device' | 'default' | 'unknown'
    label: string
    collection?: string
    /** The entity that sets `used` (per-item / constraint). */
    entity?: string
    path?: (string | number)[]
}

export interface UsageReport {
    /** Final blob bytes, before flash alignment. */
    bytes: number
    /** Emitted table id → version. */
    tableVersions: Record<number, number>
    resources: ResourceUsage[]
    /** Nothing is over a known maximum and every emitted table is supported. */
    fits: boolean
}

/** What the compiler measured; `defaultMax` is the firmware's stock value. */
export interface Measure {
    table: number
    resource: number
    unit: LimitUnit
    kind: LimitKind
    used: number
    label: string
    collection?: string
    entity?: string
    path?: (string | number)[]
    defaultMax?: number
    /** The compiler already reported an overrun itself (a check with its own
     *  wording), so the report only records it. */
    checked?: boolean
    /** The message for an overrun; default "the config takes N label; …". */
    over?: (used: number, max: number) => string
}

/** Rule tables with an engine pool: a complete listing without them means the
 *  image cannot hold them. Core tables (layer, behavior, binding, names, parts)
 *  are always decodable and the definition directory is client-only. */
const OPTIONAL_ENGINE_TABLES: ReadonlySet<number> = new Set([
    TableId.Combo,
    TableId.Macro,
    TableId.Subs,
    TableId.Conditional,
    TableId.KeyOverride,
    TableId.Leader,
    TableId.Poshold,
    TableId.Encoder,
    TableId.Autocorrect,
    TableId.Slider,
    TableId.AltRepeat,
])

const TABLE_NAME: Record<number, string> = Object.fromEntries(
    Object.entries(TableId).map(([name, id]) => [id, name]),
)

/** The device's limit for (table, resource), if it reported one. With several
 *  (the contract allows it), the smallest applies. */
export function deviceLimit(
    limits: TableLimits | undefined,
    table: number,
    resource: number,
): TableLimit | undefined {
    let best: TableLimit | undefined
    for (const r of limits?.records ?? [])
        if (r.table === table && r.resource === resource && (!best || r.max < best.max)) best = r
    return best
}

/** "12/128 combo key slots" (or "12/? …" when the maximum is unknown). */
export function formatUsage(u: ResourceUsage): string {
    return `${u.used}/${u.max ?? '?'} ${u.label}`
}

/**
 * The usage report for `measures` against `limits`, adding an error to `diag`
 * for every overrun and every emitted table the image does not support.
 */
export function buildUsage(
    measures: readonly Measure[],
    limits: TableLimits | undefined,
    tableVersions: Record<number, number>,
    bytes: number,
    diag: DiagnosticBag,
): UsageReport {
    let fits = true
    const resources: ResourceUsage[] = []
    const all: Measure[] = [
        ...measures,
        {
            table: GLOBAL_TABLE,
            resource: Resource.Primary,
            unit: 'bytes',
            kind: 'pool',
            used: bytes,
            label: 'config bytes',
        },
    ]
    for (const m of all) {
        const dev = deviceLimit(limits, m.table, m.resource)
        const max = dev?.max ?? m.defaultMax ?? null
        const source = dev ? 'device' : m.defaultMax !== undefined ? 'default' : 'unknown'
        resources.push({
            table: m.table,
            resource: m.resource,
            unit: dev?.unit ?? m.unit,
            kind: dev?.kind ?? m.kind,
            used: m.used,
            max,
            source,
            label: m.label,
            ...(m.collection ? { collection: m.collection } : {}),
            ...(m.entity ? { entity: m.entity } : {}),
            ...(m.path ? { path: m.path } : {}),
        })
        if (max === null || m.used <= max) continue
        fits = false
        if (m.checked) continue
        const message =
            m.over?.(m.used, max) ?? `the config takes ${m.used} ${m.label}; a device holds ${max}`
        diag.error(message, m.path ?? [m.collection ?? ''], {
            ...(m.entity ? { entity: m.entity } : {}),
            required: m.used,
            available: max,
            table: m.table,
            resource: m.resource,
        })
    }
    for (const [idStr, version] of Object.entries(tableVersions)) {
        const id = Number(idStr)
        const name = TABLE_NAME[id] ?? `table ${id}`
        const fmt = deviceLimit(limits, id, Resource.FormatVersion)
        const absent =
            limits?.complete === true &&
            OPTIONAL_ENGINE_TABLES.has(id) &&
            !limits.records.some((r) => r.table === id)
        if (absent) {
            fits = false
            diag.error(`this device's firmware has no ${name} table, so it cannot store this`, [], {
                table: id,
                resource: Resource.Primary,
                required: 1,
                available: 0,
            })
        } else if (fmt && version > fmt.max) {
            fits = false
            diag.error(
                `${name} needs table version ${version}; this device's firmware reads up to ${fmt.max}`,
                [],
                {
                    table: id,
                    resource: Resource.FormatVersion,
                    required: version,
                    available: fmt.max,
                },
            )
        }
    }
    return { bytes, tableVersions, resources, fits }
}
