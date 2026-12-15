// Pattern check: no GoF pattern (-) — rejected — pure functions that tie the
// editing draft's stable entity keys to the device's macro indices for a
// guarded save (preserve.ts) and its delete preview.
//
// The device names a hidden private macro, and every CALL inside it, by its
// index in the config the client read. The draft names macros by stable keys
// (behaviorDocument.ts), which survive reorder, rename and delete. `original`
// is the macro key list of the committed config, one per device index, so a
// key's position there IS its device index.

import type { EntityRef, UsageLocation } from '../../behaviorEditing'
import type { CanonMacro } from '../../config/types'
import { BLOB_HEADER_LEN, crc32, MACRO_FLAG_PRIVATE, TableId } from '../../config/compilers/remappr/blobWriter'
import { DecodeCode, readBlobFrames } from '../../config/compilers/remappr/decode'
import { ProtectedDataError, viewRevisionOf, type RevisionRef } from './preserve'

/** A macro's index in TBL_MACRO: templates (a `param` step) are not records. */
export function blobIndices(macros: readonly CanonMacro[]): (number | null)[] {
    let n = 0
    return macros.map((m) => (m.steps.some((s) => s.type === 'param') ? null : n++))
}

/**
 * The guarded save's two maps. `sources`: new blob index -> device index for
 * every redacted macro kept. `macroMap`: device index -> new blob index, null
 * where the macro was deleted (a hidden CALL to it becomes a no-op).
 * Throws when a redacted macro has no device origin: its steps are lost.
 */
export function privateMaps(
    original: { macros: readonly CanonMacro[]; keys: readonly string[] },
    next: { macros: readonly CanonMacro[]; keys: readonly string[] },
): { sources: Map<number, number>; macroMap: (number | null)[] } {
    const oldIdx = blobIndices(original.macros)
    const newIdx = blobIndices(next.macros)
    const sources = new Map<number, number>()
    next.macros.forEach((m, i) => {
        if (!m._redacted) return
        const j = original.keys.indexOf(next.keys[i]!)
        const from = j < 0 ? null : oldIdx[j]
        if (from == null || !original.macros[j]?._redacted || newIdx[i] == null) {
            throw new ProtectedDataError(`private macro "${m.id}" is not linked to the one on the device`)
        }
        sources.set(newIdx[i]!, from)
    })
    const macroMap: (number | null)[] = []
    original.keys.forEach((k, j) => {
        if (oldIdx[j] == null) return
        const i = next.keys.indexOf(k)
        macroMap[oldIdx[j]!] = i < 0 ? null : newIdx[i] ?? null
    })
    return { sources, macroMap }
}

/** GET_PRIVATE_CALLS per device macro index; null = not read (fail closed). */
export type PrivateCalls = ReadonlyMap<number, readonly number[]> | null

/**
 * Hidden calls to the draft macro `targetKey` from redacted private macros.
 * `unknown` when a caller's calls were not read: the preview must not claim
 * the target is unused. A macro created since the read has no device index,
 * so no hidden call can name it.
 */
export function hiddenCalls(
    calls: PrivateCalls,
    original: { macros: readonly CanonMacro[]; keys: readonly string[] },
    draft: { macros: readonly CanonMacro[]; keys: readonly string[] },
    targetKey: string,
): { usages: UsageLocation[]; unknown: boolean } {
    const oldIdx = blobIndices(original.macros)
    const device = (key: string) => oldIdx[original.keys.indexOf(key)] ?? null
    const target = device(targetKey)
    const usages: UsageLocation[] = []
    let unknown = false
    if (target === null) return { usages, unknown }
    draft.macros.forEach((m, i) => {
        const key = draft.keys[i]!
        if (!m._redacted || key === targetKey) return
        const from = device(key)
        const list = from === null ? undefined : calls?.get(from)
        if (!list) {
            unknown = true
            return
        }
        if (!list.includes(target)) return
        const owner: EntityRef = { collection: 'macros', id: key }
        usages.push({
            site: 'macroCall',
            path: ['macros', i],
            owner,
            effect: 'removed',
            description: `A hidden call in private macro "${m.id}" is removed (its steps stay private)`,
        })
    })
    return { usages, unknown }
}

/** `blob` as the device's read path returns it: private macro steps and the
 *  cluster key blanked, the header CRC over that body (control.c). */
export function viewOf(blob: Uint8Array): Uint8Array {
    const view = blob.slice()
    const parsed = readBlobFrames(view)
    if (parsed.code !== DecodeCode.OK) throw new ProtectedDataError('not a valid config blob')
    const dv = new DataView(view.buffer)
    for (const t of parsed.frames) {
        if (t.id === TableId.ClusterSec) view.fill(0, t.start, t.end)
        if (t.id !== TableId.Macro || t.version < 2 || t.end - t.start < 2) continue
        let p = t.start + 2
        for (let i = dv.getUint16(t.start, true); i > 0 && p + 4 <= t.end; i--) {
            const len = dv.getUint16(p, true) * 4
            const priv = (view[p + 2]! & MACRO_FLAG_PRIVATE) !== 0
            p += 4
            if (priv) view.fill(0, p, Math.min(p + len, t.end))
            p += len
        }
    }
    const bodyLen = dv.getUint32(12, true)
    dv.setUint32(16, crc32(view.subarray(BLOB_HEADER_LEN, BLOB_HEADER_LEN + bodyLen)), true)
    return view
}

/** The revision the device reports once `blob` is committed. */
export const expectedRevision = (blob: Uint8Array): RevisionRef => viewRevisionOf(viewOf(blob))

/** Base of a write over `deviceBlob`, as read; no active config = 0/0. */
export const baseRevision = (deviceBlob?: Uint8Array): RevisionRef =>
    deviceBlob && deviceBlob.length > BLOB_HEADER_LEN ? viewRevisionOf(deviceBlob) : { version: 0, viewCrc: 0 }
