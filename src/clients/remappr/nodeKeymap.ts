// Pattern check: Facade (Tier 1) — applied — NodeKeymap is the one object a
// mouse or joystick service holds for its engine keymap: the draft, the
// behaviorEditing host and the layered button map; the blob helpers are pure
// functions beside it.
//
// Behavior-editing plan v3 §1 (button contract) and the one edit path: a mouse
// or joystick whose image has the behavior engine keeps an ordinary keymap
// (layers, behaviors, macros, rules) in the same config blob as its device
// tables. Position N is button N, the numbering TBL_ACTION_BINDING already
// uses. The device settings and the keymap are two documents over one blob:
// a save compiles both and writes them in one push, and a save of either one
// keeps every table of the other (and every table nobody models) as read.

import type { BehaviorCollection, BehaviorLimit } from '../../behaviorEditing'
import type { CanonAction, ConfigKeymap } from '../../config'
import type { ConfigDevice } from '../../config/device'
import { buildRemapprBlob, checkDirectCombos, type RemapprCompileLimits } from '../../config/compilers/remappr'
import { BLOB_HEADER_LEN, crc32, TableId } from '../../config/compilers/remappr/blobWriter'
import {
    DecodeCode,
    decodeCodeLabel,
    decodeRemapprBlob,
    readBlobFrames,
    type TableFrame,
} from '../../config/compilers/remappr/decode'
import { type Diagnostic, DiagnosticBag } from '../../config/diagnostics'
import type { NodeBlocks } from '../../config/positions'
import type { TableLimits, UsageReport } from '../../config/compilers/remappr/usage'
import { ProtocolError } from '../../errors'
import { alignKeys, type BehaviorDoc, type EntityKeys, initKeys, type Snapshot } from './behaviorDocument'
import { RemapprBehaviorEditing } from './behaviorEditing'
import { makeKeylessConfig } from './configRead'
import { collectionAvailable, collectionTables, compilerLimits } from './editorLimits'
import type { BehaviorFamilies, TableLimitRecord } from './protocol'

/* ── one blob, two documents ─────────────────────────────────────────────── */

/** Tables the device document (config/device.ts) writes. Everything else in a
 *  mouse or joystick blob is the keymap's or nobody's. */
const DEVICE_TABLES: ReadonlySet<number> = new Set([
    TableId.Personality,
    TableId.Dongle,
    TableId.Mouse,
    TableId.ActionBinding,
    TableId.Radio,
    TableId.Sensor,
    TableId.Joystick,
    TableId.Power,
    TableId.Display,
])

function framesOf(blob: Uint8Array, what: string): TableFrame[] {
    const parsed = readBlobFrames(blob)
    if (parsed.code !== DecodeCode.OK) {
        throw new ProtocolError(`${what} could not be read (${decodeCodeLabel(parsed.code)})`)
    }
    return parsed.frames
}

const frameBytes = (b: Uint8Array, t: TableFrame): Uint8Array => b.subarray(t.start - 8, t.end)

/** A blob with `header`'s header and `frames` (whole frames, in order); body
 *  length and CRC recomputed. */
function assemble(header: Uint8Array, frames: readonly Uint8Array[]): Uint8Array {
    const bodyLen = frames.reduce((n, f) => n + f.length, 0)
    const out = new Uint8Array(BLOB_HEADER_LEN + bodyLen)
    out.set(header.subarray(0, BLOB_HEADER_LEN), 0)
    let off = BLOB_HEADER_LEN
    for (const f of frames) {
        out.set(f, off)
        off += f.length
    }
    const dv = new DataView(out.buffer)
    dv.setUint32(12, bodyLen, true)
    dv.setUint32(16, crc32(out.subarray(BLOB_HEADER_LEN)), true)
    return out
}

const personalityByte = (b: Uint8Array, frames: TableFrame[]): number | undefined => {
    const t = frames.find((f) => f.id === TableId.Personality)
    return t && t.end > t.start ? b[t.start] : undefined
}

