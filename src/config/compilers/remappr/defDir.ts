// Pattern check: no GoF pattern (-) — rejected — a pure wire codec (encode /
// decode pair) for one table, same idiom as the other compilers/remappr tables.
//
// TBL_DEF_DIR (34) v1: the client's definition directory. The firmware never
// reads it; it is stored and returned like any other table. It keeps what the
// keymap tables alone cannot: each tap-dance / mod-morph / hold-tap
// definition's id, order and existence when nothing binds it, and which def
// each hold-tap binding came from. Layout: /tmp contract `directory`, mirrored
// in the comments below.
//
//   u32 fingerprint, u16 count, count × { u8 kind, u8 flags, u16 ref,
//   u8 id_len, id, u16 data_len, data }
//
// The fingerprint covers the tables the refs point into. An older client
// carries an unknown table as read while it rewrites the keymap, so a
// directory whose fingerprint no longer matches is stale and is ignored.

import type { CanonHoldTapDef, HoldTapFlavor } from '../../types'
import { crc32, Flavor, TableId } from './blobWriter'

export const DEF_DIR_VERSION = 1

export const DefKind = {
    TapDance: 2,
    ModMorph: 3,
    HoldTap: 4,
    HoldTapUse: 5,
} as const

/** flags bit0: `ref` indexes TBL_SUBS rather than TBL_BEHAVIOR. */
export const DEF_REF_SUBS = 0x01
export const DEF_NO_REF = 0xffff

export interface DefDirEntry {
    kind: number
    flags: number
    ref: number
    id: string
    data: Uint8Array
}

const enc = new TextEncoder()
const dec = new TextDecoder()

/** Tables whose payloads the fingerprint covers, in order. */
const FINGERPRINT_TABLES = [
    TableId.Layer,
    TableId.Binding,
    TableId.Behavior,
    TableId.Subs,
    TableId.Names,
] as const

interface Frame {
    id: number
    start: number
    end: number
}

/** crc32 over the covered tables' payloads, then the TBL_MACRO count (u16 LE).
 *  Macro steps are left out: a private macro reads back blanked. */
export function defDirFingerprint(blob: Uint8Array, frames: readonly Frame[]): number {
    const parts: Uint8Array[] = []
    for (const id of FINGERPRINT_TABLES) {
        const f = frames.find((t) => t.id === id)
        if (f) parts.push(blob.subarray(f.start, f.end))
    }
    const macro = frames.find((t) => t.id === TableId.Macro)
    const count =
        macro && macro.end - macro.start >= 2 ? blob[macro.start] | (blob[macro.start + 1] << 8) : 0
    parts.push(Uint8Array.of(count & 0xff, count >> 8))
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
    let off = 0
    for (const p of parts) {
        all.set(p, off)
        off += p.length
    }
    return crc32(all)
}

/** Bytes of a string field: UTF-8, cut to 255. */
const str8 = (s: string): Uint8Array => enc.encode(s).subarray(0, 255)

/** The directory payload. */
export function encodeDefDir(fingerprint: number, entries: readonly DefDirEntry[]): Uint8Array {
    const out: number[] = []
    const u16 = (v: number): void => {
        out.push(v & 0xff, (v >> 8) & 0xff)
    }
    u16(fingerprint & 0xffff)
    u16(fingerprint >>> 16)
    u16(entries.length)
    for (const e of entries) {
        const id = str8(e.id)
        out.push(e.kind, e.flags)
        u16(e.ref)
        out.push(id.length, ...id)
        u16(e.data.length)
        out.push(...e.data)
    }
    return Uint8Array.from(out)
}

/** The directory's entries, or why it cannot be read. */
export function decodeDefDir(
    payload: Uint8Array,
): { fingerprint: number; entries: DefDirEntry[] } | string {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
    if (payload.length < 6) return 'too short'
    const fingerprint = dv.getUint32(0, true)
    const count = dv.getUint16(4, true)
    const entries: DefDirEntry[] = []
    let off = 6
    for (let i = 0; i < count; i++) {
        if (off + 5 > payload.length) return `entry ${i} is cut short`
        const kind = payload[off]
        const flags = payload[off + 1]
        const ref = dv.getUint16(off + 2, true)
        const idLen = payload[off + 4]
        off += 5
        if (off + idLen + 2 > payload.length) return `entry ${i} is cut short`
        const id = dec.decode(payload.subarray(off, off + idLen))
        off += idLen
        const dataLen = dv.getUint16(off, true)
        off += 2
        if (off + dataLen > payload.length) return `entry ${i} is cut short`
        entries.push({
            kind,
            flags,
            ref,
            id,
            data: payload.slice(off, off + dataLen),
        })
        off += dataLen
    }
    if (off !== payload.length) return 'has trailing bytes'
    return { fingerprint, entries }
}

