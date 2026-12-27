// pattern-check: skip — vitest cases over a fake composite keyboard with a config store
//
// The pointer and gamepad settings of a keyboard through its one draft and one
// save, against the tables the device then holds.
import { describe, expect, it } from 'vitest'
import { type ConfigKeymap, parseKeymap } from '../../config'
import type { ConfigDevice } from '../../config/device'
import { buildRemapprBlob, withPlacedActions } from '../../config/compilers/remappr'
import { appendFrame } from '../../config/compilers/remappr/carry'
import { TableId } from '../../config/compilers/remappr/blobWriter'
import { readBlobFrames } from '../../config/compilers/remappr/decode'
import { REMAPPR_KIND_KEYPRESS } from './actions'
import { raiseNeutralToConfig } from './configBridge'
import { defaultConfig } from './configRead'
import {
    compositeDiscovery,
    compositeRpc,
    type Image,
    IMAGES,
    PAD_BASE,
    partsReply,
    POINTER_BASE,
    type SeenCall,
} from './compositeDevice.fixture'
import { FakeConfigDevice, type FakeConfigDeviceOpts } from './fakeConfigDevice.fixture'
import { buildKeyboardService, type KeyboardBuild } from './keyboardBuild'
import { PreserveCmd } from './preserve'
import { Cmd, Namespace, Status } from './protocol'
import { relayRpc } from './relayRpc'
import type { RemapprKeyboardService } from './service'

const BLOCKS = { pointer: POINTER_BASE, gamepad: PAD_BASE }

const NODE: ConfigKeymap['node'] = {
    functions: ['keyboard', 'pointer', 'gamepad'],
    mouse: {
        cpi: 800,
        accel: [[0, 100], [10, 150]],
        invertWheel: true,
        buttonMap: [1, 0, 2, 3, null, 5, 6, 7],
        reportRateHz: 500,
        buttonActions: [{ action: 'dpiCycle' }, null, { action: 'sniper', dpi: 400 }, null, null, null, null, null],
    },
    joystick: {
        hatWays: 4,
        axes: [
            { input: 0, out: 'x' },
            { input: 2, out: 'rx', invert: true, inner: 8, outer: 5 },
            { input: 3, out: 'ry', inner: 8, outer: 5 },
        ],
        buttonActions: [
            { action: 'button', button: 10 },
            { action: 'hat', dir: 2 },
            { action: 'axis', axis: 'z', value: -50 },
            { action: 'none' },
            { action: 'batteryShow' },
        ],
    },
}

/** Two sticks' worth of parts: inputs 0-1 on part 1, 2-3 on part 2. The shaped
 *  inputs are on part 2, so a guess from the entries alone places them wrong. */
const AXES = {
    count: 4,
    parts: [
        { part: 1, first: 0, channels: 2 },
        { part: 2, first: 2, channels: 2 },
    ],
    locate: (i: number) => (i < 4 ? { part: i < 2 ? 1 : 2, ch: i % 2 } : undefined),
    inputOf: (part: number, ch: number) => (part === 1 ? ch : part === 2 ? 2 + ch : undefined),
}

/** A composite's stored config: every action kind, on keys and buttons. */
function stored(node: ConfigKeymap['node'] = NODE): Uint8Array {
    const config: ConfigKeymap = {
        ...defaultConfig(IMAGES.gamepad.count),
        actionBindings: [
            { position: 0, action: { kind: 'none' } },
            { position: 1, action: { kind: 'keyboard', usage: 4, mods: 2 } },
            { position: 2, action: { kind: 'consumer', usage: 0xe9 } },
            { position: 3, action: { kind: 'pointer', op: 1, code: 2, magnitude: 3 } },
            { position: 4, action: { kind: 'system', action: 11 } },
            { position: 5, action: { kind: 'output', action: 1, profile: 2 } },
            { position: 6, action: { kind: 'lighting', action: 1, target: 0, hue: 10, sat: 20, val: 30 } },
            { position: 7, action: { kind: 'device', action: 4, value: 800 } },
            { position: 8, action: { kind: 'gamepadButton', button: 7 } },
            { position: 9, action: { kind: 'gamepadHat', dir: 3 } },
            { position: 10, action: { kind: 'gamepadAxis', axis: 1, value: -32767 } },
        ],
        ...(node ? { node } : {}),
    }
    const { blob, diagnostics } = buildRemapprBlob(config, { configVersion: 1, blocks: BLOCKS, axes: AXES })
    expect(diagnostics.filter((d) => d.level === 'error')).toEqual([])
    return blob
}

