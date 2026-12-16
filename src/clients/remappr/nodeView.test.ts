// pattern-check: skip — test wiring: a fake RemapprRpc routes the relayed
// discovery + config reads (§6.2 COMMON relay) to a real buildRemapprBlob fixture,
// so the node-view path is exercised end-to-end (roster → relayed read → decode →
// service) without hardware. No GoF abstraction.
import { describe, expect, it } from 'vitest'

import { parseKeymap } from '../../config'
import { buildRemapprBlob } from '../../config/compilers/remappr'

import { crc16Kermit } from './deviceIdentity'
import { buildNodesApi, SEALED_RELAY_REASON } from './nodeView'
import {
    Cap,
    Cmd,
    CommonVerb,
    DongleVerb,
    Namespace,
    NODE_RECORD_LEN,
    Status,
} from './protocol'
import type { RemapprRpc, UniversalReply } from './rpc'
import { plainMutations } from './plainRpc.fixture'

/* ── seed config + active blob (the node's "active" config) ──────────────── */

const SEED_VERSION = 5

const SEED_CONFIG = parseKeymap(`{
    "schemaVersion": 1, "kind": "remappr.keymap",
    "meta": { "name": "Node Test", "target": "zmk" },
    "keyboard": { "id": "nt", "name": "Node Test",
        "keys": [{"x":0,"y":0},{"x":1,"y":0},{"x":2,"y":0},{"x":3,"y":0}] },
    "layers": [
        { "name": "base", "bindings": ["A", "B", {"type":"transparent"}, "D"] },
        { "name": "fn", "bindings": [
            {"type":"transparent"}, {"type":"transparent"},
            {"type":"transparent"}, {"type":"transparent"}] }
    ]
}`)

const SEED_BLOB = buildRemapprBlob(SEED_CONFIG, {
    configVersion: SEED_VERSION,
}).blob

/* ── wire byte helpers ──────────────────────────────────────────────────── */

/** A 16-byte GET_DEVICE_INFO record: proto-v2, hasActive, fw 1.2.3. */
function deviceInfoBytes(): Uint8Array {
    const d = new Uint8Array(16)
    const dv = new DataView(d.buffer)
    dv.setUint16(0, 1, true) // protoMin
    dv.setUint16(2, 2, true) // protoMax = 2 (universal)
    dv.setUint16(4, 1, true) // schemaVersion
    d[6] = 1 // fwMajor
    d[7] = 2 // fwMinor
    d[8] = 3 // fwPatch
    dv.setUint16(9, 0, true) // hwRev
    d[11] = 1 // hasActive
    dv.setUint32(12, SEED_VERSION, true) // configVersion
    return d
}

/** Pack one DONGLE.LIST_NODES record (§5.9, 15 bytes). */
function nodeRecordBytes(
    shortId: number,
    personality: number,
    flags: number,
    hop: number,
    rssi: number,
    tail: number[],
    role = 0,
    battery = 0xff,
): Uint8Array {
    const d = new Uint8Array(NODE_RECORD_LEN)
    const dv = new DataView(d.buffer)
    dv.setUint16(0, shortId, true)
    d[2] = personality
    d[3] = 1 // pipe
    d[4] = flags // bit0 online, bit1 bonded, bit3 master
    d[5] = hop
    d[6] = rssi & 0xff // i8
    for (let i = 0; i < 6; i++) d[7 + i] = tail[i] ?? 0
    d[13] = battery // battery_soc, 0xff = unknown
    d[14] = role // §5 election-role low byte
    return d
}

const ROSTER = new Uint8Array([
    // flags 0x0b = online+bonded+master, role 0x01 = STANDALONE_MAIN
    ...nodeRecordBytes(0x0007, 2, 0x0b, 0, -40, [1, 2, 3, 4, 5, 6], 0x01),
    ...nodeRecordBytes(0x0009, 5, 0x01, 1, -72, [9, 9, 9, 9, 9, 9]),
])

/** An identity block carrying only the uid field (firmware lib/identity). */
function identityBlock(uid: number[], flags?: number): Uint8Array {
    const fields = [0x04, uid.length, ...uid, ...(flags === undefined ? [] : [0x02, 1, flags])]
    const body = [0x52, 0x4d, 0x50, 0x52, 2, 0, fields.length, ...fields]
    const crc = crc16Kermit(Uint8Array.from(body))
    return Uint8Array.from([...body, crc & 0xff, crc >> 8])
}

/* ── a fake RPC that answers the relayed reads ──────────────────────────── */

interface FakeRpc {
    rpc: RemapprRpc
    targets: number[] // targetNode of every relayed read seen
    closed: boolean
    closeCalls: number
}

