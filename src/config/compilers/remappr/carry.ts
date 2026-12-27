// Pattern check: no GoF pattern (-) — rejected — a pure blob-splice function with
// two guard-clause refusals; one caller, no family of variants to abstract.
//
// Carry what the config does not model. A device's config is edited by
// decoding its blob, changing the config and compiling it again, so a table
// the decoder does not read into the config would be dropped by the first save.
// carryUnmodeledTables appends those tables, byte for byte, from the blob read
// off the device to the freshly compiled one. TBL_PART is the keymap's only in
// part (matrix timing, the shown displays' settings), so it is kept per entry.

import type { DiagnosticBag } from '../../diagnostics'
import {
    BLOB_HEADER_LEN,
    CLUSTER_PSK_LEN,
    crc32,
    type SensorTableEntry,
    TableId,
} from './blobWriter'
import type { AxesLayout } from '../../../clients/remappr/axesLayout'
import { DecodeCode, isKeyboardJoystick, readBlobFrames, type TableFrame } from './decode'
import { readDisplayTable } from './display'
import { AXIS_SHAPING_IDS, readJoystickTable } from './joystick'
import { MATRIX_TIMING_IDS } from './matrix'
import { mergePartEntries, readPartEntries } from './sensor'
import { sliderTableReadable } from './slider'

/** Tables the keymap decoder reads into the config and the compiler writes back
 *  from it. Every other table, the reserved and unknown ids included, is
 *  carried. */
const MODELED_TABLES: ReadonlySet<number> = new Set([
    TableId.Layer,
    TableId.Binding,
    TableId.Behavior,
    TableId.Subs,
    TableId.Combo,
    TableId.Macro,
    TableId.Names,
    TableId.Conditional,
    TableId.KeyOverride,
    TableId.Leader,
    TableId.Poshold,
    TableId.Encoder,
    TableId.Rgb,
    TableId.Mouse,
    TableId.Joystick,
    TableId.Personality,
    TableId.Cluster,
    TableId.LinkProfile,
    TableId.Radio,
    TableId.Power,
    TableId.ActionBinding,
    TableId.Autocorrect,
    TableId.Display,
    TableId.Slider,
    TableId.AltRepeat,
    TableId.DefDir,
])

/** Whether the config leaves this table of `blob` out, so it must be carried. */
export function isCarriedTable(blob: Uint8Array, t: TableFrame): boolean {
    if (!MODELED_TABLES.has(t.id)) return true
    if (t.id === TableId.Display) return !isShownDisplay(blob, t)
    if (t.id === TableId.Joystick) return !isKeyboardJoystick(readBlobFrames(blob).frames, t, blob)
    return t.id === TableId.Slider && !sliderTableReadable(blob, t)
}

/** A TBL_DISPLAY the decoder read into `node.displays`; any other (a newer
 *  version, a widget this client cannot show) is carried as read. So is an
 *  empty table (it clears the screens): `node.displays: []` writes none. */
function isShownDisplay(blob: Uint8Array, t: TableFrame): boolean {
    if (t.version !== 1) return false
    const shown = readDisplayTable(blob, t.start, t.end)
    return typeof shown === 'object' && shown.length > 0
}

const payload = (blob: Uint8Array, t: TableFrame): Uint8Array =>
    blob.subarray(t.start, t.end)

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean =>
    a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((v, i) => v === b[i])

/** A table that cannot be carried as read. Returns why, or null when it can. */
function carryRefusal(
    original: Uint8Array,
    t: TableFrame,
    behaviorsMatch: boolean,
): string | null {
    // The device zeroes the cluster key on read-back (§6 N5b). Carrying the
    // zeros would leave this node on a different key from the rest of the
    // cluster, and the client cannot author a key.
    if (
        t.id === TableId.ClusterSec &&
        payload(original, t).subarray(0, CLUSTER_PSK_LEN).every((b) => b === 0)
    ) {
        return (
            'the device has a cluster key, which cannot be read back, so saving ' +
            'would replace it with zeros'
        )
    }
    // Slider steps name BEHAVIOR-table indices, which a recompile renumbers
    // (only a table the decoder could not read into layers[].sliders is
    // carried).
    if (t.id === TableId.Slider && !behaviorsMatch) {
        return (
            'the device has slider bindings, which name keymap behaviors by ' +
            'index; they cannot be kept once the keymap changes'
        )
    }
    return null
}

/**
 * Append to `blob` every table of `original` (the blob read off the device) that
 * the config does not model and the compile did not write itself. A table the
 * compile wrote wins, since it comes from an edit. A table that cannot be
 * carried as read is an error diagnostic, which stops a commit.
 */