/**
 * The blob to push: every table `device` (the compiled device document) holds,
 * then the keymap's tables — from `keymap` (a compiled keymap) when the keymap
 * changed, else from `original` (the blob on the device) byte for byte — and
 * every other table of `original` nobody models. A device table always comes
 * from `device`. An `original` for another personality is carried only with
 * `anyPersonality` (GET_LIMITS bit 25: the node takes either).
 */
export function mergeNodeBlob(
    device: Uint8Array,
    original: Uint8Array | undefined,
    keymap?: Uint8Array,
    anyPersonality = false,
): Uint8Array {
    const own = framesOf(device, 'the compiled settings')
    const ownFrames = own.map((t) => frameBytes(device, t))
    const rest = (b: Uint8Array, frames: TableFrame[]): Uint8Array[] =>
        frames.filter((t) => !DEVICE_TABLES.has(t.id)).map((t) => frameBytes(b, t))
    if (keymap) {
        return assemble(device, [...ownFrames, ...rest(keymap, framesOf(keymap, 'the compiled keymap'))])
    }
    if (!original?.length) return device
    const from = framesOf(original, "the device's config")
    if (!anyPersonality && personalityByte(original, from) !== personalityByte(device, own)) return device
    return assemble(device, [...ownFrames, ...rest(original, from)])
}

export interface NodeKeymapRead {
    /** The engine keymap; absent when the blob has none (engine idle: every
     *  button native). */
    keymap?: ConfigKeymap
    /** Set when the blob has keymap tables this client cannot decode: the
     *  keymap is then read-only and a save carries it byte for byte. */
    unreadable?: string
}

/** The keymap half of a mouse or joystick blob. */
export function readNodeKeymap(blob: Uint8Array): NodeKeymapRead {
    if (!blob.length) return {}
    const frames = framesOf(blob, "the device's config")
    const keymapFrames = frames.filter((t) => !DEVICE_TABLES.has(t.id))
    if (!keymapFrames.some((t) => t.id === TableId.Layer)) return {}
    const decoded = decodeRemapprBlob(assemble(blob, keymapFrames.map((t) => frameBytes(blob, t))))
    if (decoded.code === DecodeCode.OK && decoded.config) return { keymap: decoded.config }
    return {
        unreadable:
            `The button keymap on this device could not be read (${decodeCodeLabel(decoded.code)}), ` +
            'so it is shown read-only; saving the settings keeps it as it is.',
    }
}

/** Whether carrying `blob`'s keymap byte for byte would lose data: a private
 *  macro reads back with its steps blanked. */
export function keymapCarryRefusal(blob: Uint8Array): string | undefined {
    const { keymap } = readNodeKeymap(blob)
    const m = keymap?.macros?.find((x) => x._redacted)
    return m
        ? `macro "${m.id}" is private and the device does not return its steps, so saving ` +
              'would erase them; enter its steps again in the macro editor first'
        : undefined
}

/** What the keymap compile checks against: the build's bounds and limits. */
export interface NodeCompileOpts {
    limits?: RemapprCompileLimits
    tableLimits?: TableLimits
    /** The buttons with a direct action (directOf). */
    direct?: ReadonlySet<number>
    blocks?: NodeBlocks
}

/** Compile `keymap` for a node blob; an error diagnostic throws. `carryFrom`
 *  keeps the tables of the blob on the device the keymap does not model. */
export function compileNodeKeymap(
    keymap: ConfigKeymap,
    opts: NodeCompileOpts & { configVersion: number; carryFrom?: Uint8Array },
): Uint8Array {
    const { blob, diagnostics } = buildRemapprBlob(keymap, opts)
    refuseErrors(diagnostics)
    return blob
}

function refuseErrors(diagnostics: readonly Diagnostic[]): void {
    const errors = diagnostics.filter((d) => d.level === 'error')
    if (errors.length) {
        throw new ProtocolError(`The button keymap cannot be saved: ${errors.map((d) => d.message).join('; ')}`)
    }
}

/** What the device document says about the buttons a keymap is for: which have
 *  a direct action, and whose buttons they are (every position is one). */
