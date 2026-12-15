// Pattern check: no GoF pattern (-) — rejected — one snapshot record built by one
// async function, with pure query functions over it; no abstraction family.
//
// Behavior-editing plan v3 §2–§3: one capability snapshot per target node,
// firmware build, configuration revision and output route. It answers "what
// could I build, what is installed, can this run, which rules exist, can I
// edit here, will it fit" from the generated catalog plus what the device
// reports. Unknown never collapses into absent: a failed or unsupported read
// leaves that answer `unknown`, and a retryable failure is listed in `errors`.

import {
    BEHAVIOR_CATALOG,
    type CatalogBehavior,
    type CatalogTable,
    behaviorsOfTable,
    catalogById,
    catalogByName,
    catalogTables,
    resolveAlias,
    tableByKey,
} from './behaviorCatalog'
import {
    type BehaviorInventoryResult,
    installedState,
    outputsMissing,
    readBehaviorInventory,
} from './behaviorInventory'
import { type DiscoveryResult, discover, verbServed } from './discovery'
import {
    BEHAVIOR_FAMILY_BIT,
    type BehaviorFamily,
    KeyboardVerb,
    type KeymapBounds,
    LimitResource,
    Namespace,
    parseKeymapBounds,
    PERIPHERAL_KINDS,
    Status,
    type TableLimitRecord,
    bitmaskHas,
    BEHAVIOR_OUTPUT_NAMES,
} from './protocol'
import { type OpSupportResult, peripheralAvailable, readOpSupport } from './opSupport'
import { type RemapprRpc, RELAY_READ_RETRIES } from './rpc'
import { limitOf, limitsOfTable, readTableLimits, tableListed, type TableLimitsResult } from './tableLimits'

export type Output = (typeof BEHAVIOR_OUTPUT_NAMES)[number]

export interface CapabilitySnapshot {
    /** Changes when the target, firmware build, configuration revision or what
     *  the device reports changes. Compare with {@link sameSnapshot}. */
    key: string
    targetNode: number
    discovery: DiscoveryResult
    /** Caller-supplied revision of the active configuration (for example a CRC
     *  or version); it joins `key`. */
    revision: string
    behaviors: BehaviorInventoryResult
    limits: TableLimitsResult
    keymapBounds?: KeymapBounds
    /** Outputs a built behavior reports as missing. An output absent from this
     *  set is not proven present. */
    outputsMissing: ReadonlySet<Output>
    /** Operation support (KEYBOARD 0x48): which peripheral kinds a driver in this
     *  build handles. Unknown on firmware without the verb. */
    ops: OpSupportResult
    /** Retryable read failures; each leaves its answer unknown, never empty. */
    errors: string[]
}

function fnv(text: string): string {
    let h = 0x811c9dc5
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0
    return h.toString(16)
}

function snapshotKey(s: Omit<CapabilitySnapshot, 'key'>): string {
    const di = s.discovery.deviceInfo
    const build = JSON.stringify([
        s.behaviors.status === 'known'
            ? s.behaviors.entries.map((e) => [e.id, e.built, e.missing.join('+')])
            : s.behaviors.status,
        s.limits.status === 'known' ? s.limits.records.map((r) => [r.table, r.resource, r.max]) : s.limits.status,
        s.ops.status === 'known' ? s.ops.records.map((r) => [r.domain, r.op, r.available]) : s.ops.status,
    ])
    return [
        `node${s.targetNode}`,
        `fw${di.fwMajor}.${di.fwMinor}.${di.fwPatch}`,
        `hw${di.hwRev}`,
        `cfg${di.configVersion}`,
        `rev${s.revision}`,
        fnv(build),
    ].join('|')
}

/** True when both snapshots describe the same target, build, revision and route. */
export const sameSnapshot = (a: CapabilitySnapshot, b: CapabilitySnapshot): boolean => a.key === b.key

/** Read everything the editor needs to know about one node. Reuses `discovery`
 *  when the caller already ran it. A failed read never throws and never reads
 *  as empty: see `errors` and each result's `status`. */
