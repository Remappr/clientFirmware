// pattern-check: skip — vitest cases over the fake config stores
//
// A combo on a key with a direct action (TBL_ACTION_BINDING) can never fire:
// refused before the push on every node, and still read from a device that has one.
import { describe, expect, it } from 'vitest'
import { checkCompleteness, type ConfigKeymap } from '../../config'
import type { ConfigDevice } from '../../config/device'
import { buildRemapprBlob } from '../../config/compilers/remappr'
import { buildRemapprDeviceBlob } from '../../config/compilers/remappr/device'
import {
    compositeDiscovery,
    compositeRpc,
    IMAGES,
    PAD_BASE,
    partsReply,
    POINTER_BASE,
} from './compositeDevice.fixture'
import { defaultConfig } from './configRead'
import { buildDeviceConfigApi } from './deviceConfig'
import { FakeConfigDevice } from './fakeConfigDevice.fixture'
import { buildKeyboardService } from './keyboardBuild'
import { mergeNodeBlob } from './nodeKeymap'
import { RemapprMouseService } from './mouseService'
import { Cmd, Namespace, Status } from './protocol'

const ESC = { type: 'key_press', key: 'key.keyboard_escape' } as const
const combo = (...keys: number[]) => ({ name: 'jk', keys, action: ESC })
const errors = (config: ConfigKeymap, opts = {}) =>
    buildRemapprBlob(config, { configVersion: 1, ...opts }).diagnostics.filter((d) => d.level === 'error')

/** A keyboard whose key 2 is C, with a media key bound to it directly. */
function keyboard(...keys: number[]): ConfigKeymap {
    const c = defaultConfig(4)
    c.layers[0]!.bindings[2] = { type: 'key_press', key: 'key.keyboard_c' }
    return { ...c, combos: [combo(...keys)], actionBindings: [{ position: 2, action: { kind: 'consumer', usage: 0xe9 } }] }
}

describe('a combo on a key with a direct action', () => {
    it('is refused on a keyboard, naming the combo and the key', () => {
        expect(errors(keyboard(1, 2))).toEqual([
            {
                level: 'error',
                message:
                    'Combo "jk" uses key 2 (C), which has a direct action, so the combo could never fire: ' +
                    'take that key out of the combo, or remove its direct action',
                path: ['combos', 0, 'keys'],
                entity: 'combos:0',
                field: 'keys',
            },
        ])
        expect(errors(keyboard(0, 1))).toEqual([])
    })

    it('is refused on a composite, naming the button', () => {
        const config: ConfigKeymap = {
            ...defaultConfig(IMAGES.gamepad.count),
            node: {
                functions: ['keyboard', 'pointer', 'gamepad'],
                mouse: { buttonActions: [null, null, { action: 'dpiUp' }] },
                joystick: { buttonActions: [null, { action: 'button', button: 9 }] },
            },
            combos: [combo(0, POINTER_BASE + 2), combo(1, PAD_BASE + 1), combo(2, 3)],
        }
        const found = errors(config, { blocks: { pointer: POINTER_BASE, gamepad: PAD_BASE } })
        expect(found.map((d) => [d.entity, d.message])).toEqual([
            ['combos:0', expect.stringContaining('key 16 (mouse button: Middle)')],
            ['combos:1', expect.stringContaining('key 23 (gamepad button 2)')],
        ])
    })

    it("is in the builder's Remappr checklist", () => {
        const c = keyboard(1, 2)
        c.keyboard.firmware = ['remappr']
        expect(checkCompleteness(c)[0]).toMatchObject({
            ready: false,
            issues: expect.arrayContaining([{ level: 'error', message: expect.stringContaining('Combo "jk"') }]),
        })
    })

    it('opens from a keyboard that holds one, and stops only the save', async () => {
        const config: ConfigKeymap = {
            ...defaultConfig(IMAGES.gamepad.count),
            combos: [combo(1, 2)],
            actionBindings: [{ position: 2, action: { kind: 'consumer', usage: 0xe9 } }],
        }
        const dev = new FakeConfigDevice({ active: buildRemapprBlob(config, { configVersion: 1 }).blob })
        const { rpc } = compositeRpc('gamepad', (c) => {
            if (c.ns === Namespace.SENSOR) return partsReply(c)
            const r = c.ns === Namespace.COMMON ? dev.handle(c.verb, c.arg ?? new Uint8Array()) : undefined
            return r?.status === Status.OK ? r.data : undefined
        })
        const service = await buildKeyboardService(rpc, {
            discovery: compositeDiscovery('gamepad', { hasActive: true }),
            deviceInfo: { name: 'K', firmware: 'remappr' },
            capBits: 0,
        })
        const [stored] = service.behaviorEditing!.list('combos')
        expect(stored!.value.keys).toEqual([1, 2])
        expect(service.behaviorEditing!.validate()).toContainEqual(
            expect.objectContaining({ level: 'error', entity: stored!.ref, message: expect.stringContaining('direct action') }),
        )

        service.behaviorEditing!.update(stored!.ref, { ...stored!.value, timeoutMs: 70 })
        await expect(service.commit()).rejects.toThrow(/^The config was not saved: Combo "combo_0" uses key 2/)
        expect(dev.log).not.toContain(Cmd.WRITE_CONFIG_BEGIN)

        service.behaviorEditing!.update(stored!.ref, { ...stored!.value, keys: [0, 1] })
        await service.commit()
        expect(dev.version).toBe(2)
    })
})

