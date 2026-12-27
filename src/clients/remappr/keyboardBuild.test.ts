// pattern-check: skip — vitest cases over the keyboard assembly with a fake device
//
// What a keyboard node offers beside its keymap: the live pointer and gamepad
// controls and the report rate, gated on the namespaces the firmware lists.
import { describe, expect, it } from 'vitest'
import { buildRemapprBlob } from '../../config/compilers/remappr'
import { TableId } from '../../config/compilers/remappr/blobWriter'
import { readBlobFrames } from '../../config/compilers/remappr/decode'
import { buildRemapprDeviceBlob } from '../../config/compilers/remappr/device'
import { defaultConfig } from './configRead'
import {
    compositeDiscovery,
    compositeRpc,
    type Image,
    IMAGES,
    partsReply,
    POS,
    readsBlob,
    type SeenCall,
} from './compositeDevice.fixture'
import { FakeConfigDevice } from './fakeConfigDevice.fixture'
import { buildKeyboardService, type KeyboardBuild } from './keyboardBuild'
import { mergeNodeBlob } from './nodeKeymap'
import { REMAPPR_KIND_KEYPRESS } from './actions'
import { Cmd, JoystickVerb, MouseVerb, Namespace, SensorVerb } from './protocol'
import { relayRpc } from './relayRpc'

/** GET_MOTION_CONFIG: 50..26000 step 50, at 1600, curve, normal wheel. */
const MOTION = Uint8Array.of(1, 0, 50, 0, 0x90, 0x65, 50, 0, 0x40, 0x06, 1, 0)
/** GET_RATE_LIMITS: 125..1000 Hz, USB 1000, no radio, at 1000. */
const RATE = Uint8Array.of(1, 0x0f, 0xe8, 3, 0, 0, 0xe8, 3)

const answer = ({ ns, verb }: SeenCall): Uint8Array | undefined => {
    if (ns === Namespace.MOUSE) return verb === MouseVerb.GET_MOTION_CONFIG ? MOTION : new Uint8Array()
    if (ns === Namespace.JOYSTICK) return new Uint8Array()
    if (ns === Namespace.SENSOR) return partsReply({ ns, verb }) ?? Uint8Array.of(1, 1, 1, 0, 0, 0, 0, 0)
    if (ns !== Namespace.COMMON) return undefined
    if (verb === Cmd.GET_RATE_LIMITS) return RATE
    if (verb === Cmd.SET_REPORT_RATE) return Uint8Array.of(0xf4, 1)
    return undefined
}

const build = (
    image: Image,
    discovery: Parameters<typeof compositeDiscovery>[1] = {},
    opts: Partial<KeyboardBuild> = {},
) => {
    const dev = compositeRpc(image, answer)
    return {
        ...dev,
        service: buildKeyboardService(dev.rpc, {
            discovery: compositeDiscovery(image, discovery),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
            ...opts,
        }),
    }
}