/** A 16-byte GET_LIMITS record with a config store (max_config_bytes 4096). */
function limitsBytes(): Uint8Array {
    const d = new Uint8Array(16)
    const dv = new DataView(d.buffer)
    dv.setUint16(0, 48, true) // max unsealed chunk
    dv.setUint16(4, 64, true) // transport frame cap
    dv.setUint16(6, 16, true) // blob align
    dv.setUint16(8, 4096, true) // max config bytes
    return d
}

function makeRpc(
    opts: {
        roster?: Uint8Array
        personality?: number
        namespaces?: number[]
        /** The node reports a config store (GET_LIMITS). */
        configStore?: boolean
        /** GET_IDENTITY uid per node short-id; others answer ERR_CMD. */
        uids?: Record<number, number[]>
        /** Identity flags the nodes with a uid report. */
        identityFlags?: number
        /** Every relayed call, as `ns:verb@target`. */
        calls?: string[]
        /** GET_CAPABILITIES bits the node answers with. */
        caps?: number
        /** The dongle's own GET_IDENTITY block (target 0). */
        dongleIdentity?: Uint8Array
    } = {},
): FakeRpc {
    const state: FakeRpc = {
        targets: [],
        closed: false,
        closeCalls: 0,
        rpc: undefined as unknown as RemapprRpc,
    }
    const ok = (data: Uint8Array): UniversalReply => ({ status: Status.OK, data })
    const errCmd: UniversalReply = {
        status: Status.ERR_CMD,
        data: new Uint8Array(),
    }

    state.rpc = plainMutations({
        async callUniversalPlain(
            namespace: number,
            verb: number,
            arg: Uint8Array = new Uint8Array(),
            o: { targetNode?: number } = {},
        ): Promise<UniversalReply> {
            const target = o.targetNode ?? 0
            opts.calls?.push(`${namespace}:${verb}@${target}`)
            if (namespace === Namespace.DONGLE && verb === DongleVerb.LIST_NODES) {
                return opts.roster ? ok(opts.roster) : errCmd
            }
            // Everything else is a relayed read addressed to a node.
            state.targets.push(target)
            if (namespace === Namespace.COMMON && verb === Cmd.GET_DEVICE_INFO) {
                return ok(deviceInfoBytes())
            }
            if (
                namespace === Namespace.COMMON &&
                verb === CommonVerb.GET_PERSONALITY_MAP &&
                opts.personality !== undefined
            ) {
                // role NODE, personality, proto 2, the namespaces (all verbs),
                // hw caps 0.
                const ns = opts.namespaces ?? []
                return ok(
                    new Uint8Array([
                        0,
                        opts.personality,
                        2,
                        ns.length,
                        ...ns.flatMap((n) => [n, 0xff, 0xff]),
                        0,
                        0,
                        0,
                        0,
                    ]),
                )
            }
            if (
                namespace === Namespace.COMMON &&
                verb === CommonVerb.GET_LIMITS &&
                opts.configStore
            ) {
                return ok(limitsBytes())
            }
            if (
                namespace === Namespace.COMMON &&
                verb === Cmd.GET_CAPABILITIES &&
                opts.caps !== undefined
            ) {
                const d = new Uint8Array(4)
                new DataView(d.buffer).setUint32(0, opts.caps, true)
                return ok(d)
            }
            if (
                namespace === Namespace.COMMON &&
                verb === CommonVerb.GET_IDENTITY &&
                target === 0 &&
                opts.dongleIdentity
            ) {
                return ok(opts.dongleIdentity)
            }
            const uid = opts.uids?.[target]
            if (namespace === Namespace.COMMON && verb === CommonVerb.GET_IDENTITY && uid) {
                return ok(identityBlock(uid, opts.identityFlags))
            }
            if (namespace === Namespace.COMMON && verb === Cmd.READ_CONFIG_CHUNK) {
                const dv = new DataView(arg.buffer, arg.byteOffset, arg.byteLength)
                const offset = dv.getUint32(0, true)
                if (offset >= SEED_BLOB.length) return ok(new Uint8Array())
                return ok(SEED_BLOB.subarray(offset, offset + 58))
            }
            // Personality / limits / keyboard geometry absent → forces the
            // synthetic-layout + 8-layer-default fallbacks. Read still succeeds.
            return errCmd
        },
        async callPlain() {
            return { cmd: 0, seq: 0, status: Status.ERR_CMD, data: new Uint8Array() }
        },
        async callSealed() {
            return { cmd: 0, seq: 0, status: Status.ERR_AUTH, data: new Uint8Array() }
        },
        async callSealedRelay() {
            return { cmd: 0, seq: 0, status: Status.ERR_AUTH, data: new Uint8Array() }
        },
        subscribeInput() {
            return () => undefined
        },
        onClosed() {
            return () => undefined
        },
        async close() {
            state.closeCalls++
            state.closed = true
        },
    }) as unknown as RemapprRpc

    return state
}