export function carryUnmodeledTables(
    blob: Uint8Array,
    original: Uint8Array,
    diag: DiagnosticBag,
    clusterKey?: ClusterKeyPlan,
    axes?: AxesLayout,
): Uint8Array {
    const from = readBlobFrames(original)
    const to = readBlobFrames(blob)
    if (from.code !== DecodeCode.OK || to.code !== DecodeCode.OK) {
        diag.error('the device config could not be re-read to keep its other tables')
        return blob
    }
    const written = new Set(to.frames.map((f) => f.id))
    const behaviors = (b: Uint8Array, frames: TableFrame[]): Uint8Array | undefined => {
        const t = frames.find((f) => f.id === TableId.Behavior)
        return t ? payload(b, t) : undefined
    }
    const behaviorsMatch = sameBytes(
        behaviors(original, from.frames),
        behaviors(blob, to.frames),
    )

    const extra: Uint8Array[] = []
    for (const t of from.frames) {
        if (t.id === TableId.Sensor) continue // per entry, below
        // A newer version than this client reads may name what a save rewrites:
        // neither carrying it as read nor replacing it is safe.
        if ((t.id === TableId.AltRepeat || t.id === TableId.DefDir) && t.version > 1) {
            diag.error(
                `table ${t.id}: the device config was saved by a newer app; update ` +
                    'this app before saving so nothing it stored is lost',
            )
            continue
        }
        if (!isCarriedTable(original, t) || written.has(t.id)) continue
        if (t.id === TableId.ClusterSec && clusterKey !== undefined) {
            // 'keep': the device's blanked copy, which a guarded save binds to
            // its stored key; a new key or 'drop' replaces or removes it.
            if (clusterKey === 'keep') extra.push(frameBytes(original, t))
            continue
        }
        const refusal = carryRefusal(original, t, behaviorsMatch)
        if (refusal) {
            diag.error(`table ${t.id}: ${refusal}`)
            continue
        }
        extra.push(frameBytes(original, t))
    }
    if (clusterKey instanceof Uint8Array) extra.push(clusterSecFrame(clusterKey))
    const part = partTableCarry(original, from.frames, blob, to.frames, axes)
    if (!part) return extra.length > 0 ? withFrames(blob, to.frames.map((f) => frameBytes(blob, f)), extra) : blob
    // In the compiled table's place, so that an unchanged config keeps its order.
    const at = to.frames.findIndex((f) => f.id === TableId.Sensor)
    if (at < 0 && part.frame) extra.push(part.frame)
    const kept = to.frames.flatMap((f, i) => (i !== at ? [frameBytes(blob, f)] : part.frame ? [part.frame] : []))
    return withFrames(blob, kept, extra)
}

/** What a save does with the device's TBL_CLUSTER_SEC (device JSON v2 F7):
 *  write a new key, keep the device's own (a guarded save binds the blanked
 *  read-back to it), or drop the table (a member's blank copy: its key lives
 *  outside the config). Unset = refuse a blanked one, as before. */
export type ClusterKeyPlan = Uint8Array | 'keep' | 'drop'

/** A TBL_CLUSTER_SEC v1 frame: u16 id, u16 version, u32 length, u8 key[16]. */
function clusterSecFrame(key: Uint8Array): Uint8Array {
    if (key.length !== CLUSTER_PSK_LEN || key.every((b) => b === 0))
        throw new Error('a cluster key is 16 bytes, not all zero')
    const out = new Uint8Array(8 + CLUSTER_PSK_LEN)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, TableId.ClusterSec, true)
    dv.setUint16(2, 1, true)
    dv.setUint32(4, CLUSTER_PSK_LEN, true)
    out.set(key, 8)
    return out
}

const frameBytes = (b: Uint8Array, t: TableFrame): Uint8Array =>
    b.subarray(t.start - 8, t.end) // header + payload

/** The parts whose channel-0 settings the decoder reads into `node.displays`:
 *  those a shown TBL_DISPLAY names. */
function shownDisplayParts(blob: Uint8Array, frames: TableFrame[]): Set<number> {
    const t = frames.find((f) => f.id === TableId.Display)
    if (!t || !isShownDisplay(blob, t)) return new Set()
    const shown = readDisplayTable(blob, t.start, t.end)
    return new Set(typeof shown === 'string' ? [] : shown.map((d) => d.part))
}

/** The inputs a keyboard's TBL_JOYSTICK names, which the decoder reads into
 *  `node.joystick.axes` with their shaping. */
function shownJoystickInputs(blob: Uint8Array, frames: TableFrame[]): Set<number> {
    const t = frames.find((f) => f.id === TableId.Joystick)
    if (!t || !isKeyboardJoystick(frames, t, blob)) return new Set()
    const j = readJoystickTable(blob, t.start, t.end, t.version)
    return new Set(typeof j === 'string' ? [] : (j.axes ?? []).map((a) => a.input))
}

/** An entry the keymap reads back and writes again: matrix timing, or a
 *  shown display part's setting. A save leaves those to the compile. */