/** Table id → version and payload. */
const tables = (blob: Uint8Array): Record<number, number[]> =>
    Object.fromEntries(readBlobFrames(blob).frames.map((f) => [f.id, [f.version, ...blob.subarray(f.start, f.end)]]))

/** TBL_PART as `part/id/channel` → value. */
function partValues(blob: Uint8Array): Record<string, number> {
    const [, , , ...b] = tables(blob)[TableId.Sensor] ?? []
    const out: Record<string, number> = {}
    for (let i = 0; i + 8 <= b.length; i += 8) out[`${b[i]}/${b[i + 1]}/${b[i + 2]}`] = b[i + 4]!
    return out
}

async function open(
    blob: Uint8Array,
    o: { image?: Image; parts?: boolean; relay?: [number, number?]; build?: Partial<KeyboardBuild>; dev?: FakeConfigDeviceOpts } = {},
) {
    const image = o.image ?? 'gamepad'
    const dev = new FakeConfigDevice({ active: blob, ...o.dev })
    const answer = (c: SeenCall): Uint8Array | undefined => {
        if (c.ns === Namespace.SENSOR) return o.parts === false ? undefined : partsReply(c)
        if (c.ns !== Namespace.COMMON) return undefined
        const r = dev.handle(c.verb, c.arg ?? new Uint8Array())
        return r.status === Status.OK ? r.data : undefined
    }
    const { rpc } = compositeRpc(image, answer)
    const service = await buildKeyboardService(o.relay ? relayRpc(rpc, ...o.relay) : rpc, {
        discovery: compositeDiscovery(image, { hasActive: true }),
        deviceInfo: { name: 'K', firmware: 'remappr' },
        capBits: 0,
        ...o.build,
    })
    return { dev, service }
}

const edit = (doc: ConfigDevice, over: Partial<ConfigDevice>): ConfigDevice => ({ ...doc, ...over })

describe('an unchanged composite config', () => {
    it.each(['gamepad', 'undeclared'] as const)('is saved byte for byte, apart from its version (%s)', async (image) => {
        const blob = stored()
        const { dev, service } = await open(blob, { image })
        expect(service.capabilities.readOnly).toBe(false)
        await service.commit()
        expect(dev.version).toBe(2)
        const after = dev.active!.slice(0, blob.length)
        after[8] = blob[8]!
        expect(after).toEqual(blob)
        expect(dev.active!.slice(blob.length).every((b) => b === 0)).toBe(true) // flash padding
        expect(tables(blob)[TableId.Joystick]![0]).toBe(2)
    })

    it('leaves shaping its table does not set unset', async () => {
        // The axis is named, TBL_PART says nothing: the device runs its defaults.
        const { joystick: _j, ...rest } = NODE!
        const blob = appendFrame(stored(rest), TableId.Joystick, 2, Uint8Array.of(0, 1, 0, 0))
        const { dev, service } = await open(blob)
        expect(service.device!.draft!.get()!.joystick).toEqual({ axes: [{ input: 0, out: 'x' }] })
        await service.commit()
        expect(tables(dev.active!)).toEqual(tables(blob))
    })

    it('a plain keyboard has no device view, reads and saves as before', async () => {
        const blob = buildRemapprBlob(defaultConfig(IMAGES.keyboard.count), { configVersion: 1 }).blob
        const { dev, service } = await open(blob, { image: 'keyboard' })
        expect(service.device).toBeUndefined()
        expect((service as RemapprKeyboardService).getNode()).toEqual({})
        await service.commit()
        expect(tables(dev.active!)).toEqual(tables(blob))
    })
})

