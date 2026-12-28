import { describe, expect, it, vi } from 'vitest'
import { buildMembersApi, listMembers } from './clusterMembers'
import { discover } from './discovery'
import { relayRpc } from './relayRpc'
import { CLUSTER_FORGET_PEER, ClusterVerb, Cmd, CommonVerb, Namespace, Status } from './protocol'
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

/** A GET_MANIFEST reply listing CLUSTER with `verbs`. */
const manifestReply = (verbs: number[]): number[] => {
    const ns = [Namespace.CLUSTER, 1, ...le16(verbs.length), ...verbs.flatMap((v) => [v, 0, 0, 0])]
    return [...le16(1), ...le16(ns.length), ...ns]
}
/** A personality map listing COMMON with GET_MANIFEST in its verb mask. */
const personalityReply = [0, 0, 2, 1, Namespace.COMMON, ...le16(1 << CommonVerb.GET_MANIFEST), 0, 0, 0, 0]

/** A coordinator answering GET_MEMBERS (2 per page) for `targetNode`, and
 *  GET_MANIFEST with the CLUSTER verbs in `clusterVerbs` (none: no manifest). */
function coordinator(members: Record<number, number[][]>, clusterVerbs: Record<number, number[]> = {}) {
    const calls: { ns: number; verb: number; opts: unknown }[] = []
    const rpc = {
        callUniversalPlain: vi.fn(
            async (ns: number, verb: number, arg?: Uint8Array, opts?: { targetNode?: number }) => {
                calls.push({ ns, verb, opts })
                if (ns === Namespace.DONGLE)
                    return { status: Status.OK, data: new Uint8Array() } // no nodes
                if (ns === Namespace.COMMON) {
                    const verbs = clusterVerbs[opts?.targetNode ?? 0]
                    if (!verbs) return { status: Status.ERR_CMD, data: new Uint8Array() }
                    const reply = verb === CommonVerb.GET_MANIFEST ? manifestReply(verbs) : personalityReply
                    return { status: Status.OK, data: Uint8Array.from(reply) }
                }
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
                link: 'wired',
                rekeyable: false,
                forgettable: false,
            },
        ])
    })

    it('flags REKEY / FORGET from one manifest read per coordinator, and names the link', async () => {
        const { rpc, calls } = coordinator(
            { 0: [record(0, 0xc0, 0, 0x07), record(2, 0xa2, 2, 0x07), record(3, 0xa3, 3, 0x08), record(4, 0xa4, 9, 0)] },
            { 0: [ClusterVerb.GET_MEMBERS, ClusterVerb.REKEY, ClusterVerb.FORGET] },
        )
        const api = buildMembersApi(rpc)
        const views = await api.list()
        expect(views.map((v) => [v.link, v.rekeyable, v.forgettable])).toEqual([
            ['esb', true, true],
            ['ble', true, true],
            [undefined, true, true],
        ])
        expect(calls.filter((c) => c.verb === CommonVerb.GET_MANIFEST && c.ns === Namespace.COMMON)).toHaveLength(1)
        expect(await api.capabilities()).toEqual({ rekey: true, forget: true })
    })

    it('takes the attached device\'s manifest from discovery when given', async () => {
        const { rpc, calls } = coordinator({ 0: [record(0, 0xc0, 0, 0x07), record(2, 0xa2, 2, 0x07)] })
        const manifest = { namespaces: [{ namespace: Namespace.CLUSTER, nsVersion: 1, verbs: [{ verb: ClusterVerb.REKEY, flags: 0, minArg: 0 }] }] }
        const api = buildMembersApi(rpc, { manifest })
        expect((await api.list())[0]).toMatchObject({ rekeyable: true, forgettable: false })
        expect(await api.capabilities()).toEqual({ rekey: true, forget: false })
        expect(calls.some((c) => c.ns === Namespace.COMMON)).toBe(false)
    })

    it('says no capability where the coordinator has no manifest', async () => {
        const { rpc } = coordinator({ 0: [] })
        expect(await buildMembersApi(rpc).capabilities(7)).toEqual({ rekey: false, forget: false })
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

    it('forgets a member with CLUSTER.FORGET (sealed, u16 short_id LE)', async () => {
        const callMutation = vi.fn(
            async (..._a: unknown[]): Promise<{ status: number; data: Uint8Array }> => ({
                status: Status.OK,
                data: new Uint8Array(),
            }),
        )
        const api = buildMembersApi({ callMutation } as unknown as RemapprRpc)
        await api.forget(0x0102)
        expect(callMutation).toHaveBeenLastCalledWith(
            Namespace.CLUSTER,
            ClusterVerb.FORGET,
            Uint8Array.of(0x02, 0x01),
            undefined,
        )
        await api.forget(CLUSTER_FORGET_PEER, 5)
        expect(callMutation).toHaveBeenLastCalledWith(
            Namespace.CLUSTER,
            ClusterVerb.FORGET,
            Uint8Array.of(0xff, 0xff),
            { targetNode: 5 },
        )
        await api.forgetPeer(6)
        expect(callMutation).toHaveBeenLastCalledWith(
            Namespace.CLUSTER,
            ClusterVerb.FORGET,
            Uint8Array.of(0xff, 0xff),
            { targetNode: 6 },
        )
        await expect(api.forget(0x10000)).rejects.toThrow(/out of range/)
        callMutation.mockResolvedValueOnce({ status: Status.ERR_STATE, data: new Uint8Array() })
        await expect(api.forget(2)).rejects.toThrow(/disconnect it first/)
        callMutation.mockResolvedValueOnce({ status: Status.ERR_ARG, data: new Uint8Array() })
        await expect(api.forget(2)).rejects.toThrow(/no such member/)
        callMutation.mockResolvedValueOnce({ status: Status.ERR_CMD, data: new Uint8Array() })
        await expect(api.forget(2)).rejects.toThrow(/CLUSTER.FORGET → ERR_CMD/)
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

    it('reads the feature list of a member again when a reply is lost', async () => {
        const deviceInfo = [1, 0, 2, 0, 1, 0, ...Array(10).fill(0)]
        const replies: Record<number, number[]> = {
            [Cmd.GET_DEVICE_INFO]: deviceInfo,
            [CommonVerb.GET_PERSONALITY_MAP]: personalityReply,
            [CommonVerb.GET_MANIFEST]: manifestReply([ClusterVerb.REKEY]),
        }
        const sent: number[] = []
        // As rpc.ts: a lost reply is asked for again only when the caller allows it.
        const inner = async (_ns: number, verb: number, _arg?: Uint8Array, opts: { retries?: number } = {}) => {
            sent.push(verb)
            const lost = verb === CommonVerb.GET_MANIFEST
            if (lost && !opts.retries) throw new Error('control response timeout')
            if (lost) sent.push(verb)
            const data = replies[verb]
            return data ? { status: Status.OK, data: Uint8Array.from(data) } : { status: Status.ERR_CMD, data: new Uint8Array() }
        }
        const member = relayRpc({ callUniversalPlain: inner } as unknown as RemapprRpc, 0, 2)
        const { manifest } = await discover(member)
        expect(manifest?.namespaces.map((n) => n.namespace)).toEqual([Namespace.CLUSTER])
        expect(sent.filter((v) => v === CommonVerb.GET_MANIFEST)).toHaveLength(2)
    })
})