describe('a combo on a mouse or joystick button with a direct action', () => {
    const base = { schemaVersion: 1, kind: 'remappr.device', meta: { name: 'N' } } as const
    const mouse = (...buttonActions: NonNullable<ConfigDevice['mouse']>['buttonActions'] & object): ConfigDevice => ({
        ...base,
        personality: 'mouse',
        mouse: { buttonActions: Array.from({ length: 8 }, (_, i) => buttonActions[i] ?? null) },
    })
    const JOY: ConfigDevice = {
        ...base,
        personality: 'joystick',
        joystick: { buttonActions: [null, { action: 'button', button: 9 }] },
    }
    const keymap = { ...defaultConfig(8), combos: [combo(0, 1)] }

    /** A device holding `doc` and the combo. */
    function device(doc: ConfigDevice) {
        const dev = new FakeConfigDevice({
            active: mergeNodeBlob(
                buildRemapprDeviceBlob(doc, { configVersion: 1 }),
                undefined,
                buildRemapprBlob(keymap, { configVersion: 1 }).blob,
            ),
        })
        const api = buildDeviceConfigApi(dev.rpc, { personality: doc.personality, name: 'N', writable: true })
        return { dev, api }
    }

    it.each([
        ['mouse', mouse(null, { action: 'dpiUp' }), 'key 1 (mouse button: Right)'],
        ['joystick', JOY, 'key 1 (gamepad button 2)'],
    ] as const)('%s: refused with the keymap unchanged or changed, and still read', async (_kind, doc, key) => {
        const { dev, api } = device(doc)
        const snap = await api.read()
        expect(snap.keymap!.combos![0]!.keys).toEqual([0, 1])
        await expect(api.write(doc)).rejects.toThrow(key)
        await expect(api.writeNode(doc, { keymap })).rejects.toThrow(key)
        expect(dev.log).not.toContain(Cmd.WRITE_CONFIG_BEGIN)
        await api.writeNode(doc, { keymap: { ...keymap, combos: [combo(2, 3)] } })
        expect(dev.version).toBe(2)
    })

    it('shows in the combo list as soon as the direct action is staged', async () => {
        const { api } = device(mouse())
        const service = new RemapprMouseService({
            deviceInfo: { name: 'M', firmware: 'remappr' },
            device: api,
            writable: true,
            node: { positions: 8, maxLayers: 4 },
        })
        await service.controls.getBindings('p0')
        const found = () => service.behaviorEditing!.validate().map((d) => d.message)
        expect(found()).toEqual([])
        await service.controls.setBinding!('p0', 'rmb', { a: 'dev:dpiUp' })
        expect(found()).toEqual([expect.stringContaining('key 1 (mouse button: Right)')])
    })
})