/* ── tests ──────────────────────────────────────────────────────────────── */

describe('buildNodesApi.list', () => {
    it('maps the DONGLE roster to firmware-neutral NodeViews', async () => {
        const { rpc } = makeRpc({ roster: ROSTER })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes).toHaveLength(2)
        expect(nodes[0]).toEqual({
            id: 0x0007,
            label: 'Mouse 0x0007',
            personality: 2,
            kind: 'mouse',
            online: true,
            secured: false,
            deviceId: '010203040506',
            bonded: true,
            rssi: -40,
            hopCount: 0,
            isMaster: true,
            nodeRole: 0x01,
            clusterRole: 'standalone',
        })
        expect(nodes[1]).toMatchObject({
            id: 0x0009,
            label: 'Joystick 0x0009',
            kind: 'joystick', // personality 5
            online: true,
            bonded: false,
            rssi: -72,
            hopCount: 1,
            isMaster: false,
            nodeRole: 0,
        })
        expect(nodes[1].clusterRole).toBeUndefined()
    })

    it('keeps the secured bit apart from online', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0002, 1, 0x07, 0, -50, []), // online+bonded+secured
            ...nodeRecordBytes(0x0003, 1, 0x03, 0, -50, []), // heard, no session
        ])
        const { rpc } = makeRpc({ roster })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes.map((n) => [n.online, n.secured])).toEqual([
            [true, true],
            [true, false],
        ])
    })

    it('names the device id only when the bond carries one', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0002, 1, 0x03, 0, 0, [0xab, 0, 0, 0, 0, 0x01]),
            ...nodeRecordBytes(0x0003, 1, 0x03, 0, 0, []), // legacy bond
        ])
        const { rpc } = makeRpc({ roster })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes.map((n) => n.deviceId)).toEqual(['ab0000000001', undefined])
    })

    it('decodes the cluster role from the role bits', async () => {
        const roster = new Uint8Array([
            // CLUSTER_MAIN | USB_OUTPUT: a coordinator that also drives USB
            ...nodeRecordBytes(0x0002, 1, 0x0b, 0, 0, [], 0x12),
            ...nodeRecordBytes(0x0003, 1, 0x03, 1, 0, [], 0x04), // FOLLOWER
            ...nodeRecordBytes(0x0004, 2, 0x0b, 0, 0, [], 0x01), // STANDALONE_MAIN
            ...nodeRecordBytes(0x0005, 1, 0x03, 0, 0, [], 0x20), // RADIO_OUTPUT only
        ])
        const { rpc } = makeRpc({ roster })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes.map((n) => n.clusterRole)).toEqual([
            'coordinator',
            'follower',
            'standalone',
            undefined,
        ])
    })

    it('carries the reported charge and the charging bit', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0002, 2, 0x13, 0, -50, [], 0, 73), // +charging 0x10
            ...nodeRecordBytes(0x0003, 2, 0x03, 0, -50, [], 0, 0),
            ...nodeRecordBytes(0x0004, 2, 0x13, 0, -50, []), // unknown soc
        ])
        const { rpc } = makeRpc({ roster })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes.map((n) => n.battery)).toEqual([
            { level: 73, charging: true },
            { level: 0, charging: false },
            undefined,
        ])
    })

    it('names no kind for a personality that is never a node', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0003, 0, 0x01, 0, 0, []), // config tool
            ...nodeRecordBytes(0x0004, 4, 0x01, 0, 0, []), // dongle
        ])
        const { rpc } = makeRpc({ roster })
        const nodes = await buildNodesApi(rpc).list()

        expect(nodes.map((n) => n.kind)).toEqual([undefined, undefined])
        expect(nodes.map((n) => n.label)).toEqual([
            'Node 0x0003',
            'Node 0x0004',
        ])
    })

    it('reads each online node uid through the relay once', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0002, 1, 0x03, 0, -50, [1]), // online, has the verb
            ...nodeRecordBytes(0x0003, 1, 0x03, 0, -50, [2]), // online, older firmware
            ...nodeRecordBytes(0x0004, 1, 0x02, 0, -50, [3]), // offline: not asked
        ])
        const fake = makeRpc({ roster, uids: { 2: [0xde, 0xad, 0, 0, 0, 0, 0, 1] } })
        const api = buildNodesApi(fake.rpc)

        const first = await api.list()
        expect(first.map((n) => n.uid)).toEqual(['dead000000000001', undefined, undefined])
        // The dongle's own identity first (0): an older one lists no nodes.
        expect(fake.targets).toEqual([0, 2, 3])
        await api.list()
        // The answer is kept; the node without one is asked again.
        expect(fake.targets).toEqual([0, 2, 3, 0, 3])
    })

    it('takes node uids from the dongle identity, relaying nothing', async () => {
        const roster = new Uint8Array([
            ...nodeRecordBytes(0x0002, 1, 0x03, 0, -50, [1]),
            ...nodeRecordBytes(0x0005, 2, 0x03, 0, -50, [2]),
        ])
        const node = (uid: number, pers: number, sid: number): number[] => [
            0x09, 12, ...Array(7).fill(0), uid, pers, 0b11, sid, 0,
        ]
        const fields = [0x01, 1, 4, ...node(0xaa, 2, 5), ...node(0xbb, 1, 2)]
        const body = [0x52, 0x4d, 0x50, 0x52, 2, 0, fields.length, ...fields]
        const crc = crc16Kermit(Uint8Array.from(body))
        const dongleId = Uint8Array.from([...body, crc & 0xff, crc >> 8])
        const fake = makeRpc({ roster, dongleIdentity: dongleId })

        const nodes = await buildNodesApi(fake.rpc).list()
        expect(nodes.map((n) => n.uid)).toEqual(['00000000000000bb', '00000000000000aa'])
        expect(fake.targets).toEqual([0]) // one local read, no relayed one
    })

    it('returns [] for a directly-attached (non-dongle) device', async () => {
        const { rpc } = makeRpc() // LIST_NODES → ERR_CMD
        expect(await buildNodesApi(rpc).list()).toEqual([])
    })
})

