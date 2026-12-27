// Pattern check: no GoF pattern (-) — rejected — wire codec + one push routine
// over the rpc's flat verbs, like deviceConfig.ts.
//
// Guarded config writes and protected-data preservation (behavior-editing plan
// v3 §5). The device never returns a private macro's steps or the cluster key,
// so a whole config the client compiles cannot carry them. Instead the client
// writes zeros where they go, names each one by typed reference (the private
// macro's index in the config it read, or the cluster key), and the device
// copies the secret from its active config into place while the chunks stream
// in, renumbering CALL steps through the client's old -> new macro map. The
// write is bound to the revision the client read: a config committed by
// someone else in between answers ERR_CONFLICT instead of being overwritten.
//
// Old firmware answers ERR_CMD to GET_CONFIG_REVISION: callers keep the legacy
// write and its refusal to save a redacted secret (compiler / carry.ts).

import { ProtocolError } from '../../errors'
import {
    BLOB_HEADER_LEN,
    crc32,
    MACRO_FLAG_PRIVATE,
    TableId,
} from '../../config/compilers/remappr/blobWriter'
import { DecodeCode, readBlobFrames, type TableFrame } from '../../config/compilers/remappr/decode'
import { Cmd, Status, statusName } from './protocol'

/** Flat COMMON verbs (firmware control.h, 0x49..0x4D). */
export const PreserveCmd = {
    GET_CONFIG_REVISION: 0x49,
    WRITE_CONFIG_BEGIN_GUARDED: 0x4a,
    PRESERVE_ADD: 0x4b,
    PRESERVE_MAP: 0x4c,
    GET_PRIVATE_CALLS: 0x4d,
} as const

/** Statuses beyond protocol.ts's Status. */
export const PreserveStatus = {
    /** The active config is not the revision the write was based on. */
    ERR_CONFLICT: 9,
    /** The config would replace a secret with zeros. */
    ERR_PROTECTED: 10,
} as const

export const RevisionFlag = { ACTIVE: 1, GUARDED: 2, PROTECTED: 4 } as const

/** A revision as the device reports it and as a read-back blob shows it. */
export interface RevisionRef {
    version: number
    /** CRC32 of the body as READ_CONFIG_CHUNK returns it (secrets zeroed). */
    viewCrc: number
}

export interface ConfigRevision extends RevisionRef {
    length: number
    hasActive: boolean
    /** The device takes guarded writes (this module). */
    guarded: boolean
    /** The active config holds a private macro body or a cluster key. */
    protected: boolean
}

export type PreserveKind = 'privateMacro' | 'clusterKey'

export interface PreserveEntry {
    kind: PreserveKind
    /** The private macro's index in the config read off the device; 0 for the key. */
    source: number
    /** Offset in the new blob of the first secret byte (its placeholder). */
    dstOff: number
    len: number
}

/** The active config changed since it was read: re-open, keep the draft. */
export class ConflictError extends ProtocolError {
    constructor(message = 'The device config changed since it was read; nothing was saved') {
        super(message)
        this.name = 'ConflictError'
    }
}

/** The save would drop a secret the client cannot reproduce. */
export class ProtectedDataError extends ProtocolError {
    constructor(message: string) {
        super(message)
        this.name = 'ProtectedDataError'
    }
}

const REVISION_LEN = 14
const KIND_WIRE: Record<PreserveKind, number> = { privateMacro: 1, clusterKey: 2 }
const MAP_DELETED = 0xffff
const MAP_PER_CALL = 6 // u16 start + 6 x u16 = 14 B, inside a 16 B sealed arg

export function parseConfigRevision(data: Uint8Array): ConfigRevision {
    if (data.length < REVISION_LEN || data[0] !== 1) {
        throw new ProtocolError('GET_CONFIG_REVISION: unexpected reply')
    }
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const flags = data[1]
    return {
        hasActive: (flags & RevisionFlag.ACTIVE) !== 0,
        guarded: (flags & RevisionFlag.GUARDED) !== 0,
        protected: (flags & RevisionFlag.PROTECTED) !== 0,
        version: dv.getUint32(2, true),
        viewCrc: dv.getUint32(6, true),
        length: dv.getUint32(10, true),
    }
}

/** The revision a blob read off the device stands for. */
export function viewRevisionOf(readBlob: Uint8Array): RevisionRef {
    const dv = new DataView(readBlob.buffer, readBlob.byteOffset, readBlob.byteLength)
    const bodyLen = dv.getUint32(12, true)
    return {
        version: dv.getUint32(8, true),
        viewCrc: crc32(readBlob.subarray(BLOB_HEADER_LEN, BLOB_HEADER_LEN + bodyLen)),
    }
}

interface SecretRegion {
    kind: PreserveKind
    /** Macro index in the FIRST TBL_MACRO (the one the device runs); -1 otherwise. */
    index: number
    off: number
    len: number
}