describe('the exported file of a composite', () => {
    const exported = async (service: Awaited<ReturnType<typeof open>>['service']) =>
        parseKeymap((await service.exportConfig!())[0]!.content as string)
    const errors = (r: ReturnType<typeof buildRemapprBlob>) => r.diagnostics.filter((d) => d.level === 'error')

    it("compiles on its own to the device's actions, button actions at their positions", async () => {
        const blob = stored()
        const { service } = await open(blob)
        const file = await exported(service)
        expect(file.node!.mouse).toEqual({ ...NODE!.mouse, buttonActions: undefined })
        expect(file.node!.joystick).toEqual({ ...NODE!.joystick, buttonActions: undefined })
        const built = buildRemapprBlob(file, { configVersion: 1 })
        expect(errors(built)).toEqual([])
        expect(tables(built.blob)[TableId.ActionBinding]).toEqual(tables(blob)[TableId.ActionBinding])
        // The live config still has them by button.
        expect(service.device!.draft!.get()!.mouse!.buttonActions).toEqual(NODE!.mouse!.buttonActions)
        expect(await service.getConfigSource!()).toContain('buttonActions')
    })

    it('goes back onto the same device through the config bridge, each action once', async () => {
        const blob = stored()
        const { service } = await open(blob)
        const file = await exported(service)
        const back = raiseNeutralToConfig((await service.getKeymap()).layers, file)
        const built = buildRemapprBlob(back, { configVersion: 2, blocks: BLOCKS, axes: AXES, carryFrom: blob })
        expect(errors(built)).toEqual([])
        // Loading a file fills in the personality: the keyboard's own.
        expect(tables(built.blob)).toEqual({ ...tables(blob), [TableId.Personality]: [1, 1, 0, 0, 0] })
        const again = (await open(built.blob)).service
        expect(again.device!.draft!.get()!.mouse).toEqual(NODE!.mouse)
        expect(await exported(again)).toEqual({ ...file, meta: { ...file.meta, version: '2' } })
    })

    it('keeps the action a position already has', () => {
        const base = { ...defaultConfig(IMAGES.gamepad.count), node: NODE }
        const key = { position: POINTER_BASE, action: { kind: 'keyboard' as const, usage: 4 } }
        const out = withPlacedActions({ ...base, actionBindings: [key] }, BLOCKS)
        expect(out.actionBindings!.filter((b) => b.position === POINTER_BASE)).toEqual([key])
        expect(out.actionBindings).toHaveLength(7) // the key's, one more ball button, five gamepad buttons
    })

    it('is unchanged on a keyboard without a pointer or a gamepad', async () => {
        const config = {
            ...defaultConfig(IMAGES.keyboard.count),
            actionBindings: [{ position: 1, action: { kind: 'consumer' as const, usage: 0xe9 } }],
            node: { mouse: { cpi: 800 } },
        }
        const { service } = await open(buildRemapprBlob(config, { configVersion: 1 }).blob, { image: 'keyboard' })
        expect((await service.exportConfig!())[0]!.content).toBe(await service.getConfigSource!())
    })
})