describe('buildNodesApi.open (keyboard node view)', () => {
    it('assembles a relayed read into an editable service', async () => {
        const { rpc, targets } = makeRpc({ roster: ROSTER })
        const svc = await buildNodesApi(rpc).open(0x0007)

        // Every relayed read addressed the node, not the dongle.
        expect(targets.length).toBeGreaterThan(0)
        expect(targets.every((t) => t === 0x0007)).toBe(true)

        // Editable over the relay; the dongle forwards no live key events.
        expect(svc.capabilities.readOnly).toBeFalsy()
        expect(svc.capabilities.rename).toBe(true)
        expect(svc.nodes).toBeUndefined() // no nesting

        // Device identity comes from the relayed device-info.
        expect(svc.deviceInfo.name).toBe('Remappr Node 0x0007')
        expect(svc.deviceInfo.firmwareVersion).toBe('1.2.3')
        expect(svc.deviceInfo.vid).toBe(0)

        // The decoded config is the node's active keymap.
        const keymap = await svc.getKeymap()
        expect(keymap.layers).toHaveLength(2)
        expect(keymap.layers[0].keys).toHaveLength(4)
        const geom = await svc.getPhysicalLayouts()
        expect(geom.layouts[0].keys).toHaveLength(4) // synthetic grid fallback
    })

    it('stays read-only for a node that wants a sealed session', async () => {
        const { rpc } = makeRpc({
            roster: ROSTER,
            uids: { 7: [1, 2, 3, 4, 5, 6, 7, 8] },
            identityFlags: 1, // AUTH_REQUIRED
        })
        const svc = await buildNodesApi(rpc).open(0x0007)

        expect(svc.capabilities.readOnly).toBe(true)
        expect(svc.capabilities.readOnlyReason).toBe(SEALED_RELAY_REASON)

        await expect(
            svc.setKey(0, 0, { kind: 'transparent', params: [] } as never),
        ).rejects.toThrow(SEALED_RELAY_REASON)
        await expect(svc.addLayer()).rejects.toThrow(SEALED_RELAY_REASON)
        await expect(svc.removeLayer(0)).rejects.toThrow(SEALED_RELAY_REASON)
        await expect(svc.renameLayer(0, 'x')).rejects.toThrow(SEALED_RELAY_REASON)
        await expect(svc.commit()).rejects.toThrow(SEALED_RELAY_REASON)
    })

    it('gets cluster status, read through the relay, when the node has it', async () => {
        const without = await buildNodesApi(makeRpc({ roster: ROSTER }).rpc).open(0x0007)
        expect(without.cluster).toBeUndefined()

        const calls: string[] = []
        const { rpc } = makeRpc({ roster: ROSTER, caps: Cap.CLUSTER_DIAG, calls })
        const svc = await buildNodesApi(rpc).open(0x0007)
        expect(svc.cluster).toBeDefined()
        calls.length = 0
        await svc.cluster!.getDiag().catch(() => undefined)
        expect(calls).toEqual([`${Namespace.COMMON}:${CommonVerb.GET_CLUSTER_DIAG}@7`])
    })

    it('sends its config writes to the node as COMMON verbs', async () => {
        const calls: string[] = []
        const { rpc } = makeRpc({ roster: ROSTER, calls })
        const svc = await buildNodesApi(rpc).open(0x0007)
        calls.length = 0

        await svc.renameLayer(0, 'Base').catch(() => undefined)
        await svc.commit().catch(() => undefined)

        // Staging went out as universal COMMON frames to the node, never the
        // dongle itself.
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.every((c) => c.endsWith('@7'))).toBe(true)
        expect(calls).toContain(`${Namespace.COMMON}:${Cmd.WRITE_CONFIG_BEGIN}@7`)
    })

    it('names a node a keyboard only when it says it is one', async () => {
        const { rpc } = makeRpc({ roster: ROSTER, personality: 1 })
        const svc = await buildNodesApi(rpc).open(0x0007)

        expect(svc.deviceInfo.name).toBe('Remappr Keyboard 0x0007')
    })

    it('carries the node uid in its device info, none without the verb', async () => {
        const uid = [1, 2, 3, 4, 5, 6, 7, 8]
        for (const personality of [1, 2]) {
            const { rpc } = makeRpc({ roster: ROSTER, personality, configStore: true, uids: { 7: uid } })
            expect((await buildNodesApi(rpc).open(0x0007)).deviceInfo.uid).toBe('0102030405060708')
        }
        const { rpc } = makeRpc({ roster: ROSTER })
        expect((await buildNodesApi(rpc).open(0x0007)).deviceInfo.uid).toBeUndefined()
    })

    it('disconnect leaves the shared dongle RPC intact', async () => {
        const fake = makeRpc({ roster: ROSTER })
        const svc = await buildNodesApi(fake.rpc).open(0x0007)

        await svc.disconnect()
        expect(fake.closeCalls).toBe(0) // never tears down the shared transport
        expect(fake.closed).toBe(false)
    })
})