// Every region the device's read path blanks, as the firmware walks them
// (config_preserve.c): private bodies of every TBL_MACRO v2, every cluster key.
function secretRegions(blob: Uint8Array): SecretRegion[] {
    const parsed = readBlobFrames(blob)
    if (parsed.code !== DecodeCode.OK) throw new ProtocolError('not a valid config blob')
    const out: SecretRegion[] = []
    const firstMacro = parsed.frames.find((t) => t.id === TableId.Macro)
    for (const t of parsed.frames) {
        if (t.id === TableId.ClusterSec && t.end > t.start) {
            out.push({ kind: 'clusterKey', index: -1, off: t.start, len: t.end - t.start })
        } else if (t.id === TableId.Macro && t.version >= 2) {
            macroRegions(blob, t, t === firstMacro, out)
        }
    }
    return out
}

function macroRegions(blob: Uint8Array, t: TableFrame, first: boolean, out: SecretRegion[]): void {
    if (t.end - t.start < 2) return
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
    const count = dv.getUint16(t.start, true)
    let p = t.start + 2
    for (let i = 0; i < count && p + 4 <= t.end; i++) {
        const len = dv.getUint16(p, true) * 4
        const flags = blob[p + 2]
        p += 4
        if (p + len > t.end) return
        if ((flags & MACRO_FLAG_PRIVATE) !== 0 && len > 0) {
            out.push({ kind: 'privateMacro', index: first ? i : -1, off: p, len })
        }
        p += len
    }
}

const zero = (b: Uint8Array, r: { off: number; len: number }): boolean =>
    b.subarray(r.off, r.off + r.len).every((v) => v === 0)

/**
 * The secrets the device must carry into `next`, the blob the client compiled
 * from a config it read off the device (`original`, as read). `macroSources`
 * maps a macro index in `next` to its index in `original` for every redacted
 * private macro kept; each such macro must be private in `next` with the same
 * step count and zero steps. A redacted cluster key is carried when `next`
 * keeps a zeroed one of the same length. Throws ProtectedDataError when a
 * secret would be lost or a placeholder is wrong, so nothing is sent.
 */
export function planPreserve(
    next: Uint8Array,
    original: Uint8Array,
    macroSources: ReadonlyMap<number, number>,
): PreserveEntry[] {
    const from = secretRegions(original)
    const to = secretRegions(next)
    const entries: PreserveEntry[] = []
    const used = new Set<SecretRegion>()

    for (const [newIdx, oldIdx] of macroSources) {
        const src = from.find((r) => r.kind === 'privateMacro' && r.index === oldIdx)
        const dst = to.find((r) => r.kind === 'privateMacro' && r.index === newIdx)
        if (!src || !zero(original, src)) {
            throw new ProtectedDataError(`macro ${oldIdx} on the device is not a hidden private macro`)
        }
        if (!dst || dst.len !== src.len || !zero(next, dst)) {
            throw new ProtectedDataError(
                `macro ${newIdx} must stay private with ${src.len / 4} blank steps to keep its hidden steps`,
            )
        }
        used.add(dst)
        entries.push({ kind: 'privateMacro', source: oldIdx, dstOff: dst.off, len: dst.len })
    }
    const oldKey = from.find((r) => r.kind === 'clusterKey')
    const newKey = to.find((r) => r.kind === 'clusterKey')
    if (oldKey && zero(original, oldKey) && newKey && zero(next, newKey)) {
        if (newKey.len !== oldKey.len) {
            throw new ProtectedDataError('the cluster key table changed size; it cannot be kept')
        }
        used.add(newKey)
        entries.push({ kind: 'clusterKey', source: 0, dstOff: newKey.off, len: newKey.len })
    }
    // The device refuses any blank secret left over (ERR_PROTECTED); say why first.
    const lost = to.find((r) => !used.has(r) && zero(next, r))
    if (lost) {
        throw new ProtectedDataError(
            lost.kind === 'clusterKey'
                ? 'the cluster key cannot be read back and is not being kept'
                : 'a private macro has blank steps and is not linked to the one on the device',
        )
    }
    return entries.sort((a, b) => a.dstOff - b.dstOff)
}

function u16(dv: DataView, at: number, v: number): void {
    dv.setUint16(at, v, true)
}

export function encodeGuardedBegin(base: RevisionRef): Uint8Array {
    const out = new Uint8Array(8)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, base.version >>> 0, true)
    dv.setUint32(4, base.viewCrc >>> 0, true)
    return out
}

export function encodePreserveAdd(e: PreserveEntry): Uint8Array {
    const out = new Uint8Array(10)
    const dv = new DataView(out.buffer)
    out[0] = KIND_WIRE[e.kind]
    u16(dv, 2, e.source)
    dv.setUint32(4, e.dstOff, true)
    u16(dv, 8, e.len)
    return out
}

