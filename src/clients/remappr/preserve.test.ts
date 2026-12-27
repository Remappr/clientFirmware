// pattern-check: skip — guarded-write codec and push tests against a fake device.
import { describe, expect, it } from 'vitest'
import { BLOB_HEADER_LEN, crc32, MACRO_FLAG_PRIVATE, TableId } from '../../config/compilers/remappr/blobWriter'
import { Cmd, Status } from './protocol'
import {
    ConflictError,
    encodePreserveAdd,
    encodePreserveMap,
    parseConfigRevision,
    parsePrivateCalls,
    planPreserve,
    PreserveCmd,
    PreserveStatus,
    ProtectedDataError,
    pushGuarded,
    readConfigRevision,
    viewRevisionOf,
    type FlatCall,
} from './preserve'

// A minimal RMBC blob: header + the given tables, CRC over the body.
function blob(version: number, tables: [id: number, ver: number, payload: number[]][]): Uint8Array {
    const body = tables.flatMap(([id, ver, p]) => [
        id & 0xff, id >> 8, ver & 0xff, ver >> 8,
        p.length & 0xff, (p.length >> 8) & 0xff, 0, 0, ...p,
    ])
    const out = new Uint8Array(BLOB_HEADER_LEN + body.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, 0x43424d52, true)
    dv.setUint16(4, 2, true)
    dv.setUint16(6, 1, true)
    dv.setUint32(8, version, true)
    dv.setUint32(12, body.length, true)
    out.set(body, BLOB_HEADER_LEN)
    dv.setUint32(16, crc32(out.subarray(BLOB_HEADER_LEN)), true)
    return out
}

// TBL_MACRO v2 payload from [flags, steps[]] (each step 4 bytes).
const macros = (ms: [number, number[]][]): number[] => [
    ms.length, 0,
    ...ms.flatMap(([flags, steps]) => [(steps.length / 4) & 0xff, (steps.length / 4) >> 8, flags, 0, ...steps]),
]
const P = MACRO_FLAG_PRIVATE
const zeros = (n: number) => new Array<number>(n).fill(0)

// As read off a device: macro 0 public, macro 1 private (blanked), key blanked.
const original = blob(7, [
    [TableId.Macro, 2, macros([[0, [0, 0, 0x1b, 0]], [P, zeros(12)]])],
    [TableId.ClusterSec, 1, zeros(16)],
])
// The edit: macro 0 deleted, old 1 -> new 0 (placeholder), key kept.
const next = blob(8, [
    [TableId.Macro, 2, macros([[P, zeros(12)]])],
    [TableId.ClusterSec, 1, zeros(16)],
])
// Offsets in `next`: header 20 + table hdr 8 + count 2 + macro hdr 4.
const NEXT_PRIV = 34
const NEXT_KEY = NEXT_PRIV + 12 + 8

describe('revision codec', () => {
    it('parses GET_CONFIG_REVISION', () => {
        const d = Uint8Array.of(1, 7, 5, 0, 0, 0, 0x78, 0x56, 0x34, 0x12, 64, 0, 0, 0)
        expect(parseConfigRevision(d)).toEqual({
            hasActive: true, guarded: true, protected: true,
            version: 5, viewCrc: 0x12345678, length: 64,
        })
        expect(() => parseConfigRevision(d.subarray(0, 10))).toThrow()
    })

    it('a read-back blob names its revision by the view CRC', () => {
        expect(viewRevisionOf(original)).toEqual({
            version: 7,
            viewCrc: crc32(original.subarray(BLOB_HEADER_LEN)),
        })
    })

    it('old firmware (ERR_CMD) reads as no guarded writes', async () => {
        const read: FlatCall = async () => ({ status: Status.ERR_CMD, data: new Uint8Array() })
        await expect(readConfigRevision(read)).resolves.toBeNull()
    })
})

