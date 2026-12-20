// pattern-check: skip — GET_TABLE_LIMITS codec and reader tests against a fake rpc.
import { describe, expect, it } from 'vitest'
import {
    buildTableLimitsArg,
    KeyboardVerb,
    LimitKind,
    LimitResource,
    LimitUnit,
    parseTableLimitsPage,
    Status,
    type TableLimitRecord,
} from './protocol'
import type { RemapprRpc } from './rpc'
import { limitOf, limitsOfTable, readTableLimits, tableListed } from './tableLimits'

type Rec = [table: number, resource: number, unit: number, kind: number, max: number, extra?: number]

function page(total: number, start: number, recs: Rec[], version = 1): Uint8Array {
    const body: number[] = []
    for (const [table, resource, unit, kind, max, extra = 0] of recs) {
        const m = [max & 0xff, (max >> 8) & 0xff, (max >> 16) & 0xff, (max >>> 24) & 0xff]
        body.push(8 + extra, table, resource, unit, kind, ...m, ...new Array(extra).fill(0xee))
    }
    return Uint8Array.of(
        version,
        total & 0xff,
        total >> 8,
        start & 0xff,
        start >> 8,
        recs.length & 0xff,
        recs.length >> 8,
        ...body,
    )
}

const COMBO: Rec = [5, 0, LimitUnit.COUNT, LimitKind.POOL, 32]
const COMBO_POS: Rec = [5, 1, LimitUnit.COUNT, LimitKind.POOL, 128]
const MACRO: Rec = [6, 0, LimitUnit.COUNT, LimitKind.POOL, 0]

function fake(pages: (Uint8Array | { status: number } | Error)[]) {
    const args: number[] = []
    let i = 0
    const rpc = {
        callUniversalPlain: async (_ns: number, verb: number, arg?: Uint8Array) => {
            expect(verb).toBe(KeyboardVerb.GET_TABLE_LIMITS)
            args.push(arg![0] | (arg![1] << 8))
            const p = pages[Math.min(i++, pages.length - 1)]
            if (p instanceof Error) throw p
            if (p instanceof Uint8Array) return { status: Status.OK, data: p }
            return { status: p.status, data: new Uint8Array() }
        },
    } as unknown as RemapprRpc
    return { rpc, args }
}

describe('parseTableLimitsPage', () => {
    it('decodes records little-endian', () => {
        const p = parseTableLimitsPage(page(1, 0, [[6, 1, LimitUnit.BYTES, LimitKind.PER_ITEM, 0x01020304]]))
        expect(p.records).toEqual<TableLimitRecord[]>([
            { table: 6, resource: 1, unit: 1, kind: 1, max: 0x01020304 },
        ])
    })
    it('skips a longer record by its length and an unknown unit by count', () => {
        const p = parseTableLimitsPage(
            page(3, 0, [
                [5, 0, 0, 0, 7, 3],
                [5, 9, 9, 0, 1],
                [6, 0, 0, 0, 2],
            ]),
        )
        expect(p.count).toBe(3)
        expect(p.skipped).toBe(1)
        expect(p.records.map((r) => r.table)).toEqual([5, 6])
    })
    it('rejects short, truncated, overrunning and trailing pages', () => {
        expect(() => parseTableLimitsPage(new Uint8Array(3))).toThrow()
        expect(() => parseTableLimitsPage(page(1, 0, [COMBO]).subarray(0, 12))).toThrow(/truncated/)
        expect(() => parseTableLimitsPage(page(1, 1, [COMBO]))).toThrow(/past its total/)
        expect(() => parseTableLimitsPage(Uint8Array.of(...page(1, 0, [COMBO]), 0))).toThrow(/trailing/)
        expect(() => parseTableLimitsPage(Uint8Array.of(1, 1, 0, 0, 0, 1, 0, 4, 0, 0, 0, 0))).toThrow(/B$/)
    })
    it('builds a u16 start arg', () => {
        expect([...buildTableLimitsArg(0x0102)]).toEqual([2, 1])
    })
})