describe('buildNodesApi.open (mouse node)', () => {
    it('opens a mouse as the mouse service, editable through the relay', async () => {
        const fake = makeRpc({ roster: ROSTER, personality: 2, configStore: true })
        const svc = await buildNodesApi(fake.rpc).open(0x0007)

        expect(svc.kind).toBe('mouse')
        expect(svc.deviceInfo.name).toBe('Remappr Mouse 0x0007')
        expect(svc.capabilities.readOnly).toBeUndefined()
        expect(svc.device?.personality).toBe('mouse')
        expect(svc.device?.writable).toBe(true)
        expect(svc.motion?.writable).toBe(true)
        expect(svc.controls?.setBinding).toBeDefined()
        expect(svc.device?.draft).toBeDefined()
        // A change goes out (the fake answers ERR_CMD), addressed to the node.
        await expect(svc.motion?.setDpi(800)).rejects.toThrow(/SET_DPI/)
        expect(fake.targets.every((t) => t === 0x0007)).toBe(true)
        await svc.disconnect()
        expect(fake.closeCalls).toBe(0)
    })
})

describe('buildNodesApi.open (joystick node)', () => {
    it('opens a joystick as the joystick service, editable through the relay', async () => {
        const fake = makeRpc({
            roster: ROSTER,
            personality: 5,
            namespaces: [Namespace.JOYSTICK],
            configStore: true,
        })
        const svc = await buildNodesApi(fake.rpc).open(0x0009)

        expect(svc.kind).toBe('joystick')
        expect(svc.deviceInfo.name).toBe('Remappr Joystick 0x0009')
        expect(svc.capabilities.readOnly).toBeUndefined()
        expect(svc.device?.personality).toBe('joystick')
        expect(svc.device?.writable).toBe(true)
        expect(svc.controls?.setBinding).toBeDefined()
        expect(svc.device?.draft).toBeDefined()
        expect(svc.joystick?.writable).toBe(true)
        await expect(svc.joystick?.calibrate('begin')).rejects.toThrow(/CALIBRATE/)
        await expect(svc.joystick?.getState()).rejects.toThrow(/GET_AXIS_STATE/)
        expect(fake.targets.every((t) => t === 0x0009)).toBe(true)
        await svc.disconnect()
        expect(fake.closeCalls).toBe(0)
    })
})
