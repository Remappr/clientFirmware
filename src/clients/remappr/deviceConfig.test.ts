// pattern-check: skip — test wiring: a fake device (config store + COMMON config
// verbs) behind a fake RemapprRpc, so read / write run against the real device
// compiler and decoder. No GoF abstraction.
import { describe, expect, it } from 'vitest'

import type { ConfigDevice } from '../../config/device'
import { buildRemapprDeviceBlob } from '../../config/compilers/remappr/device'

import { TransportError } from '../../errors'

import { buildDeviceConfigApi, emptyDeviceConfig } from './deviceConfig'
import { makeKeylessConfig } from './configRead'
import { Cmd, Namespace, Status } from './protocol'
import type { RemapprRpc, UniversalReply } from './rpc'

interface Call {
    cmd: number
    arg: Uint8Array
    targetNode?: number
    retries?: number
}

interface FakeDevice {
    rpc: RemapprRpc
    calls: Call[]
    /** The active blob (null = no config stored). */
    active: Uint8Array | null
    version: number
}

/** How the relay loses one call: `reply` = the node acted but its reply never
 *  came (the dongle answers ERR_STATE), `request` = the node never saw it,
 *  `timeout` = the node acted and the client timed out first. */
type Drop = 'reply' | 'request' | 'timeout'

/** A device that stores what it is sent, like the firmware's config store: the
 *  staged bytes become active on COMMIT. `refuse` makes VALIDATE fail; `drop`
 *  names the calls the relay loses (by verb and how many of it came before). */
function fakeDevice(
    opts: {
        active?: Uint8Array
        version?: number
        refuse?: boolean
        drop?: (cmd: number, nth: number) => Drop | undefined
    } = {},
): FakeDevice {
    const dev: FakeDevice = {
        rpc: undefined as unknown as RemapprRpc,
        calls: [],
        active: opts.active ?? null,
        version: opts.version ?? 0,
    }
    let staged: number[] = []
    const ok = (data: Uint8Array = new Uint8Array()): UniversalReply => ({
        status: Status.OK,
        data,
    })

    const info = (): Uint8Array => {
        const d = new Uint8Array(16)
        const dv = new DataView(d.buffer)
        dv.setUint16(2, 2, true)
        d[11] = dev.active ? 1 : 0
        dv.setUint32(12, dev.version, true)
        return d
    }

    const handlers: Record<number, (arg: Uint8Array) => UniversalReply> = {
        [Cmd.GET_DEVICE_INFO]: () => ok(info()),
        [Cmd.READ_CONFIG_CHUNK]: (arg) => {
            const dv = new DataView(arg.buffer, arg.byteOffset, arg.byteLength)
            const off = dv.getUint32(0, true)
            const want = dv.getUint16(4, true)
            if (!dev.active) return { status: Status.ERR_STATE, data: new Uint8Array() }
            return ok(dev.active.subarray(off, off + want))
        },
        [Cmd.WRITE_CONFIG_BEGIN]: () => {
            staged = []
            return ok()
        },
        [Cmd.WRITE_CONFIG_CHUNK]: (arg) => {
            staged.push(...arg)
            return ok()
        },
        [Cmd.VALIDATE_CONFIG]: () =>
            opts.refuse ? { status: Status.ERR_ARG, data: new Uint8Array() } : ok(),
        [Cmd.ROLLBACK_CONFIG]: () => {
            staged = []
            return ok()
        },
        [Cmd.COMMIT_CONFIG]: () => {
            const blob = new Uint8Array(staged)
            dev.active = blob
            dev.version = new DataView(blob.buffer).getUint32(8, true)
            return ok()
        },
    }

    dev.rpc = {
        async callUniversalPlain(
            ns: number,
            cmd: number,
            arg: Uint8Array = new Uint8Array(),
            o: { targetNode?: number; retries?: number } = {},
        ): Promise<UniversalReply> {
            expect(ns).toBe(Namespace.COMMON)
            const nth = dev.calls.filter((c) => c.cmd === cmd).length
            dev.calls.push({ cmd, arg, targetNode: o.targetNode, retries: o.retries })
            const drop = opts.drop?.(cmd, nth)
            const lost = { status: Status.ERR_STATE, data: new Uint8Array() }
            if (drop === 'request') return lost
            const h = handlers[cmd]
            const reply = h ? h(arg) : { status: Status.ERR_CMD, data: new Uint8Array() }
            if (drop === 'timeout') throw new TransportError('control response timeout')
            return drop === 'reply' ? lost : reply
        },
    } as unknown as RemapprRpc
    return dev
}