function isModeledPartEntry(e: SensorTableEntry, displays: ReadonlySet<number>): boolean {
    if ((e.ch ?? 0) !== 0) return false
    return MATRIX_TIMING_IDS.has(e.id) || displays.has(e.sensor)
}

const partKey = (e: SensorTableEntry): string => `${e.sensor}/${e.id}/${e.ch ?? 0}`

/**
 * The TBL_PART a save writes: undefined leaves the compiled blob's as it is,
 * no `frame` drops it. The device's entries the keymap does not model (a
 * sensor's defaults, eager-press, a part's other channels) are kept beside the
 * compiled ones; a compiled entry wins for the same part, setting and
 * channel. The compile writes a stick's whole shaping: a default the device's
 * table left unset stays unset. When no entry changed it is the device's table,
 * byte for byte. A table this client cannot read is carried whole when the
 * compile wrote none.
 */
function partTableCarry(
    original: Uint8Array,
    from: TableFrame[],
    blob: Uint8Array,
    to: TableFrame[],
    axes: AxesLayout | undefined,
): { frame?: Uint8Array } | undefined {
    const ot = from.find((f) => f.id === TableId.Sensor)
    const ct = to.find((f) => f.id === TableId.Sensor)
    if (!ot && !ct) return undefined
    const all = ot ? readPartEntries(original, ot.start, ot.end) : []
    if (typeof all === 'string') return ct ? undefined : { frame: frameBytes(original, ot!) }
    const compiled = ct ? readPartEntries(blob, ct.start, ct.end) : []
    if (typeof compiled === 'string') return undefined
    const displays = shownDisplayParts(original, from)
    const inputs = shownJoystickInputs(original, from)
    // The shaping of an input the config names, once the compile can place it.
    const isShaping = (e: SensorTableEntry): boolean =>
        AXIS_SHAPING_IDS.has(e.id) && inputs.has(axes?.inputOf(e.sensor, e.ch ?? 0) ?? -1)
    const stored = new Map(all.map((e) => [partKey(e), e.value]))
    const next = compiled.filter((e) => e.value !== 0 || stored.has(partKey(e)) || !isShaping(e))
    const keep = all.filter((e) => !isModeledPartEntry(e, displays) && !isShaping(e))
    const entries = mergePartEntries(keep, next)
    if (entries.length === 0) return ct ? {} : undefined
    const unchanged = entries.length === all.length && entries.every((e) => stored.get(partKey(e)) === e.value)
    if (unchanged) return { frame: frameBytes(original, ot!) }
    if (ct && keep.length === 0 && next.length === compiled.length) return undefined
    return { frame: partFrame(entries, Math.max(ot?.version ?? 1, ct?.version ?? 1)) }
}

/** A TBL_PART frame (header + payload) holding `entries`. */
function partFrame(entries: readonly SensorTableEntry[], version: number): Uint8Array {
    const channels = entries.some((e) => (e.ch ?? 0) !== 0)
    const len = 2 + entries.length * 8
    const out = new Uint8Array(8 + len)
    const dv = new DataView(out.buffer)
    dv.setUint16(0, TableId.Sensor, true)
    dv.setUint16(2, Math.max(version, channels ? 2 : 1), true)
    dv.setUint32(4, len, true)
    dv.setUint16(8, entries.length, true)
    entries.forEach((e, i) => {
        const at = 10 + i * 8
        out.set([e.sensor, e.id, e.ch ?? 0, 0], at)
        dv.setUint32(at + 4, e.value >>> 0, true)
    })
    return out
}

/** `blob` with one more table (id, version, payload) at the end. */
export function appendFrame(
    blob: Uint8Array,
    id: number,
    version: number,
    body: Uint8Array,
): Uint8Array {
    const frame = new Uint8Array(8 + body.length)
    const dv = new DataView(frame.buffer)
    dv.setUint16(0, id, true)
    dv.setUint16(2, version, true)
    dv.setUint32(4, body.length, true)
    frame.set(body, 8)
    return withFrames(
        blob,
        readBlobFrames(blob).frames.map((t) => frameBytes(blob, t)),
        [frame],
    )
}

/** `blob`'s header with `frames` (whole, in order) and then `extra`, body
 *  length and CRC recomputed. */
function withFrames(
    blob: Uint8Array,
    frames: readonly Uint8Array[],
    extra: readonly Uint8Array[],
): Uint8Array {
    const parts = [...frames, ...extra]
    const bodyLen = parts.reduce((n, f) => n + f.length, 0)
    const out = new Uint8Array(BLOB_HEADER_LEN + bodyLen)
    out.set(blob.subarray(0, BLOB_HEADER_LEN), 0)
    let off = BLOB_HEADER_LEN
    for (const f of parts) {
        out.set(f, off)
        off += f.length
    }
    const dv = new DataView(out.buffer)
    dv.setUint32(12, bodyLen, true)
    dv.setUint32(16, crc32(out.subarray(BLOB_HEADER_LEN)), true)
    return out
}