/* ── hold-tap payloads ─────────────────────────────────────────────────── */

const FLAVOR_CODE: Record<HoldTapFlavor, number> = {
    'hold-preferred': Flavor.HoldPreferred,
    balanced: Flavor.Balanced,
    'tap-preferred': Flavor.TapPreferred,
    'tap-unless-interrupted': Flavor.TapUnlessInterrupted,
}
const FLAVOR_UNSET = 0xff
const HT_RETRO = 0x01
const HT_ON_RELEASE = 0x02
const HT_TERM = 0x04
const HT_QUICK = 0x08
const HT_PRIOR = 0x10
const HT_POSITIONS = 0x20
const HT_WHILE_UNDECIDED = 0x40

/** Everything of a hold-tap def but its id. */
export function holdTapDefData(def: CanonHoldTapDef): Uint8Array {
    const positions = def.holdTriggerKeyPositions ?? []
    const flags =
        (def.retroTap ? HT_RETRO : 0) |
        (def.holdTriggerOnRelease ? HT_ON_RELEASE : 0) |
        (def.holdWhileUndecided ? HT_WHILE_UNDECIDED : 0) |
        (def.tappingTermMs !== undefined ? HT_TERM : 0) |
        (def.quickTapMs !== undefined ? HT_QUICK : 0) |
        (def.requirePriorIdleMs !== undefined ? HT_PRIOR : 0) |
        (def.holdTriggerKeyPositions !== undefined ? HT_POSITIONS : 0)
    const out: number[] = [def.flavor ? FLAVOR_CODE[def.flavor] : FLAVOR_UNSET, flags]
    for (const v of [def.tappingTermMs, def.quickTapMs, def.requirePriorIdleMs])
        out.push((v ?? 0) & 0xff, ((v ?? 0) >> 8) & 0xff)
    out.push(positions.length)
    for (const p of positions) out.push(p & 0xff, (p >> 8) & 0xff)
    for (const b of def.bindings) {
        const s = str8(b)
        out.push(s.length, ...s)
    }
    return Uint8Array.from(out)
}

/** Read strings packed as u8 length + bytes, starting at `off`. */
function readStrings(data: Uint8Array, off: number, n: number): string[] | null {
    const out: string[] = []
    for (let i = 0; i < n; i++) {
        if (off >= data.length) return null
        const len = data[off++]
        if (off + len > data.length) return null
        out.push(dec.decode(data.subarray(off, off + len)))
        off += len
    }
    return off === data.length ? out : null
}

export function parseHoldTapDef(id: string, data: Uint8Array): CanonHoldTapDef | null {
    if (data.length < 9) return null
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const flags = data[1]
    const npos = data[8]
    if (data.length < 9 + npos * 2) return null
    const positions = Array.from({ length: npos }, (_, i) => dv.getUint16(9 + i * 2, true))
    const bindings = readStrings(data, 9 + npos * 2, 2)
    if (!bindings) return null
    const codes = FLAVOR_CODE
    const flavor = (Object.keys(codes) as HoldTapFlavor[]).find((f) => codes[f] === data[0])
    const def: CanonHoldTapDef = { id, bindings: [bindings[0], bindings[1]] }
    if (flavor) def.flavor = flavor
    if (flags & HT_TERM) def.tappingTermMs = dv.getUint16(2, true)
    if (flags & HT_QUICK) def.quickTapMs = dv.getUint16(4, true)
    if (flags & HT_PRIOR) def.requirePriorIdleMs = dv.getUint16(6, true)
    if (flags & HT_POSITIONS) def.holdTriggerKeyPositions = positions
    if (flags & HT_ON_RELEASE) def.holdTriggerOnRelease = true
    if (flags & HT_WHILE_UNDECIDED) def.holdWhileUndecided = true
    if (flags & HT_RETRO) def.retroTap = true
    return def
}

export function holdTapUseData(holdParam: string, tapParam: string): Uint8Array {
    const h = str8(holdParam)
    const t = str8(tapParam)
    return Uint8Array.from([h.length, ...h, t.length, ...t])
}

export function parseHoldTapUse(data: Uint8Array): { holdParam: string; tapParam: string } | null {
    const s = readStrings(data, 0, 2)
    return s ? { holdParam: s[0], tapParam: s[1] } : null
}