const DONGLE_DOC: ConfigDevice = {
    schemaVersion: 1,
    kind: 'remappr.device',
    meta: { name: 'Desk dongle' },
    personality: 'dongle',
    dongle: { nkro: true, pairWindowMs: 60000, failsafeMs: 150 },
}

const MOUSE_DOC: ConfigDevice = {
    schemaVersion: 1,
    kind: 'remappr.device',
    meta: { name: 'Travel mouse' },
    personality: 'mouse',
    mouse: {
        cpi: 1600,
        accel: [
            [0, 100],
            [10, 150],
        ],
        invertWheel: true,
        swapXY: true,
        scrollDivisor: 2,
        buttonMap: [1, 0, 2, 3, null, 5, 6, 7],
    },
    radio: { keepaliveMs: 60, autoPair: false },
}

const JOYSTICK_DOC: ConfigDevice = {
    schemaVersion: 1,
    kind: 'remappr.device',
    meta: { name: 'Bench stick' },
    personality: 'joystick',
    joystick: {
        hatWays: 4,
        axes: [
            { input: 0, out: 'x', curve: 'aggressive', inner: 8, outer: 5 },
            { input: 1, out: 'y', invert: true, inner: 8, outer: 5 },
        ],
        buttonActions: [null, { action: 'button', button: 10 }],
    },
}

const dongleApi = (dev: FakeDevice) =>
    buildDeviceConfigApi(dev.rpc, {
        personality: 'dongle',
        name: 'Desk dongle',
        writable: true,
    })

describe('buildDeviceConfigApi.read', () => {
    it('reads a device with no stored config as an empty document', async () => {
        const dev = fakeDevice()
        const snap = await dongleApi(dev).read()
        expect(snap).toEqual({
            config: emptyDeviceConfig('dongle', 'Desk dongle'),
            configVersion: 0,
            stored: false,
        })
        // No active config: only the device info was read.
        expect(dev.calls.map((c) => c.cmd)).toEqual([Cmd.GET_DEVICE_INFO])
    })

    it('decodes the stored config back into the document', async () => {
        const blob = buildRemapprDeviceBlob(MOUSE_DOC, { configVersion: 7 })
        const dev = fakeDevice({ active: blob, version: 7 })
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            name: 'Travel mouse',
            writable: true,
        })
        const snap = await api.read()
        expect(snap.stored).toBe(true)
        expect(snap.configVersion).toBe(7)
        expect(snap.config).toEqual(MOUSE_DOC)
        // Universal frames at target 0, each reply small enough for one frame.
        const reads = dev.calls.filter((c) => c.cmd === Cmd.READ_CONFIG_CHUNK)
        expect(reads.length).toBeGreaterThan(1)
        for (const r of reads) expect(r.targetNode).toBeUndefined()
        const want = new DataView(reads[0].arg.buffer).getUint16(4, true)
        expect(want).toBe(48)
    })

    it('decodes a stored joystick config back into the document', async () => {
        const blob = buildRemapprDeviceBlob(JOYSTICK_DOC, { configVersion: 4 })
        const dev = fakeDevice({ active: blob, version: 4 })
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'joystick',
            name: 'Bench stick',
            writable: true,
        })
        const snap = await api.read()
        expect(snap.stored).toBe(true)
        expect(snap.config).toEqual(JOYSTICK_DOC)
    })

    it('refuses a stored config for another device', async () => {
        const blob = buildRemapprDeviceBlob(MOUSE_DOC, { configVersion: 3 })
        const dev = fakeDevice({ active: blob, version: 3 })
        await expect(dongleApi(dev).read()).rejects.toThrow(/mouse config/)
    })

    it('reads a node through the dongle with the relay retries', async () => {
        const blob = buildRemapprDeviceBlob(MOUSE_DOC, { configVersion: 2 })
        const dev = fakeDevice({ active: blob, version: 2 })
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            targetNode: 2,
            name: 'Mouse',
            writable: false,
        })
        expect((await api.read()).config.mouse).toEqual(MOUSE_DOC.mouse)
        for (const c of dev.calls) {
            expect(c.targetNode).toBe(2)
            expect(c.retries).toBeGreaterThan(0)
        }
    })
})