export async function discoverCapabilities(
    rpc: RemapprRpc,
    opts: { targetNode?: number; discovery?: DiscoveryResult; revision?: string | number } = {},
): Promise<CapabilitySnapshot> {
    const targetNode = opts.targetNode ?? 0
    const discovery = opts.discovery ?? (await discover(rpc, { targetNode }))
    const behaviors = await readBehaviorInventory(rpc, { targetNode, discovery })
    const limits = await readTableLimits(rpc, { targetNode, discovery })
    const ops = await readOpSupport(rpc, { targetNode, discovery })
    const keymapBounds = await readKeymapBounds(rpc, targetNode, discovery)
    const errors: string[] = []
    if (behaviors.status === 'unknown' && (behaviors.reason === 'failed' || behaviors.reason === 'inconsistent')) {
        errors.push(`behaviors: ${behaviors.detail}`)
    }
    if (limits.status === 'unknown' && (limits.reason === 'failed' || limits.reason === 'inconsistent')) {
        errors.push(`limits: ${limits.detail}`)
    }
    if (ops.status === 'unknown' && (ops.reason === 'failed' || ops.reason === 'inconsistent')) {
        errors.push(`ops: ${ops.detail}`)
    }
    const rest = {
        targetNode,
        discovery,
        revision: String(opts.revision ?? discovery.deviceInfo.configVersion),
        behaviors,
        limits,
        ...(keymapBounds ? { keymapBounds } : {}),
        outputsMissing: outputsMissing(behaviors),
        ops,
        errors,
    }
    return { ...rest, key: snapshotKey(rest) }
}

async function readKeymapBounds(
    rpc: RemapprRpc,
    targetNode: number,
    discovery: DiscoveryResult,
): Promise<KeymapBounds | undefined> {
    if (verbServed(discovery, Namespace.KEYBOARD, KeyboardVerb.GET_KEYMAP_BOUNDS) === 'no') return undefined
    try {
        const r = await rpc.callUniversalPlain(
            Namespace.KEYBOARD,
            KeyboardVerb.GET_KEYMAP_BOUNDS,
            undefined,
            { targetNode, retries: RELAY_READ_RETRIES },
        )
        return r.status === Status.OK ? parseKeymapBounds(r.data) : undefined
    } catch {
        return undefined
    }
}

/* ── can this binding run here? ─────────────────────────────────────────── */

export type BindRefusal =
    | 'unknown-behavior'
    | 'not-built'
    | 'output-missing'
    | 'param-range'
    | 'param-count'
    | 'op-unavailable'

export type BindCheck =
    | { ok: true; /** The device could not confirm it (inventory unknown). */ unverified?: boolean }
    | { ok: false; reason: BindRefusal; detail: string; missing?: Output[] }

/** Whether behavior `idOrName` (an alias resolves to its target and fixed
 *  fields) can be bound on this node, with `params` by name, checking the
 *  built flag, the host outputs it needs and each parameter's range. */
export function canBind(
    snap: CapabilitySnapshot,
    idOrName: number | string,
    params: Readonly<Record<string, number>> = {},
): BindCheck {
    const entry = typeof idOrName === 'number' ? catalogById(idOrName) : catalogByName(idOrName)
    if (!entry) return { ok: false, reason: 'unknown-behavior', detail: `no behavior ${idOrName}` }
    const { target, fixed } = resolveAlias(entry)
    const state = installedState(snap.behaviors, target.id)
    if (state === 'absent' || state === 'missing') {
        return { ok: false, reason: 'not-built', detail: `&${target.name} is not built into this image` }
    }
    const inv = snap.behaviors.status === 'known' ? snap.behaviors.entries.find((e) => e.id === target.id) : undefined
    const missing = (inv?.missing ?? target.requires.filter((o) => snap.outputsMissing.has(o))) as Output[]
    if (missing.length) {
        return { ok: false, reason: 'output-missing', detail: `needs the ${missing.join(', ')} output`, missing }
    }
    const bad = checkParams(snap, entry, params)
    if (bad) return bad
    // A generic peripheral handler alone cannot promise haptic, joystick or MIDI.
    const kind = target.name === 'peripheral' ? fixed.find(([slot]) => slot === 'tap')?.[1] : undefined
    if (kind && peripheralAvailable(snap.ops, kind as (typeof PERIPHERAL_KINDS)[number]) === 'no') {
        return { ok: false, reason: 'op-unavailable', detail: `no ${kind.toLowerCase()} driver in this build` }
    }
    return state === 'unknown' ? { ok: true, unverified: true } : { ok: true }
}

function paramMax(snap: CapabilitySnapshot, type: string): number | null {
    const fixedMax = BEHAVIOR_CATALOG.paramMax[type]
    if (fixedMax !== null && fixedMax !== undefined) return fixedMax
    if (type === 'layer') return snap.keymapBounds ? snap.keymapBounds.maxLayers - 1 : null
    if (type === 'macro_slot') {
        const slots = limitOf(snap.limits, tableByKey('macros')?.id ?? -1, LimitResource.RECORDING_SLOTS)
        return slots === undefined ? null : slots - 1
    }
    return null
}