describe('live controls of a keyboard node', () => {
    it('a keyboard with a trackball and a gamepad has them all, and stays a keyboard', async () => {
        const { service, calls } = build('gamepad')
        const s = await service
        expect(s.kind).toBe('keyboard')
        expect(s.controls).toBeUndefined()
        expect(s.device?.personality).toBe('keyboard')
        expect((await s.motion!.getConfig()).dpi).toBe(1600)
        await s.motion!.setDpi(800)
        expect(calls.at(-1)).toMatchObject({ ns: Namespace.MOUSE, verb: MouseVerb.SET_DPI })
        expect(s.joystick!.sticks()).toEqual([
            { controlId: 'stick:0', name: 'Left stick', x: 0, y: 1 },
        ])
        await s.joystick!.calibrate('begin')
        // Calibration belongs to the analog parts, both of them.
        expect(calls.slice(-2)).toMatchObject([
            { ns: Namespace.SENSOR, verb: SensorVerb.RUN_PROCEDURE },
            { ns: Namespace.SENSOR, verb: SensorVerb.RUN_PROCEDURE },
        ])
        expect((await s.reportRate!.get()).supported).toEqual([125, 250, 500, 1000])
        expect(await s.reportRate!.set(500)).toBe(500)
    })

    it('a trackball alone has no gamepad controls', async () => {
        const s = await build('trackball').service
        expect(s.motion).toBeDefined()
        expect(s.reportRate).toBeDefined()
        expect(s.joystick).toBeUndefined()
    })

    it('a plain keyboard with mouse keys has none, whatever its pointer function bit says', async () => {
        const discovery = compositeDiscovery('keyboard')
        expect(discovery.personality!.functionBits! & 0x08).not.toBe(0)
        const s = await build('keyboard').service
        expect([s.motion, s.joystick, s.reportRate]).toEqual([undefined, undefined, undefined])
    })

    it('firmware without a namespace list has none', async () => {
        const s = await build('gamepad', { list: false }).service
        expect([s.motion, s.joystick, s.reportRate]).toEqual([undefined, undefined, undefined])
    })

    it('a read-only view reads them and changes nothing', async () => {
        const { service, calls } = build('gamepad', {}, { readOnlyReason: 'sealed' })
        const s = await service
        expect([s.motion!.writable, s.joystick!.writable, s.reportRate!.writable]).toEqual([false, false, false])
        expect((await s.motion!.getConfig()).dpi).toBe(1600)
        const sent = calls.length
        await expect(s.motion!.setDpi(800)).rejects.toThrow(/Read-only/)
        await expect(s.joystick!.calibrate('begin')).rejects.toThrow(/Read-only/)
        await expect(s.reportRate!.set(500)).rejects.toThrow(/Read-only/)
        expect(calls).toHaveLength(sent)
    })

    it('a keyboard whose keymap cannot be read offers no writes either', async () => {
        const dev = compositeRpc('trackball', readsBlob(new Uint8Array(40)))
        const s = await buildKeyboardService(dev.rpc, {
            discovery: compositeDiscovery('trackball', { hasActive: true }),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
        })
        expect(s.capabilities.readOnly).toBe(true)
        expect(s.motion!.writable).toBe(false)
    })

    it.each([
        ['a node behind the dongle', [7], { targetNode: 7 }],
        ['a cluster member', [0, 2], { targetNode: 0, member: 2 }],
    ] as const)('%s: every call goes to it', async (_name, [node, member], to) => {
        const { rpc, calls } = compositeRpc('gamepad', answer)
        const s = await buildKeyboardService(relayRpc(rpc, node, member), {
            discovery: compositeDiscovery('gamepad'),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
            sharesTransport: true,
        })
        calls.length = 0
        await s.motion!.setDpi(800)
        await s.joystick!.setAxisMap(0, 1, { invert: false })
        await s.reportRate!.set(500)
        const isPartList = (c: SeenCall): boolean => c.ns === Namespace.SENSOR && c.verb === SensorVerb.GET_SENSORS
        expect(calls.filter((c) => !isPartList(c)).map((c) => c.verb)).toEqual([
            MouseVerb.SET_DPI,
            JoystickVerb.SET_AXIS_MAP,
            SensorVerb.SET_SETTING,
            Cmd.SET_REPORT_RATE,
        ])
        for (const c of calls) expect(c.opts).toMatchObject(to)
    })
})

describe('the keys of a keyboard node with a trackball and a gamepad', () => {
    it('binds a trackball button a stored keymap for the keys alone stops short of', async () => {
        const { blob } = buildRemapprBlob(defaultConfig(IMAGES.keyboard.count), { configVersion: 1 })
        const dev = compositeRpc('gamepad', readsBlob(blob))
        const s = await buildKeyboardService(dev.rpc, {
            discovery: compositeDiscovery('gamepad', { hasActive: true }),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
        })
        expect(s.hasPendingChanges()).toBe(false)
        const before = await s.getKeymap()
        expect(before.layers[0]!.keys).toHaveLength(IMAGES.gamepad.count)
        await s.setKey(before.layers[0]!.id, POS.dpadRight, s.buildKeyAction(REMAPPR_KIND_KEYPRESS, [0x070004]))
        expect((await s.getKeymap()).layers[0]!.keys[POS.dpadRight]!.kind).toBe(REMAPPR_KIND_KEYPRESS)
    })

    it.each([
        ['TBL_MOUSE', TableId.Mouse, { personality: 'mouse', mouse: { cpi: 800, invertWheel: true, reportRateHz: 500 } }],
        ['TBL_JOYSTICK', TableId.Joystick, { personality: 'joystick', joystick: { hatWays: 4 } }],
    ] as const)('a keymap save keeps the %s it holds', async (_name, id, settings) => {
        const own = buildRemapprDeviceBlob(
            { schemaVersion: 1, kind: 'remappr.device', meta: { name: 'K' }, ...settings },
            { configVersion: 1 },
        )
        const keymap = buildRemapprBlob(defaultConfig(IMAGES.gamepad.count), { configVersion: 1 }).blob
        const dev = new FakeConfigDevice({ active: mergeNodeBlob(own, undefined, keymap) })
        const table = (blob: Uint8Array) => {
            const f = readBlobFrames(blob).frames.find((t) => t.id === id)!
            return [f.version, ...blob.subarray(f.start, f.end)]
        }
        const before = table(dev.active!)
        const s = await buildKeyboardService(dev.rpc, {
            discovery: compositeDiscovery('gamepad', { hasActive: true }),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
        })
        const [layer] = (await s.getKeymap()).layers
        await s.setKey(layer!.id, 0, s.buildKeyAction(REMAPPR_KIND_KEYPRESS, [0x070004]))
        await s.commit()
        expect(dev.version).toBe(2)
        expect(table(dev.active!)).toEqual(before)
    })
})