describe('buildDeviceConfigApi.write', () => {
    it('pushes the next version and reads back the same document', async () => {
        const dev = fakeDevice({
            active: buildRemapprDeviceBlob(DONGLE_DOC, { configVersion: 6 }),
            version: 6,
        })
        const api = dongleApi(dev)
        const next: ConfigDevice = {
            ...DONGLE_DOC,
            dongle: { nkro: false, rosterLiveMs: 3000 },
        }
        expect(await api.write(next)).toBe(7)
        expect(dev.version).toBe(7)
        expect((await api.read()).config).toEqual(next)
    })

    it('sends 16-byte-aligned chunks that fit one universal frame', async () => {
        const dev = fakeDevice()
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            name: 'Travel mouse',
            writable: true,
        })
        expect(await api.write(MOUSE_DOC)).toBe(1)
        const chunks = dev.calls.filter((c) => c.cmd === Cmd.WRITE_CONFIG_CHUNK)
        expect(chunks.length).toBeGreaterThan(1)
        for (const c of chunks) {
            expect(c.arg.length).toBeLessThanOrEqual(48)
            expect(c.arg.length % 16).toBe(0)
        }
        expect(dev.calls.map((c) => c.cmd).slice(-2)).toEqual([
            Cmd.VALIDATE_CONFIG,
            Cmd.COMMIT_CONFIG,
        ])
    })

    it('rolls back and rejects when the device refuses the config', async () => {
        const dev = fakeDevice({ refuse: true })
        await expect(dongleApi(dev).write(DONGLE_DOC)).rejects.toThrow(
            /refused the settings/,
        )
        expect(dev.calls.at(-1)?.cmd).toBe(Cmd.ROLLBACK_CONFIG)
        expect(dev.active).toBeNull()
    })

    it('rejects an out-of-range setting before sending anything', async () => {
        const dev = fakeDevice()
        const bad: ConfigDevice = { ...DONGLE_DOC, dongle: { failsafeMs: 10 } }
        await expect(dongleApi(dev).write(bad)).rejects.toThrow(/dongle.failsafeMs/)
        expect(dev.calls).toEqual([])
    })

    it('rejects a document for another device', async () => {
        const dev = fakeDevice()
        await expect(dongleApi(dev).write(MOUSE_DOC)).rejects.toThrow(
            /mouse config cannot go to a dongle/,
        )
        expect(dev.calls).toEqual([])
    })

    it('rejects on a read-only node view', async () => {
        const dev = fakeDevice()
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            targetNode: 2,
            name: 'Mouse',
            writable: false,
        })
        expect(api.writable).toBe(false)
        await expect(api.write(MOUSE_DOC)).rejects.toThrow(/Read-only/)
        expect(dev.calls).toEqual([])
    })
})