describe('planPreserve', () => {
    it('carries the kept private macro and the key', () => {
        expect(planPreserve(next, original, new Map([[0, 1]]))).toEqual([
            { kind: 'privateMacro', source: 1, dstOff: NEXT_PRIV, len: 12 },
            { kind: 'clusterKey', source: 0, dstOff: NEXT_KEY, len: 16 },
        ])
    })

    it('refuses a blank private macro it was not told the source of', () => {
        expect(() => planPreserve(next, original, new Map())).toThrow(ProtectedDataError)
    })

    it('refuses a placeholder of the wrong length or with content', () => {
        const short = blob(8, [[TableId.Macro, 2, macros([[P, zeros(8)]])], [TableId.ClusterSec, 1, zeros(16)]])
        expect(() => planPreserve(short, original, new Map([[0, 1]]))).toThrow(ProtectedDataError)
        const filled = blob(8, [[TableId.Macro, 2, macros([[P, [0, 0, 4, 0, ...zeros(8)]]])], [TableId.ClusterSec, 1, zeros(16)]])
        expect(() => planPreserve(filled, original, new Map([[0, 1]]))).toThrow(ProtectedDataError)
    })

    it('refuses a source that is not hidden on the device', () => {
        expect(() => planPreserve(next, original, new Map([[0, 0]]))).toThrow(ProtectedDataError)
    })
})

describe('wire encoders', () => {
    it('PRESERVE_ADD', () => {
        expect([...encodePreserveAdd({ kind: 'privateMacro', source: 1, dstOff: 0x1234, len: 12 })])
            .toEqual([1, 0, 1, 0, 0x34, 0x12, 0, 0, 12, 0])
    })

    it('PRESERVE_MAP splits into sealed-size pieces', () => {
        const map = [null, 0, 1, 2, 3, 4, 5, 6]
        const parts = encodePreserveMap(map)
        expect(parts.map((p) => p.length)).toEqual([14, 6])
        expect([...parts[0].subarray(0, 4)]).toEqual([0, 0, 0xff, 0xff])
        expect([...parts[1]]).toEqual([6, 0, 5, 0, 6, 0])
    })

    it('GET_PRIVATE_CALLS', () => {
        expect(parsePrivateCalls(Uint8Array.of(2, 1, 0, 9, 0))).toEqual([1, 9])
        expect(() => parsePrivateCalls(Uint8Array.of(2, 1, 0))).toThrow()
    })
})

describe('pushGuarded', () => {
    const device = (answer: (cmd: number) => number) => {
        const sent: number[] = []
        const write: FlatCall = async (cmd) => {
            sent.push(cmd)
            return { status: answer(cmd), data: new Uint8Array() }
        }
        return { sent, write }
    }
    const opts = {
        base: viewRevisionOf(original),
        entries: planPreserve(next, original, new Map([[0, 1]])),
        macroMap: [null, 0],
        chunk: 16,
    }

    it('sends begin, entries, map, chunks, validate, commit', async () => {
        const d = device(() => Status.OK)
        await pushGuarded(d.write, next, opts)
        const chunks = Math.ceil(next.length / 16)
        expect(d.sent).toEqual([
            PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED,
            PreserveCmd.PRESERVE_ADD, PreserveCmd.PRESERVE_ADD,
            PreserveCmd.PRESERVE_MAP,
            ...new Array<number>(chunks).fill(Cmd.WRITE_CONFIG_CHUNK),
            Cmd.VALIDATE_CONFIG, Cmd.COMMIT_CONFIG,
        ])
    })

    it('a stale base is a conflict and nothing is staged', async () => {
        const d = device((c) => (c === PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED ? PreserveStatus.ERR_CONFLICT : Status.OK))
        await expect(pushGuarded(d.write, next, opts)).rejects.toBeInstanceOf(ConflictError)
        expect(d.sent).toEqual([PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED])
    })

    it('a refused chunk rolls the staging back', async () => {
        const d = device((c) => (c === Cmd.WRITE_CONFIG_CHUNK ? PreserveStatus.ERR_CONFLICT : Status.OK))
        await expect(pushGuarded(d.write, next, opts)).rejects.toBeInstanceOf(ConflictError)
        expect(d.sent.at(-1)).toBe(Cmd.ROLLBACK_CONFIG)
    })

    it('a config the device cannot apply says so and rolls back', async () => {
        const d = device((c) => (c === Cmd.VALIDATE_CONFIG ? Status.ERR_INVALID : Status.OK))
        await expect(pushGuarded(d.write, next, opts)).rejects.toThrow(
            /refused the config: it holds something this device cannot apply/,
        )
        expect(d.sent.at(-1)).toBe(Cmd.ROLLBACK_CONFIG)
    })

    it('a commit that would blank a secret is a ProtectedDataError', async () => {
        const d = device((c) => (c === Cmd.COMMIT_CONFIG ? PreserveStatus.ERR_PROTECTED : Status.OK))
        await expect(pushGuarded(d.write, next, opts)).rejects.toBeInstanceOf(ProtectedDataError)
    })
})
