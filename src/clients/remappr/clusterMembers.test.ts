import { describe, expect, it, vi } from 'vitest'
import { buildMembersApi, listMembers } from './clusterMembers'
import { relayRpc } from './relayRpc'
import { ClusterVerb, Cmd, Namespace, Status } from './protocol'
import type { RemapprRpc } from './rpc'

const le16 = (v: number): number[] => [v & 0xff, v >> 8]

/** One 23-byte GET_MEMBERS record. */
const record = (shortId: number, uidTag: number, link: number, fn: number): number[] => [
    ...le16(shortId),
    uidTag, 0, 0, 0, 0, 0, 0, 1, // uid
    1, // side
    fn, 0, 0, 0, // function bits
    link,
    0, // role
    0xff, // battery unknown
    1, 2, 3, // fw
    ...le16(0xffff), // base
]

/** A coordinator answering GET_MEMBERS (2 per page) for `targetNode`. */
function coordinator(members: Record<number, number[][]>) {
    const calls: { ns: number; verb: number; opts: unknown }[] = []
    const rpc = {
        callUniversalPlain: vi.fn(
            async (ns: number, verb: number, arg?: Uint8Array, opts?: { targetNode?: number }) => {
                calls.push({ ns, verb, opts })
                if (ns === Namespace.DONGLE)
                    return { status: Status.OK, data: new Uint8Array() } // no nodes
                const all = members[opts?.targetNode ?? 0]
                if (!all) return { status: Status.ERR_CMD, data: new Uint8Array() }
                const start = arg?.[0] ?? 0
                const page = all.slice(start, start + 2)
                return {
                    status: Status.OK,
                    data: Uint8Array.from([all.length, page.length, ...page.flat()]),
                }
            },
        ),
    }
    return { rpc: rpc as unknown as RemapprRpc, calls }
}

describe('listMembers (GET_MEMBERS)', () => {
    it('pages through every member and leaves the coordinator out', async () => {
        const { rpc, calls } = coordinator({
            0: [record(0, 0xc0, 0, 0x07), record(2, 0xa2, 1, 0x07), record(3, 0xa3, 1, 0x08)],
        })
        const m = await listMembers(rpc)
        expect(m.map((x) => x.shortId)).toEqual([2, 3])
        expect(calls.every((c) => c.ns === Namespace.CLUSTER && c.verb === ClusterVerb.GET_MEMBERS)).toBe(true)
        expect(calls).toHaveLength(2)
    })

    it('is empty where the device serves no cluster', async () => {
        const { rpc } = coordinator({})
        expect(await listMembers(rpc)).toEqual([])
    })
})

describe('buildMembersApi', () => {
    it('lists members with uid, kind and the coordinator they hang off', async () => {
        const { rpc } = coordinator({ 0: [record(0, 0xc0, 0, 0x07), record(3, 0xa3, 1, 0x08)] })
        expect(await buildMembersApi(rpc).list()).toEqual([
            {
                uid: 'a300000000000001',
                shortId: 3,
                via: 0,
                kind: 'mouse',
                side: 1,
                firmwareVersion: '1.2.3',
            },
        ])
    })

    it('refuses to open a member it does not list', async () => {
        const { rpc } = coordinator({ 0: [] })
        await expect(buildMembersApi(rpc).open('00')).rejects.toThrow(/No cluster member/)
    })

    it('re-keys through the coordinator with CLUSTER.REKEY (sealed, no args)', async () => {
        const callMutation = vi.fn(
            async (..._a: unknown[]): Promise<{ status: number; data: Uint8Array }> => ({
                status: Status.OK,
                data: new Uint8Array(),
            }),
        )
        const api = buildMembersApi({ callMutation } as unknown as RemapprRpc)
        await api.rekey()
        expect(callMutation).toHaveBeenLastCalledWith(Namespace.CLUSTER, ClusterVerb.REKEY, undefined, undefined)
        await api.rekey(5)
        expect(callMutation).toHaveBeenLastCalledWith(Namespace.CLUSTER, ClusterVerb.REKEY, undefined, {
            targetNode: 5,
        })
        callMutation.mockResolvedValueOnce({ status: Status.ERR_STATE, data: new Uint8Array() })
        await expect(api.rekey()).rejects.toThrow(/CLUSTER.REKEY/)
    })
})

describe('relayRpc to a cluster member', () => {
    it('sends legacy verbs to the member as COMMON, through the coordinator', async () => {
        const inner = vi.fn(async () => ({ status: Status.OK, data: Uint8Array.of(9) }))
        const rpc = { callUniversalPlain: inner, onClosed: vi.fn() } as unknown as RemapprRpc
        const m = relayRpc(rpc, 5, 2)
        const r = await m.callPlain(Cmd.GET_DEVICE_INFO)
        expect(r.status).toBe(Status.OK)
        expect(inner).toHaveBeenCalledWith(
            Namespace.COMMON,
            Cmd.GET_DEVICE_INFO,
            undefined,
            expect.objectContaining({ targetNode: 5, member: 2 }),
        )
        // A write goes once (no retries); a universal call keeps its namespace.
        await m.callWrite(Cmd.WRITE_CONFIG_BEGIN)
        expect(inner).toHaveBeenLastCalledWith(Namespace.COMMON, Cmd.WRITE_CONFIG_BEGIN, undefined, {
            targetNode: 5,
            member: 2,
        })
        await m.callMutation(Namespace.CLUSTER, ClusterVerb.SET_SIDE, Uint8Array.of(1))
        expect(inner).toHaveBeenLastCalledWith(Namespace.CLUSTER, ClusterVerb.SET_SIDE, Uint8Array.of(1), {
            targetNode: 5,
            member: 2,
        })
        await expect(m.close()).resolves.toBeUndefined()
    })
})