describe('a node that takes any node personality (GET_LIMITS bit 25)', () => {
    const api = (dev: FakeDevice, personality: 'mouse' | 'dongle', anyPersonality: boolean) =>
        buildDeviceConfigApi(dev.rpc, { personality, name: 'Bench stick', writable: true, anyPersonality })
    const stored = (doc: ConfigDevice) =>
        fakeDevice({ active: buildRemapprDeviceBlob(doc, { configVersion: 3 }), version: 3 })

    it('refuses another personality without the bit', async () => {
        await expect(api(stored(JOYSTICK_DOC), 'mouse', false).read()).rejects.toThrow(
            /holds a joystick config, not a mouse one/,
        )
        const dev = fakeDevice()
        await expect(api(dev, 'mouse', false).write(JOYSTICK_DOC)).rejects.toThrow(
            /joystick config cannot go to a mouse/,
        )
        expect(dev.calls).toEqual([])
    })

    it('reads it as the document it is and writes it with the bit', async () => {
        const dev = stored(JOYSTICK_DOC)
        const snap = await api(dev, 'mouse', true).read()
        expect(snap.config).toEqual(JOYSTICK_DOC)
        expect(await api(dev, 'mouse', true).write(snap.config)).toBe(4)
        expect((await api(dev, 'mouse', true).read()).config).toEqual(JOYSTICK_DOC)
    })

    it('says so when the device refuses it', async () => {
        const dev = fakeDevice({ refuse: true })
        await expect(api(dev, 'mouse', true).write(JOYSTICK_DOC)).rejects.toThrow(
            /refused this joystick config: it cannot apply everything in it/,
        )
        expect(dev.calls.at(-1)?.cmd).toBe(Cmd.ROLLBACK_CONFIG)
    })

    it('never mixes a dongle with a node', async () => {
        const dev = fakeDevice()
        await expect(api(dev, 'mouse', true).write(DONGLE_DOC)).rejects.toThrow(/cannot go to a mouse/)
        await expect(api(dev, 'dongle', true).write(MOUSE_DOC)).rejects.toThrow(/cannot go to a dongle/)
        expect(dev.calls).toEqual([])
        await expect(api(stored(DONGLE_DOC), 'mouse', true).read()).rejects.toThrow(/dongle config/)
        await expect(api(stored(MOUSE_DOC), 'dongle', true).read()).rejects.toThrow(/mouse config/)
    })
})

describe('buildDeviceConfigApi.write through the dongle', () => {
    const nodeApi = (dev: FakeDevice) =>
        buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            targetNode: 2,
            name: 'Mouse',
            writable: true,
        })
    const count = (dev: FakeDevice, cmd: number) =>
        dev.calls.filter((c) => c.cmd === cmd).length

    it('sends each config verb once, addressed to the node', async () => {
        const dev = fakeDevice()
        expect(await nodeApi(dev).write(MOUSE_DOC)).toBe(1)
        const verbs = dev.calls.filter((c) => c.cmd !== Cmd.GET_DEVICE_INFO)
        for (const c of verbs) {
            expect(c.targetNode).toBe(2)
            expect(c.retries ?? 0).toBe(0)
        }
    })

    it('starts over from BEGIN when the link drops a chunk reply', async () => {
        const dev = fakeDevice({
            drop: (cmd, nth) =>
                cmd === Cmd.WRITE_CONFIG_CHUNK && nth === 1 ? 'reply' : undefined,
        })
        expect(await nodeApi(dev).write(MOUSE_DOC)).toBe(1)
        expect(count(dev, Cmd.WRITE_CONFIG_BEGIN)).toBe(2)
        // The chunk the node took twice did not end up staged twice.
        expect((await nodeApi(dev).read()).config.mouse).toEqual(MOUSE_DOC.mouse)
    })

    it('starts over when a reply times out', async () => {
        const dev = fakeDevice({
            drop: (cmd, nth) =>
                cmd === Cmd.VALIDATE_CONFIG && nth === 0 ? 'timeout' : undefined,
        })
        expect(await nodeApi(dev).write(MOUSE_DOC)).toBe(1)
        expect(count(dev, Cmd.WRITE_CONFIG_BEGIN)).toBe(2)
    })

    it('gives up after three tries', async () => {
        const dev = fakeDevice({
            drop: (cmd) => (cmd === Cmd.WRITE_CONFIG_BEGIN ? 'request' : undefined),
        })
        await expect(nodeApi(dev).write(MOUSE_DOC)).rejects.toThrow(
            'WRITE_CONFIG_BEGIN failed: ERR_STATE',
        )
        expect(count(dev, Cmd.WRITE_CONFIG_BEGIN)).toBe(3)
        expect(dev.active).toBeNull()
    })

    it('counts a COMMIT whose reply was lost when the node shows the version', async () => {
        const dev = fakeDevice({
            drop: (cmd) => (cmd === Cmd.COMMIT_CONFIG ? 'reply' : undefined),
        })
        expect(await nodeApi(dev).write(MOUSE_DOC)).toBe(1)
        expect(dev.version).toBe(1)
        expect(dev.calls.at(-1)?.cmd).toBe(Cmd.GET_DEVICE_INFO)
    })

    it('pushes again when the node never saw the COMMIT', async () => {
        const dev = fakeDevice({
            drop: (cmd, nth) =>
                cmd === Cmd.COMMIT_CONFIG && nth === 0 ? 'request' : undefined,
        })
        expect(await nodeApi(dev).write(MOUSE_DOC)).toBe(1)
        expect(count(dev, Cmd.WRITE_CONFIG_BEGIN)).toBe(2)
        expect(dev.version).toBe(1)
    })

    it('gives up when no COMMIT gets through', async () => {
        const dev = fakeDevice({
            drop: (cmd) => (cmd === Cmd.COMMIT_CONFIG ? 'request' : undefined),
        })
        await expect(nodeApi(dev).write(MOUSE_DOC)).rejects.toThrow(
            'COMMIT_CONFIG failed: ERR_STATE',
        )
        expect(count(dev, Cmd.COMMIT_CONFIG)).toBe(3)
        expect(dev.active).toBeNull()
    })

    it('does not start over on the device itself', async () => {
        const dev = fakeDevice({
            drop: (cmd, nth) =>
                cmd === Cmd.WRITE_CONFIG_CHUNK && nth === 0 ? 'reply' : undefined,
        })
        const api = buildDeviceConfigApi(dev.rpc, {
            personality: 'mouse',
            name: 'Mouse',
            writable: true,
        })
        await expect(api.write(MOUSE_DOC)).rejects.toThrow(
            'WRITE_CONFIG_CHUNK failed: ERR_STATE',
        )
        expect(count(dev, Cmd.WRITE_CONFIG_BEGIN)).toBe(1)
    })
})