describe('service.device of a keyboard with a pointer and a gamepad', () => {
    it('shows its two sections, button actions by button', async () => {
        const { service } = await open(stored())
        const doc = service.device!.draft!.get()!
        expect(Object.keys(doc).sort()).toEqual(['joystick', 'kind', 'meta', 'mouse', 'personality', 'schemaVersion'])
        expect(doc.mouse).toEqual(NODE!.mouse)
        expect(doc.joystick).toEqual(NODE!.joystick)
        expect(await service.device!.read()).toEqual({ config: doc, configVersion: 1, stored: true })
        expect(service.kind).toBe('keyboard')
        expect(service.controls).toBeUndefined()
    })

    it('saves a pointer change and a key in one commit', async () => {
        const blob = stored()
        const { dev, service } = await open(blob)
        const draft = service.device!.draft!
        const seen: (number | undefined)[] = []
        draft.onChanged((d) => seen.push(d.mouse?.cpi))
        expect(service.hasPendingChanges()).toBe(false)
        draft.set(edit(draft.get()!, { mouse: { ...draft.get()!.mouse, cpi: 1600 } }))
        expect(service.hasPendingChanges()).toBe(true)
        expect(seen).toEqual([1600])
        const [layer] = (await service.getKeymap()).layers
        await service.setKey(layer!.id, 13, service.buildKeyAction(REMAPPR_KIND_KEYPRESS, [0x070004]))
        await service.commit()
        expect(dev.version).toBe(2)
        expect(service.hasPendingChanges()).toBe(false)

        const again = (await open(dev.active!)).service
        expect(again.device!.draft!.get()!.mouse!.cpi).toBe(1600)
        expect((await again.getKeymap()).layers[0]!.keys[13]!.kind).toBe(REMAPPR_KIND_KEYPRESS)
        const [before, after] = [tables(blob), tables(dev.active!)]
        for (const id of [TableId.Joystick, TableId.Sensor, TableId.ActionBinding]) expect(after[id]).toEqual(before[id])
    })

    it('drops a change on discard, and a set that changes nothing is none', async () => {
        const { dev, service } = await open(stored())
        const draft = service.device!.draft!
        draft.set(draft.get()!)
        expect(service.hasPendingChanges()).toBe(false)
        expect(() => draft.set(edit(draft.get()!, { radio: { keepaliveMs: 60 } }))).toThrow(/radio settings are not in/)
        expect(service.hasPendingChanges()).toBe(false)
        draft.set(edit(draft.get()!, { joystick: { hatWays: 8 } }))
        await service.discardChanges()
        expect(service.hasPendingChanges()).toBe(false)
        expect(draft.get()!.joystick).toEqual(NODE!.joystick)
        expect(dev.version).toBe(1)
    })

    it("changes one stick's deadzone and nothing else; clearing it takes it away", async () => {
        const blob = stored()
        const { dev, service } = await open(blob)
        const setInner = async (inner?: number): Promise<void> => {
            const draft = service.device!.draft!
            const doc = draft.get()!
            const axes = doc.joystick!.axes!.map(({ inner: was, ...a }) =>
                a.input === 2 ? { ...a, ...(inner ? { inner } : {}) } : { ...a, ...(was ? { inner: was } : {}) },
            )
            draft.set(edit(doc, { joystick: { ...doc.joystick, axes } }))
            await service.commit()
        }
        const before = partValues(blob)
        const [key] = Object.entries(before).find(([k, v]) => k.startsWith('2/') && k.endsWith('/0') && v === 8)!
        await setInner(20)
        expect(partValues(dev.active!)).toEqual({ ...before, [key]: 20 })
        const others = ({ [TableId.Sensor]: _p, ...t }: Record<number, number[]>) => t
        expect(others(tables(dev.active!))).toEqual(others(tables(blob)))
        await setInner()
        const again = (await open(dev.active!)).service.device!.draft!.get()!
        expect(again.joystick!.axes![1]).toEqual({ input: 2, out: 'rx', invert: true, outer: 5 })
        expect(tables(dev.active!)[TableId.Joystick]![0]).toBe(2)
    })

    it('removes the tables and the shaping of a cleared section', async () => {
        const { dev, service } = await open(stored())
        const { joystick: _j, mouse: _m, ...none } = service.device!.draft!.get()!
        service.device!.draft!.set(none)
        await service.commit()
        const after = tables(dev.active!)
        expect(after[TableId.Joystick]).toBeUndefined()
        expect(after[TableId.Mouse]).toBeUndefined()
        // Input 0 had no shaping of its own to lose; no stick entry is left.
        expect(partValues(dev.active!)).toEqual({})
        expect(after[TableId.ActionBinding]![1]).toBe(11) // the keys' own
    })

    it("takes a first stick setting (a calibration's deadzones) on a node with none", async () => {
        const { dev, service } = await open(stored({ functions: NODE!.functions }))
        const draft = service.device!.draft!
        const axes = [
            { input: 0, out: 'x' as const, radial: true, inner: 4, outer: 3 },
            { input: 1, out: 'y' as const, radial: true, inner: 4, outer: 3 },
        ]
        draft.set(edit(draft.get()!, { joystick: { axes } }))
        await service.commit()
        expect(tables(dev.active!)[TableId.Joystick]![0]).toBe(2)
        expect((await open(dev.active!)).service.device!.draft!.get()!.joystick).toEqual({ axes })
    })

    it('write() saves through the same commit', async () => {
        const { dev, service } = await open(stored())
        const doc = service.device!.draft!.get()!
        expect(await service.device!.write(edit(doc, { mouse: { cpi: 400 } }))).toBe(2)
        expect(dev.version).toBe(2)
        expect((await service.device!.read()).config.mouse).toEqual({ cpi: 400 })
    })

    it('refuses a value out of range before sending anything', async () => {
        const { dev, service } = await open(stored())
        const draft = service.device!.draft!
        draft.set(edit(draft.get()!, { joystick: { axes: [{ input: 0, out: 'x', inner: 150 }] } }))
        await expect(service.commit()).rejects.toThrow(/joystick\.axes\.0/)
        expect(dev.version).toBe(1)
        expect(service.hasPendingChanges()).toBe(true)
    })

    it('opens read-only when the part list cannot be read, so no shaping moves', async () => {
        const { service } = await open(stored(), { parts: false })
        expect(service.capabilities.readOnlyReason).toMatch(/stick settings on this device could not be read/)
        expect(service.device!.draft).toBeUndefined()
        expect(service.device!.writable).toBe(false)
        await expect(service.commit()).rejects.toThrow(/stick settings/)
        // Without stick settings there is nothing to move: it stays editable.
        const bare = (await open(stored({ functions: NODE!.functions }), { parts: false })).service
        expect(bare.capabilities.readOnly).toBe(false)
        const draft = bare.device!.draft!
        draft.set(edit(draft.get()!, { joystick: { axes: [{ input: 0, out: 'x', inner: 9 }] } }))
        await expect(bare.commit()).rejects.toThrow(/does not say where stick input 0 is/)
    })

    it.each([
        ['a node behind the dongle', [7]],
        ['a cluster member', [0, 2]],
    ] as [string, [number, number?]][])('%s edits and saves the same way', async (_name, relay) => {
        const { dev, service } = await open(stored(), { relay, build: { sharesTransport: true } })
        const draft = service.device!.draft!
        draft.set(edit(draft.get()!, { mouse: { cpi: 1200 } }))
        await service.commit()
        expect((await open(dev.active!)).service.device!.draft!.get()!.mouse).toEqual({ cpi: 1200 })
    })

    it('a sealed view shows the settings and takes none', async () => {
        const { dev, service } = await open(stored(), { relay: [7], build: { readOnlyReason: 'sealed' } })
        const { config } = await service.device!.read()
        expect(config.joystick).toEqual(NODE!.joystick)
        expect(service.device!.draft).toBeUndefined()
        await expect(service.device!.write(edit(config, { mouse: { cpi: 1 } }))).rejects.toThrow(/sealed/)
        expect(dev.version).toBe(1)
    })
})

