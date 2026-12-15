// pattern-check: skip — GET_BEHAVIORS paging and lookup tests against a fake rpc.
import { describe, expect, it } from 'vitest'
import { installedState, outputsMissing, readBehaviorInventory, usedButMissing } from './behaviorInventory'
import { BehaviorFlag, Status } from './protocol'
import type { RemapprRpc } from './rpc'

type E = [id: number, flags: number, missing: number, name: string]
const B = BehaviorFlag.BUILT
const U = BehaviorFlag.USED

function page(total: number, start: number, entries: E[], inert = 0): Uint8Array {
    const body: number[] = []
    for (const [id, flags, missing, name] of entries) {
        body.push(id, flags, missing, name.length, ...new TextEncoder().encode(name))
    }
    return Uint8Array.of(total, start, entries.length, inert & 0xff, inert >> 8, ...body)
}

function fake(pages: (Uint8Array | { status: number } | Error)[]) {
    const starts: number[] = []
    let i = 0
    const rpc = {
        callUniversalPlain: async (_ns: number, _verb: number, arg?: Uint8Array) => {
            starts.push(arg![0])
            const p = pages[Math.min(i++, pages.length - 1)]
            if (p instanceof Error) throw p
            if (p instanceof Uint8Array) return { status: Status.OK, data: p }
            return { status: p.status, data: new Uint8Array() }
        },
    } as unknown as RemapprRpc
    return { rpc, starts }
}

describe('readBehaviorInventory', () => {
    it('pages, keeps used-but-missing entries and reports outputs', async () => {
        const { rpc, starts } = fake([
            page(3, 0, [[0, B, 0, 'block'], [2, B | 4, 1, '']], 0),
            page(3, 2, [[0x0b, U, 0, '']], 2),
        ])
        const inv = await readBehaviorInventory(rpc)
        expect(starts).toEqual([0, 2])
        expect(inv.status).toBe('known')
        expect(installedState(inv, 0)).toBe('built')
        expect(installedState(inv, 0x0b)).toBe('missing')
        expect(installedState(inv, 0x15)).toBe('absent')
        expect(usedButMissing(inv).map((e) => e.id)).toEqual([0x0b])
        expect([...outputsMissing(inv)]).toEqual(['keyboard'])
        expect(inv.status === 'known' && inv.inertCells).toBe(2)
    })
    it('a failed or unsupported read is unknown, never an empty inventory', async () => {
        const failed = await readBehaviorInventory(fake([new Error('timeout')]).rpc)
        expect(failed).toMatchObject({ status: 'unknown', reason: 'failed' })
        expect(installedState(failed, 0)).toBe('unknown')
        expect(usedButMissing(failed)).toEqual([])
        const old = await readBehaviorInventory(fake([{ status: Status.ERR_CMD }]).rpc)
        expect(old).toMatchObject({ status: 'unknown', reason: 'unsupported' })
    })
    it('rejects duplicates, drift, wrong start and stalled pages', async () => {
        expect(await readBehaviorInventory(fake([page(2, 0, [[0, B, 0, '']]), page(2, 1, [[0, B, 0, '']])]).rpc))
            .toMatchObject({ reason: 'inconsistent' })
        expect(await readBehaviorInventory(fake([page(2, 0, [[0, B, 0, '']]), page(3, 1, [[1, B, 0, '']])]).rpc))
            .toMatchObject({ reason: 'inconsistent' })
        expect(await readBehaviorInventory(fake([page(1, 1, [[0, B, 0, '']])]).rpc)).toMatchObject({ reason: 'inconsistent' })
        expect(await readBehaviorInventory(fake([page(2, 0, [[0, B, 0, '']]), page(2, 1, [])]).rpc))
            .toMatchObject({ reason: 'inconsistent' })
        expect(await readBehaviorInventory(fake([page(1, 0, [[0, B, 0, 'block']]).subarray(0, 8)]).rpc))
            .toMatchObject({ reason: 'inconsistent' })
    })
    it('does not ask a node whose personality lacks the KEYBOARD namespace', async () => {
        const { rpc, starts } = fake([page(0, 0, [])])
        const discovery = { protoMax: 2, personality: { namespaces: [{ namespace: 0x02 }] } } as never
        expect(await readBehaviorInventory(rpc, { discovery })).toMatchObject({ reason: 'namespace' })
        expect(starts).toEqual([])
    })
})
