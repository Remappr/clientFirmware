// pattern-check: skip — GET_OP_SUPPORT codec and reader tests against a fake rpc.
import { describe, expect, it } from 'vitest'
import { peripheralAvailable, readOpSupport } from './opSupport'
import { KeyboardVerb, OpDomain, parseOpSupportPage, PERIPHERAL_KINDS, Status } from './protocol'
import type { RemapprRpc } from './rpc'

function page(total: number, start: number, recs: [domain: number, op: number, flags: number, missing: number][]): Uint8Array {
    const body = recs.flatMap(([d, op, f, m]) => [8, d, op, f, m, 0, 0, 0xff, 0xff])
    return Uint8Array.of(1, total & 0xff, total >> 8, start & 0xff, start >> 8, recs.length, 0, ...body)
}
const kinds = (avail: number[]) =>
    PERIPHERAL_KINDS.map((_, i) => [OpDomain.PERIPHERAL, i, avail.includes(i) ? 1 : 0, avail.includes(i) ? 0 : 1] as [number, number, number, number])

const rpcOf = (r: Uint8Array | { status: number } | Error): RemapprRpc =>
    ({
        callUniversalPlain: async (_n: number, verb: number) => {
            expect(verb).toBe(KeyboardVerb.GET_OP_SUPPORT)
            if (r instanceof Error) throw r
            return r instanceof Uint8Array ? { status: Status.OK, data: r } : { status: r.status, data: new Uint8Array() }
        },
    }) as unknown as RemapprRpc

describe('op support', () => {
    it('decodes availability, range and skips an unknown domain', () => {
        const p = parseOpSupportPage(page(2, 0, [[1, 2, 1, 0], [9, 0, 1, 0]]))
        expect(p.count).toBe(2)
        expect(p.records).toEqual([{ domain: 1, op: 2, available: true, missing: 0, argMin: 0, argMax: 0xffff }])
        expect(() => parseOpSupportPage(page(1, 0, [[1, 2, 1, 0]]).subarray(0, 10))).toThrow(/truncated/)
    })
    it('reads a listing and answers per kind, unknown when not listed', async () => {
        const ops = await readOpSupport(rpcOf(page(10, 0, kinds([2, 5]))))
        expect(ops.status).toBe('known')
        expect(peripheralAvailable(ops, 'HAPTIC')).toBe('yes')
        expect(peripheralAvailable(ops, 'JOYSTICK')).toBe('no')
        expect(peripheralAvailable({ status: 'known', records: [] }, 'HAPTIC')).toBe('unknown')
    })
    it('old firmware and failures are unknown, never available or empty', async () => {
        const old = await readOpSupport(rpcOf({ status: Status.ERR_CMD }))
        expect(old).toMatchObject({ status: 'unknown', reason: 'unsupported' })
        expect(peripheralAvailable(old, 'HAPTIC')).toBe('unknown')
        expect(await readOpSupport(rpcOf(new Error('x')))).toMatchObject({ reason: 'failed' })
    })
})