/** Old -> new macro index (`null` = deleted) as PRESERVE_MAP arguments. */
export function encodePreserveMap(map: readonly (number | null)[]): Uint8Array[] {
    const out: Uint8Array[] = []
    for (let start = 0; start < map.length; start += MAP_PER_CALL) {
        const part = map.slice(start, start + MAP_PER_CALL)
        const arg = new Uint8Array(2 + 2 * part.length)
        const dv = new DataView(arg.buffer)
        u16(dv, 0, start)
        part.forEach((v, i) => u16(dv, 2 + 2 * i, v ?? MAP_DELETED))
        out.push(arg)
    }
    return out
}

export function parsePrivateCalls(data: Uint8Array): number[] {
    const n = data[0] ?? 0
    if (data.length < 1 + 2 * n) throw new ProtocolError('GET_PRIVATE_CALLS: short reply')
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
    return Array.from({ length: n }, (_, i) => dv.getUint16(1 + 2 * i, true))
}

/** A flat verb call: rpc.callWrite (sealed when a session is bound) or callPlain. */
export type FlatCall = (cmd: number, arg?: Uint8Array) => Promise<{ status: number; data: Uint8Array }>

/** The device's revision, or null on firmware without guarded writes. */
export async function readConfigRevision(read: FlatCall): Promise<ConfigRevision | null> {
    const r = await read(PreserveCmd.GET_CONFIG_REVISION)
    if (r.status === Status.ERR_CMD) return null
    if (r.status !== Status.OK) {
        throw new ProtocolError(`GET_CONFIG_REVISION failed: ${statusName(r.status)}`)
    }
    const rev = parseConfigRevision(r.data)
    return rev.guarded ? rev : null
}

/** The macros a hidden private macro calls (indices in the active config). */
export async function readPrivateCalls(write: FlatCall, macroIndex: number): Promise<number[]> {
    const arg = new Uint8Array(2)
    u16(new DataView(arg.buffer), 0, macroIndex)
    const r = await write(PreserveCmd.GET_PRIVATE_CALLS, arg)
    if (r.status !== Status.OK) {
        throw new ProtocolError(`GET_PRIVATE_CALLS failed: ${statusName(r.status)}`)
    }
    return parsePrivateCalls(r.data)
}

/** The error for a config verb the device refused with `status`. */
export function refusedVerb(label: string, status: number): ProtocolError {
    return new ProtocolError(
        status === Status.ERR_INVALID
            ? `The device refused the config: it holds something this device cannot apply (${label}: ${statusName(status)})`
            : `${label} failed: ${statusName(status)}`,
    )
}

function check(status: number, label: string): void {
    if (status === Status.OK) return
    if (status === PreserveStatus.ERR_CONFLICT) throw new ConflictError()
    if (status === PreserveStatus.ERR_PROTECTED) {
        throw new ProtectedDataError(
            'The device refused the config: it would replace a private macro or the cluster key with zeros',
        )
    }
    throw refusedVerb(label, status)
}

export interface GuardedPush {
    base: RevisionRef
    entries: readonly PreserveEntry[]
    /** Old -> new macro index for CALL steps in carried private macros. */
    macroMap?: readonly (number | null)[]
    /** Bytes per WRITE_CONFIG_CHUNK (the service's sealed chunk). */
    chunk: number
}

/**
 * BEGIN_GUARDED, every PRESERVE_ADD and PRESERVE_MAP, the chunks, VALIDATE,
 * COMMIT. A failure before COMMIT rolls the staging back. Throws ConflictError
 * / ProtectedDataError / ProtocolError; the caller keeps its draft on any.
 */
export async function pushGuarded(write: FlatCall, blob: Uint8Array, opts: GuardedPush): Promise<void> {
    check((await write(PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED, encodeGuardedBegin(opts.base))).status, 'WRITE_CONFIG_BEGIN_GUARDED')
    try {
        for (const e of opts.entries) {
            check((await write(PreserveCmd.PRESERVE_ADD, encodePreserveAdd(e))).status, 'PRESERVE_ADD')
        }
        for (const arg of encodePreserveMap(opts.macroMap ?? [])) {
            check((await write(PreserveCmd.PRESERVE_MAP, arg)).status, 'PRESERVE_MAP')
        }
        for (let off = 0; off < blob.length; off += opts.chunk) {
            const slice = blob.subarray(off, Math.min(off + opts.chunk, blob.length))
            check((await write(Cmd.WRITE_CONFIG_CHUNK, slice)).status, 'WRITE_CONFIG_CHUNK')
        }
        check((await write(Cmd.VALIDATE_CONFIG)).status, 'VALIDATE_CONFIG')
    } catch (e) {
        await write(Cmd.ROLLBACK_CONFIG).catch(() => undefined)
        throw e
    }
    // A refused guarded COMMIT is erased on the device; nothing to roll back.
    check((await write(Cmd.COMMIT_CONFIG)).status, 'COMMIT_CONFIG')
}