it('a keyboard document is never pushed as a device blob of its own', async () => {
    const { buildRemapprDeviceBlob } = await import('../../config/compilers/remappr/device')
    const doc: ConfigDevice = { schemaVersion: 1, kind: 'remappr.device', meta: { name: 'K' }, personality: 'keyboard' }
    expect(() => buildRemapprDeviceBlob(doc, { configVersion: 1 })).toThrow(/saved with its keymap/)
})

describe('an edit made while a save runs', () => {
    type Service = RemapprKeyboardService
    const key = (svc: Service, usage: number) => svc.buildKeyAction(REMAPPR_KIND_KEYPRESS, [0x070000 | usage])
    const base = async (svc: Service) => (await svc.getKeymap()).layers[0]!
    const mouse = (svc: Service, over: object) => {
        const draft = svc.device!.draft!
        draft.set(edit(draft.get()!, { mouse: { ...draft.get()!.mouse, ...over } }))
    }
    const TAP = (k: string) => ({ type: 'tap' as const, key: `key.keyboard_${k}` })
    const names = (svc: Service) => svc.behaviorEditing.list('macros').map((m) => m.label)

    /** Everything the user sees of the draft. */
    const shown = async (svc: Service) => ({
        layers: (await svc.getKeymap()).layers.map((l) => [l.name, l.keys.map((k) => [k.kind, k.params])]),
        doc: svc.device!.draft!.get(),
        defaults: svc.getConfigDefaults(),
        macros: svc.behaviorEditing.list('macros').map((m) => m.value),
    })

    /** Stored: a layer to remove and two macros, read back from the device. */
    async function start(dev?: FakeConfigDeviceOpts) {
        const seed = (await open(stored())).service as Service
        await seed.addLayer()
        for (const id of ['M0', 'M1']) seed.behaviorEditing.create('macros', { id, steps: [TAP('a')] })
        await seed.commit()
        const blob = buildRemapprBlob(parseKeymap((await seed.getConfigSource())!), {
            configVersion: 1,
            blocks: BLOCKS,
            axes: AXES,
        }).blob
        const o = await open(blob, { dev })
        return { dev: o.dev, svc: o.service as Service }
    }

    /** Run `fn` once, when the device gets `cmd`. */
    function during(dev: FakeConfigDevice, cmd: number, fn: () => void): void {
        const handle = dev.handle.bind(dev)
        let ran = false
        dev.handle = (c, arg) => {
            if (c === cmd && !ran) {
                ran = true
                fn()
            }
            return handle(c, arg)
        }
    }

    const EDITS: [string, (svc: Service, layers: number[]) => void][] = [
        ['a key', (svc, [l]) => void svc.setKey(l!, 5, key(svc, 0x09))],
        ['the key being saved', (svc, [l]) => void svc.setKey(l!, 4, key(svc, 0x09))],
        ['a layer added', (svc) => void svc.addLayer()],
        ['a layer removed', (svc, [, l]) => void svc.removeLayer(l!)],
        ['a pointer setting', (svc) => mouse(svc, { invertX: true })],
        ['the pointer setting being saved', (svc) => mouse(svc, { cpi: 3200 })],
        ['a gamepad setting', (svc) => {
            const draft = svc.device!.draft!
            draft.set(edit(draft.get()!, { joystick: { ...draft.get()!.joystick, hatWays: 8 } }))
        }],
        ['a macro', (svc) => void svc.macros!.setMacro!(1, [{ kind: 'delay', ms: 30 }] as never)],
        ['a default', (svc) => svc.setConfigDefaults({ tappingTermMs: 170 })],
        ['a macro deleted', (svc) => {
            const ed = svc.behaviorEditing
            ed.applyDelete(ed.previewDelete(ed.list('macros')[0]!.ref))
        }],
        ['an undo of the step being saved', (svc) => void svc.behaviorEditing.undo()],
    ]
    const POINTS: [string, number][] = [
        ['before the blob is built', PreserveCmd.GET_CONFIG_REVISION],
        ['at the first write', Cmd.WRITE_CONFIG_BEGIN],
        ['at the last write', Cmd.COMMIT_CONFIG],
    ]

    /** One edit of each store the save folds, the CRUD step last (undoable). */
    async function stageFirst(svc: Service): Promise<void> {
        mouse(svc, { cpi: 1600 })
        svc.setConfigDefaults({ tappingTermMs: 210 })
        await svc.setKey((await base(svc)).id, 4, key(svc, 0x04))
        svc.behaviorEditing.create('macros', { id: 'NEW', steps: [TAP('b')] })
    }

    for (const [at, cmd] of POINTS) {
        it.each(EDITS)(`%s stays pending and is in the next save (${at})`, async (_name, change) => {
            const { dev, svc } = await start()
            const { dev: calm, svc: twin } = await start()
            await stageFirst(svc)
            await stageFirst(twin)
            const ids = (await svc.getKeymap()).layers.map((l) => l.id)
            const saved = await shown(svc)
            during(dev, cmd, () => change(svc, ids))
            await svc.commit()

            // The device holds what was staged when the save began.
            expect(dev.version).toBe(2)
            await twin.commit()
            expect(dev.active).toEqual(calm.active)
            expect(svc.hasPendingChanges()).toBe(true)
            const edited = await shown(svc)
            expect(edited).not.toEqual(saved)

            await svc.commit()
            expect(svc.hasPendingChanges()).toBe(false)
            expect(await shown(svc)).toEqual(edited)
            const again = (await open(dev.active!)).service as Service
            const { doc: _doc, ...rest } = edited
            expect(await shown(again)).toMatchObject(rest)
            expect(again.device!.draft!.get()!.mouse).toEqual(edited.doc!.mouse)
            expect(again.device!.draft!.get()!.joystick).toEqual(edited.doc!.joystick)
        })
    }

    it.each(EDITS)('%s is dropped by a discard, back to what was saved', async (_name, change) => {
        const { dev, svc } = await start()
        await stageFirst(svc)
        const ids = (await svc.getKeymap()).layers.map((l) => l.id)
        const saved = await shown(svc)
        during(dev, Cmd.COMMIT_CONFIG, () => change(svc, ids))
        await svc.commit()
        await svc.discardChanges()
        expect(svc.hasPendingChanges()).toBe(false)
        expect(await shown(svc)).toEqual(saved)
    })

    it.each(EDITS)('%s and the unsaved ones survive a save that fails', async (_name, change) => {
        const { dev, svc } = await start({ activateFails: 'revert' })
        await stageFirst(svc)
        const ids = (await svc.getKeymap()).layers.map((l) => l.id)
        during(dev, Cmd.COMMIT_CONFIG, () => change(svc, ids))
        await expect(svc.commit()).rejects.toThrow(/COMMIT_CONFIG failed/)
        expect(svc.hasPendingChanges()).toBe(true)
        const edited = await shown(svc)
        await svc.commit()
        expect(await shown(svc)).toEqual(edited)
        expect(((await open(dev.active!)).service as Service).getConfigDefaults()).toMatchObject(edited.defaults)
    })

    it('an untouched save that fails leaves the edits as they were staged', async () => {
        const { svc } = await start({ activateFails: 'revert' })
        const before = await shown(svc)
        svc.setConfigDefaults({ tappingTermMs: 210 })
        await expect(svc.commit()).rejects.toThrow(/COMMIT_CONFIG failed/)
        expect(svc.hasPendingChanges()).toBe(true)
        // Unsetting a staged value still means the device's own.
        svc.setConfigDefaults({ tappingTermMs: undefined })
        expect(await shown(svc)).toEqual(before)
    })

    it('keeps the ids of the macros and lets a key bind one by its new index', async () => {
        const { dev, svc } = await start()
        const ed = svc.behaviorEditing
        await stageFirst(svc)
        const refs = ed.list('macros').map((m) => m.ref)
        const { id } = await base(svc)
        during(dev, Cmd.COMMIT_CONFIG, () => {
            ed.applyDelete(ed.previewDelete(refs[0]!))
            void svc.setKey(id, 6, svc.buildKeyAction(svc.macros!.macroRef!(1).kind, [1]))
        })
        await svc.commit()
        expect(ed.list('macros').map((m) => m.ref)).toEqual(refs.slice(1))
        await svc.commit()
        expect(ed.list('macros').map((m) => m.ref)).toEqual(refs.slice(1))
        const again = (await open(dev.active!)).service as Service
        expect(names(again)).toHaveLength(2)
        const bound = (await base(again)).keys[6]!
        expect([bound.kind, bound.params]).toEqual([svc.macros!.macroRef!(1).kind, [1]])
    })

    it('a second save and a discard asked for meanwhile wait for the first', async () => {
        const { dev, svc } = await start()
        await stageFirst(svc)
        const saved = await shown(svc)
        const later: Promise<void>[] = []
        during(dev, Cmd.WRITE_CONFIG_CHUNK, () => {
            later.push(svc.commit())
            mouse(svc, { cpi: 3200 })
        })
        await svc.commit()
        await Promise.all(later)
        expect(dev.version).toBe(3)
        expect(svc.hasPendingChanges()).toBe(false)
        expect(((await open(dev.active!)).service.device!.draft!.get()!.mouse)!.cpi).toBe(3200)

        const own = await start()
        await stageFirst(own.svc)
        during(own.dev, Cmd.WRITE_CONFIG_CHUNK, () => void later.push(own.svc.discardChanges()))
        await own.svc.commit()
        await Promise.all(later)
        expect(own.dev.version).toBe(2)
        expect(await shown(own.svc)).toEqual(saved)
        expect(own.svc.hasPendingChanges()).toBe(false)
    })
})