describe('readTableLimits', () => {
    it('reads pages until total and asks for each start', async () => {
        const { rpc, args } = fake([page(3, 0, [COMBO, COMBO_POS]), page(3, 2, [MACRO])])
        const r = await readTableLimits(rpc)
        expect(args).toEqual([0, 2])
        expect(r.status).toBe('known')
        expect(limitOf(r, 5)).toBe(32)
        expect(limitOf(r, 5, LimitResource.AGGREGATE)).toBe(128)
        expect(limitOf(r, 6)).toBe(0) // zero is a real limit
        expect(limitOf(r, 15)).toBeUndefined()
        expect(tableListed(r, 6)).toBe('yes')
        expect(tableListed(r, 15)).toBe('no')
        expect(limitsOfTable(r, 5).map((x) => x.resource)).toEqual([0, 1])
    })
    it('an empty complete listing proves absence', async () => {
        const r = await readTableLimits(fake([page(0, 0, [])]).rpc)
        expect(r.status).toBe('known')
        expect(tableListed(r, 5)).toBe('no')
    })
    it('ERR_CMD is unsupported, never empty', async () => {
        const r = await readTableLimits(fake([{ status: Status.ERR_CMD }]).rpc)
        expect(r).toMatchObject({ status: 'unknown', reason: 'unsupported' })
        expect(tableListed(r, 5)).toBe('unknown')
        expect(limitOf(r, 5)).toBeUndefined()
    })
    it('a transport failure or bad status is retryable failed', async () => {
        expect(await readTableLimits(fake([new Error('timeout')]).rpc)).toMatchObject({ reason: 'failed' })
        expect(await readTableLimits(fake([{ status: Status.ERR_STATE }]).rpc)).toMatchObject({ reason: 'failed' })
    })
    it('reports a newer schema version as unknown', async () => {
        expect(await readTableLimits(fake([page(0, 0, [], 2)]).rpc)).toMatchObject({ reason: 'version' })
    })
    it('rejects duplicate records, no progress, drifting totals and a wrong start', async () => {
        const dup = await readTableLimits(fake([page(2, 0, [COMBO]), page(2, 1, [COMBO])]).rpc)
        expect(dup).toMatchObject({ reason: 'inconsistent', detail: expect.stringMatching(/duplicate/) })
        const stuck = await readTableLimits(fake([page(2, 0, [COMBO]), page(2, 1, [])]).rpc)
        expect(stuck).toMatchObject({ reason: 'inconsistent', detail: expect.stringMatching(/progress/) })
        const drift = await readTableLimits(fake([page(2, 0, [COMBO]), page(3, 1, [MACRO])]).rpc)
        expect(drift).toMatchObject({ reason: 'inconsistent', detail: expect.stringMatching(/total/) })
        const wrong = await readTableLimits(fake([page(2, 1, [COMBO])]).rpc)
        expect(wrong).toMatchObject({ reason: 'inconsistent' })
    })
    it('does not ask a device whose manifest omits the verb, and asks one that lists it', async () => {
        const disc = (verbs: number[]) =>
            ({
                protoMax: 2,
                personality: { namespaces: [{ namespace: 0x01 }] },
                manifest: {
                    namespaces: [
                        { namespace: 0x01, nsVersion: 1, verbs: verbs.map((verb) => ({ verb, flags: 0, minArg: 0 })) },
                    ],
                },
            }) as never
        const a = fake([page(0, 0, [])])
        expect(await readTableLimits(a.rpc, { discovery: disc([0x46]) })).toMatchObject({
            status: 'unknown',
            reason: 'unsupported',
        })
        expect(a.args).toEqual([])
        const b = fake([page(0, 0, [])])
        expect((await readTableLimits(b.rpc, { discovery: disc([0x46, 0x47]) })).status).toBe('known')
        expect(b.args).toEqual([0])
    })
})