export function directOf(config: ConfigDevice): { direct: ReadonlySet<number>; blocks: NodeBlocks } {
    const { personality, mouse, joystick, actionBindings } = config
    const named = directPositions((personality === 'joystick' ? joystick : mouse)?.buttonActions)
    return {
        direct: new Set([...named, ...(actionBindings ?? []).map((b) => b.position)]),
        blocks: personality === 'joystick' ? { gamepad: 0 } : { pointer: 0 },
    }
}

/** `doc` without the `actionBindings` of the buttons that just got another action. */
export function dropReplaced(doc: ConfigDevice, changed: (position: number) => boolean): ConfigDevice {
    if (!doc.actionBindings?.some((b) => changed(b.position))) return doc
    const { actionBindings, ...rest } = doc
    const kept = actionBindings.filter((b) => !changed(b.position))
    return kept.length ? { ...rest, actionBindings: kept } : rest
}

/** Refuse `config` over a keymap with a combo on a button it gives a direct action. */
export function refuseDirectCombos(keymap: ConfigKeymap | undefined, config: ConfigDevice): void {
    const { direct, blocks } = directOf(config)
    const diag = new DiagnosticBag()
    if (keymap) checkDirectCombos(keymap, direct, blocks, diag)
    refuseErrors(diag.all)
}

/* ── the keymap draft ────────────────────────────────────────────────────── */

/** What the device reports about its engine (GET_KEYMAP_BOUNDS, GET_TABLE_LIMITS). */
export interface NodeKeymapOpts {
    /** Engine positions (GET_KEYMAP_BOUNDS num_positions): one per button. */
    positions: number
    /** Layer slots (GET_KEYMAP_BOUNDS max_layers). */
    maxLayers: number
    /** A complete GET_TABLE_LIMITS listing; absent = limits unknown. */
    tableLimits?: readonly TableLimitRecord[]
    /** GET_LIMITS behavior families, the fallback when limits are unknown. */
    families?: BehaviorFamilies | null
    /** Behavior ids the image has built (GET_BEHAVIORS); absent = unknown. */
    builtBehaviorIds?: ReadonlySet<number>
    /** GET_LIMITS feature bits (a macro call needs Feature.MACRO_CALL). */
    featureBitmask?: number
}

/** One layer of the button map: position N = button N. */
export interface NodeButtonLayer {
    name: string
    bindings: CanonAction[]
}

/** The layered button map of an engine-capable mouse or joystick. Every edit
 *  is staged with the settings and saved by the service's commit(). */
export interface NodeButtonMapApi {
    readonly positions: number
    readonly maxLayers: number
    readOnly(): boolean
    /** Every layer, base first; [] while the device holds no keymap (each
     *  button native). The first edit starts one base layer of `transparent`
     *  (= native) bindings. */
    layers(): NodeButtonLayer[]
    /** Positions a direct action (TBL_ACTION_BINDING) owns: it wins over every
     *  layer, so those bindings are shadowed. */
    shadowed(): ReadonlySet<number>
    setBinding(layer: number, position: number, action: CanonAction): void
    /** Add a layer of `transparent` bindings; returns its index. */
    addLayer(name?: string): number
    /** Remove a layer above the base. A layer action naming it is left for
     *  validate() to flag. */
    removeLayer(layer: number): void
    onChanged(cb: () => void): () => void
}

const RESOURCE_LABEL = [
    'entries',
    'children',
    'per entry',
    'depth',
    'recording slots',
    'recording length',
    'layer stack',
    'format version',
]
const UNIT: BehaviorLimit['unit'][] = ['count', 'bytes', 'depth']
/** GET_TABLE_LIMITS resource 7: a format version, not a capacity. */
const FORMAT_VERSION_RESOURCE = 7

/** Stable JSON (sorted keys), so equal documents compare equal. */
function stableJson(v: unknown): string {
    return JSON.stringify(v, (_k, x: unknown) =>
        x && typeof x === 'object' && !Array.isArray(x)
            ? Object.fromEntries(
                  Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
              )
            : x,
    )
}

