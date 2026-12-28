// pattern-check: skip — vitest cases over the fake config store
//
// Direct actions `buttonActions` has no name for (a media key, a key press):
// a mouse or joystick that holds one keeps it through every other save.
import { describe, expect, it } from 'vitest'
import { type ConfigKeymap, parseDeviceConfig } from '../../config'
import type { ConfigDevice } from '../../config/device'
import { deviceSettingsToDeviceJson } from '../../config/deviceJson'
import { buildRemapprBlob } from '../../config/compilers/remappr'
import { appendFrame } from '../../config/compilers/remappr/carry'
import { ACT_GAMEPAD_BUTTON, DeviceAction, TableId } from '../../config/compilers/remappr/blobWriter'
import { decodeRemapprBlob, readBlobFrames } from '../../config/compilers/remappr/decode'
import { buildRemapprDeviceBlob } from '../../config/compilers/remappr/device'
import { JOYSTICK_ACTION_POSITIONS } from '../../config/compilers/remappr/joystick'
import type { ButtonBinding, WheelBinding } from '../../devices/types'
import { defaultConfig } from './configRead'
import { buildDeviceConfigApi } from './deviceConfig'
import { FakeConfigDevice } from './fakeConfigDevice.fixture'
import { applyJoystickBinding } from './joystickControls'
import type { InputLayoutEntry } from './protocol'
import { RemapprJoystickService } from './joystickService'
import { RemapprMouseService } from './mouseService'

const le16 = (v: number): number[] => [v & 0xff, v >> 8]
/** TBL_ACTION_BINDING: [position, kind, code, arg0]. */
const actionTable = (positions: number, ...records: number[][]): Uint8Array =>
    Uint8Array.from([
        ...le16(records.length),
        ...le16(positions),
        ...records.flatMap(([p, kind, code, arg0]) => [...le16(p!), kind!, 0, ...le16(code!), ...le16(arg0 ?? 0), 0, 0]),
    ])
const actionsOf = (blob: Uint8Array): number[] | undefined => {
    const f = readBlobFrames(blob).frames.find((t) => t.id === TableId.ActionBinding)
    return f && [...blob.subarray(f.start, f.end)]
}

const base = { schemaVersion: 1, kind: 'remappr.device', meta: { name: 'N' } } as const
const VOLUME_UP = { kind: 'consumer', usage: 0xe9 } as const

function open(personality: 'mouse' | 'joystick', table: Uint8Array) {
    const empty = buildRemapprDeviceBlob({ ...base, personality }, { configVersion: 1 })
    const dev = new FakeConfigDevice({ active: appendFrame(empty, TableId.ActionBinding, 1, table) })
    const api = buildDeviceConfigApi(dev.rpc, { personality, name: 'N', writable: true })
    const deps = { deviceInfo: { name: 'N', firmware: 'remappr' }, device: api, writable: true, node: { positions: 8, maxLayers: 4 } } as const
    return { dev, service: personality === 'mouse' ? new RemapprMouseService(deps) : new RemapprJoystickService(deps) }
}

/** Volume up on button 2 and Shift+A on button 3, beside an action with a name. */
const MOUSE_TABLE = actionTable(8, [1, 7, DeviceAction.dpiUp], [2, 2, 0xe9], [3, 1, 4, 2])
const JOY_TABLE = actionTable(JOYSTICK_ACTION_POSITIONS, [1, ACT_GAMEPAD_BUTTON, 9], [2, 2, 0xe9], [3, 1, 4, 2])

describe('a media key bound directly to a button', () => {
    it.each([
        ['mouse', MOUSE_TABLE],
        ['joystick', JOY_TABLE],
    ] as const)('%s: stays when another setting is saved', async (personality, table) => {
        const { dev, service } = open(personality, table)
        await service.controls.getBindings('p0')
        expect([...service.buttons!.shadowed()].sort()).toEqual([1, 2, 3])
        const draft = service.device!.draft!
        const doc = draft.get()!
        draft.set(
            personality === 'mouse'
                ? { ...doc, mouse: { ...doc.mouse, cpi: 1600 } }
                : { ...doc, joystick: { ...doc.joystick, hatWays: 4 } },
        )
        await service.commit()
        expect(dev.version).toBe(2)
        expect(actionsOf(dev.active!)).toEqual([...table])
    })

    it('mouse: goes when its button gets another action, not with the wheel lines', async () => {
        const { dev, service } = open('mouse', MOUSE_TABLE)
        const all = await service.controls.getBindings('p0')
        await service.controls.setBinding!('p0', 'wheel', { ...(all.wheel as WheelBinding), click: 'btn:2', lines: 3 })
        expect(service.device!.draft!.get()!.actionBindings).toHaveLength(2)
        await service.controls.setBinding!('p0', 'back', { a: 'dev:dpiDown' } satisfies ButtonBinding)
        await service.commit()
        expect(actionsOf(dev.active!)).toEqual([...actionTable(8, [1, 7, DeviceAction.dpiUp], [2, 2, 0xe9], [3, 7, DeviceAction.dpiDown])])
    })

    it('joystick: goes when its button gets another action', () => {
        const doc: ConfigDevice = { ...base, personality: 'joystick', actionBindings: [{ position: 2, action: VOLUME_UP }] }
        const inputs = new Map([['btn:2', { position: 2 } as InputLayoutEntry]])
        const apply = (a: string) => applyJoystickBinding(doc, inputs, 'btn:2', { a })
        expect(apply('pad:btn:9').actionBindings).toBeUndefined()
        expect(apply('pad:btn:3').actionBindings).toEqual(doc.actionBindings)
    })

    it('goes with a reset to the defaults', async () => {
        const { dev, service } = open('mouse', MOUSE_TABLE)
        await service.resetSettings()
        expect(actionsOf(dev.active!)).toBeUndefined()
    })

    it('is in the settings file, which refuses a button it does not have or two actions on one', () => {
        const doc = (over: object) => JSON.stringify({ ...base, personality: 'mouse', actionBindings: [{ position: 2, action: VOLUME_UP }], ...over })
        const parsed = parseDeviceConfig(doc({}))
        expect(parseDeviceConfig(JSON.stringify(deviceSettingsToDeviceJson(parsed)))).toEqual(parsed)
        expect(() => parseDeviceConfig(doc({ actionBindings: [{ position: 8, action: VOLUME_UP }] }))).toThrow(/past the last one/)
        const buttonActions = [null, null, { action: 'dpiUp' }, null, null, null, null, null]
        expect(() => parseDeviceConfig(doc({ mouse: { buttonActions } }))).toThrow(/two direct actions/)
    })

    it("a composite keyboard keeps one on its pointer's button", () => {
        const opts = { configVersion: 1, blocks: { pointer: 8 } }
        const config: ConfigKeymap = {
            ...defaultConfig(16),
            node: { functions: ['keyboard', 'pointer'], mouse: { buttonActions: [null, { action: 'dpiUp' }] } },
            actionBindings: [{ position: 10, action: VOLUME_UP }],
        }
        const { blob } = buildRemapprBlob(config, opts)
        const read = decodeRemapprBlob(blob, { functions: ['keyboard', 'pointer'], blocks: opts.blocks }).config!
        expect(read.actionBindings).toEqual(config.actionBindings)
        expect(buildRemapprBlob(read, opts).blob).toEqual(blob)
    })
})