describe('buildDeviceConfigApi on a mouse with a button keymap', () => {
    const KEYMAP = {
        ...makeKeylessConfig('Travel mouse'),
        layers: [{ name: 'Base', bindings: Array.from({ length: 8 }, () => ({ type: 'transparent' as const })) }],
        macros: [{ id: 'hello', steps: [{ type: 'tap' as const, key: 'key.keyboard_a' }] }],
    }
    const mouseApi = (dev: FakeDevice) =>
        buildDeviceConfigApi(dev.rpc, { personality: 'mouse', name: 'Travel mouse', writable: true })

    it('writes settings and keymap in one push, and a settings save keeps the keymap', async () => {
        const dev = fakeDevice({ active: buildRemapprDeviceBlob(MOUSE_DOC, { configVersion: 6 }), version: 6 })
        const api = mouseApi(dev)
        expect((await api.read()).keymap).toBeUndefined()
        expect(await api.writeNode(MOUSE_DOC, { keymap: KEYMAP })).toBe(7)
        const after = await api.read()
        expect(after.keymap?.macros?.map((m) => m.id)).toEqual(['hello'])

        // Another tool bumps nothing; a settings-only save carries the keymap.
        expect(await api.write({ ...MOUSE_DOC, mouse: { cpi: 800 } })).toBe(8)
        const again = await api.read()
        expect(again.config.mouse?.cpi).toBe(800)
        expect(again.keymap?.macros?.map((m) => m.id)).toEqual(['hello'])
    })

    it('re-reads the blob to keep when the version moved since its read', async () => {
        const dev = fakeDevice({ active: buildRemapprDeviceBlob(MOUSE_DOC, { configVersion: 1 }), version: 1 })
        const writer = mouseApi(dev)
        await writer.writeNode(MOUSE_DOC, { keymap: KEYMAP })
        // A second client that never read saves settings only.
        expect(await mouseApi(dev).write(MOUSE_DOC)).toBe(3)
        expect((await writer.read()).keymap?.macros?.map((m) => m.id)).toEqual(['hello'])
    })
})