const transparent = (n: number): CanonAction[] =>
    Array.from({ length: n }, () => ({ type: 'transparent' }) as CanonAction)

export class NodeKeymap {
    readonly behaviorEditing: RemapprBehaviorEditing
    readonly buttons: NodeButtonMapApi
    private stored: ConfigKeymap | undefined
    private storedKeys: EntityKeys | undefined
    private draft: Snapshot | null = null
    private unreadable: string | undefined
    private loaded = false
    private rev = 0
    /** The draft's measured usage, for the revision it was measured at. */
    private measured: { rev: number; usage?: UsageReport } | null = null
    private readonly listeners = new Set<() => void>()

    constructor(
        private readonly opts: NodeKeymapOpts & {
            name: string
            writable: boolean
            /** The device draft: its direct actions own their buttons. */
            device: () => ConfigDevice | null
            /** Called after every keymap edit, discard or load. */
            onChange: () => void
        },
    ) {
        const self = this
        this.behaviorEditing = new RemapprBehaviorEditing({
            // Read-only until the keymap is read.
            get readOnly() {
                return self.readOnly()
            },
            current: () => this.current(),
            replace: (next) => this.replace(next),
            revision: () => this.rev,
            supported: (c) => this.supported(c),
            limits: (c) => this.limits(c),
            compile: (doc) => this.compile(doc),
        })
        this.buttons = this.buttonApi()
    }

    /** Read-only until loaded, on a read-only view, or over an unreadable keymap. */
    readOnly(): boolean {
        return !this.opts.writable || !this.loaded || this.unreadable !== undefined
    }

    /** What the compile checks against on this build. */
    compileOpts(): NodeCompileOpts {
        const tableLimits = compilerLimits(this.opts.tableLimits)
        return {
            limits: {
                maxPositions: this.opts.positions,
                ...(this.opts.featureBitmask !== undefined ? { featureBitmask: this.opts.featureBitmask } : {}),
            },
            ...(tableLimits ? { tableLimits } : {}),
            ...this.directOpts(),
        }
    }

    private directOpts(): Partial<ReturnType<typeof directOf>> {
        const device = this.opts.device()
        return device ? directOf(device) : {}
    }

    /** Take the keymap read off the device (drops any draft). */
    load(read: NodeKeymapRead): void {
        this.stored = read.keymap
        this.storedKeys = read.keymap ? initKeys(read.keymap) : undefined
        this.unreadable = read.unreadable
        this.draft = null
        this.loaded = true
        this.changed()
    }

    pending(): boolean {
        return this.draft !== null && stableJson(this.draft.doc) !== stableJson(this.stored ?? null)
    }

    /** The keymap a save writes; undefined when unchanged (the save then
     *  carries the device's keymap tables as read). */
    toWrite(): Snapshot | undefined {
        return this.pending() ? this.draft! : undefined
    }

    /** The save landed: `written` (what toWrite() gave it) is the stored keymap
     *  now. A draft edited since stays. */
    committed(written: Snapshot | undefined): void {
        if (written) {
            this.stored = written.doc
            this.storedKeys = written.keys
        } else if (!this.draft) return
        if (!this.pending()) this.draft = null
        this.changed()
    }

    discard(): void {
        if (!this.draft) return
        this.draft = null
        this.changed()
    }

    private base(): BehaviorDoc {
        const doc = makeKeylessConfig(this.opts.name)
        return { ...doc, layers: [{ name: 'Base', bindings: transparent(this.opts.positions) }] }
    }

    private current(): Snapshot {
        if (this.draft) return this.draft
        const doc = this.stored ?? this.base()
        return { doc, keys: this.storedKeys ?? initKeys(doc) }
    }

    private replace(next: Snapshot): void {
        if (this.readOnly()) throw new ProtocolError('The button keymap is read-only here.')
        this.draft = { doc: next.doc, keys: alignKeys(next.doc, next.keys) }
        this.changed()
    }