function checkParams(
    snap: CapabilitySnapshot,
    entry: CatalogBehavior,
    params: Readonly<Record<string, number>>,
): BindCheck | undefined {
    for (const p of entry.params) {
        const v = params[p.name]
        if (v === undefined) {
            if (!p.optional) {
                return { ok: false, reason: 'param-count', detail: `&${entry.name} needs ${p.name}` }
            }
            continue
        }
        const max = paramMax(snap, p.type)
        if (!Number.isInteger(v) || v < 0 || (max !== null && v > max)) {
            return {
                ok: false,
                reason: 'param-range',
                detail: `${p.name} ${v} is outside 0..${max ?? 'the image limit'} for &${entry.name}`,
            }
        }
    }
    const extra = Object.keys(params).filter((k) => !entry.params.some((p) => p.name === k))
    if (extra.length) return { ok: false, reason: 'param-count', detail: `&${entry.name} has no ${extra.join(', ')}` }
    return undefined
}

/* ── which rule tables exist and are editable? ──────────────────────────── */

export type TableState = 'supported' | 'unsupported' | 'unknown'

export interface TableSupport {
    key: string
    state: TableState
    /** Why `unsupported` or `unknown`, in plain words. */
    reason?: string
    family: string
    /** Every limit the device reports for the table, primary first. Empty when
     *  limits are unknown. */
    limits: TableLimitRecord[]
    /** Primary capacity (entries); null when unknown. Zero is a real limit. */
    capacity: number | null
}

function familyOff(snap: CapabilitySnapshot, family: string): boolean {
    const f = snap.discovery.limits
    if (!f?.families || family === 'core') return false
    const name = family.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase()) as BehaviorFamily
    const bit = BEHAVIOR_FAMILY_BIT[name]
    return bit !== undefined && !bitmaskHas(f.featureBitmask, bit)
}

/** Whether rule table `key` (a catalog table key such as `combos`) exists on
 *  this node. A complete limits listing decides; without one, the behaviors
 *  that own the table decide when the inventory is known, and a family the
 *  device advertises as off rules it out. Anything else stays unknown. */
export function tableSupport(snap: CapabilitySnapshot, key: string): TableSupport {
    const t = tableByKey(key)
    if (!t) throw new Error(`unknown catalog table ${key}`)
    const base = { key, family: t.family, limits: limitsOfTable(snap.limits, t.id) }
    const capacity = (): number | null => limitOf(snap.limits, t.id) ?? null
    // An unlisted table has no pool of its own: a missing record proves nothing.
    const listed = t.listed ? tableListed(snap.limits, t.id) : 'unknown'
    const owners = behaviorsOfTable(key)
    const ownerStates = owners.map((b) => installedState(snap.behaviors, b.id))
    // A table whose owning behaviors are all known absent has nothing to bind it.
    const ownersGone = owners.length > 0 && ownerStates.every((s) => s === 'absent' || s === 'missing')
    if (listed === 'yes') {
        return ownersGone
            ? { ...base, state: 'unsupported', reason: 'its behavior is not built', capacity: capacity() }
            : { ...base, state: 'supported', capacity: capacity() }
    }
    if (listed === 'no') {
        return { ...base, state: 'unsupported', reason: 'this build does not list it', capacity: null }
    }
    if (familyOff(snap, t.family)) {
        return { ...base, state: 'unsupported', reason: `the ${t.family} family is not built`, capacity: null }
    }
    if (ownersGone) {
        return { ...base, state: 'unsupported', reason: 'its behavior is not built', capacity: null }
    }
    if (!t.listed && owners.some((b) => installedState(snap.behaviors, b.id) === 'built')) {
        return { ...base, state: 'supported', capacity: null }
    }
    const why =
        !t.listed
            ? 'the device reports no limits for this table'
            : snap.limits.status === 'unknown' && snap.limits.reason === 'failed'
            ? 'limits could not be read; retry'
            : 'this firmware does not report table limits'
    return { ...base, state: 'unknown', reason: why, capacity: null }
}

export interface EditorCapabilities {
    /** Show the collection sheet: something is supported, or content exists
     *  that needs inspection (`hasContent`). */
    sheet: boolean
    collections: TableSupport[]
    /** Discovery that failed and is worth a retry. */
    retryable: boolean
}

/** Per-collection support for every catalog collection. `hasContent` lists the
 *  collections that already hold entries (they stay inspectable even when the
 *  node cannot create more). */
export function editorCapabilities(
    snap: CapabilitySnapshot,
    hasContent: ReadonlySet<string> = new Set(),
): EditorCapabilities {
    const collections = catalogTables()
        .filter((t: CatalogTable) => t.editor === 'collection')
        .map((t) => tableSupport(snap, t.key))
    const sheet = collections.some((c) => c.state === 'supported' || hasContent.has(c.key))
    return { sheet, collections, retryable: snap.errors.length > 0 }
}