    private changed(): void {
        this.rev++
        this.opts.onChange()
        for (const cb of [...this.listeners]) cb()
    }

    private supported(c: BehaviorCollection): boolean | undefined {
        const { builtBehaviorIds, tableLimits, families } = this.opts
        return collectionAvailable(c, builtBehaviorIds, tableLimits, families)
    }

    private limits(c: BehaviorCollection): BehaviorLimit[] | undefined {
        const table = collectionTables[c]
        const recs = this.opts.tableLimits
        if (!recs || table === undefined) return undefined
        if (this.measured?.rev !== this.rev) {
            try {
                const { usage } = buildRemapprBlob(this.current().doc, { configVersion: 1, ...this.compileOpts() })
                this.measured = { rev: this.rev, usage }
            } catch {
                this.measured = { rev: this.rev }
            }
        }
        const measures = this.measured.usage?.resources
        return recs
            .filter((r) => r.table === table && r.resource !== FORMAT_VERSION_RESOURCE)
            .sort((a, b) => a.resource - b.resource)
            .map((r) => {
                const m = measures?.find((x) => x.table === table && x.resource === r.resource)
                return {
                    resource: r.resource,
                    label: m?.label ?? RESOURCE_LABEL[r.resource] ?? `resource ${r.resource}`,
                    unit: UNIT[r.unit] ?? 'count',
                    max: r.max,
                    used: m?.used ?? null,
                }
            })
    }

    private compile(doc: BehaviorDoc): readonly Diagnostic[] {
        try {
            return buildRemapprBlob(doc, { configVersion: 1, ...this.compileOpts() }).diagnostics
        } catch (e) {
            return [{ level: 'error', message: (e as Error).message, path: [] }]
        }
    }

    private buttonApi(): NodeButtonMapApi {
        const edit = (fn: (doc: BehaviorDoc) => BehaviorDoc): void => {
            const snap = this.current()
            const doc = fn(structuredClone(snap.doc))
            this.replace({ doc, keys: snap.keys })
        }
        const layerAt = (doc: BehaviorDoc, layer: number) => {
            const l = doc.layers[layer]
            if (!l) throw new ProtocolError(`No layer ${layer}`)
            return l
        }
        const { positions, maxLayers } = this.opts
        return {
            positions,
            maxLayers,
            readOnly: () => this.readOnly(),
            layers: () =>
                (this.draft?.doc ?? this.stored)?.layers.map((l) => ({
                    name: l.name,
                    bindings: structuredClone(l.bindings),
                })) ?? [],
            shadowed: () => this.directOpts().direct ?? new Set(),
            setBinding: (layer, position, action) => {
                if (position < 0 || position >= positions) {
                    throw new ProtocolError(`No button at position ${position}`)
                }
                edit((doc) => {
                    const l = layerAt(doc, layer)
                    while (l.bindings.length < positions) l.bindings.push({ type: 'transparent' })
                    l.bindings[position] = action
                    return doc
                })
            },
            addLayer: (name) => {
                let index = -1
                edit((doc) => {
                    if (doc.layers.length >= maxLayers) {
                        throw new ProtocolError(`This device holds ${maxLayers} layers`)
                    }
                    index = doc.layers.length
                    doc.layers.push({ name: name ?? `Layer ${index}`, bindings: transparent(positions) })
                    return doc
                })
                return index
            },
            removeLayer: (layer) => {
                if (layer === 0) throw new ProtocolError('The base layer cannot be removed')
                edit((doc) => {
                    layerAt(doc, layer)
                    doc.layers.splice(layer, 1)
                    return doc
                })
            },
            onChanged: (cb) => {
                this.listeners.add(cb)
                return () => {
                    this.listeners.delete(cb)
                }
            },
        }
    }
}

/** Positions a direct action owns: each non-null entry of `buttonActions`. */
export function directPositions(buttonActions: readonly (object | null)[] | undefined): ReadonlySet<number> {
    return new Set((buttonActions ?? []).flatMap((a, i) => (a ? [i] : [])))
}
