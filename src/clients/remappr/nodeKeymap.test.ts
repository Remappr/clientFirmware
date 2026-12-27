// pattern-check: skip — tests for the mouse / joystick keymap half (nodeKeymap.ts).
import { describe, expect, it, vi } from 'vitest'

import type { ConfigKeymap } from '../../config'
import type { ConfigDevice } from '../../config/device'
import { buildRemapprDeviceBlob } from '../../config/compilers/remappr/device'
import { readBlobFrames } from '../../config/compilers/remappr/decode'
import { TableId } from '../../config/compilers/remappr/blobWriter'

import {
    compileNodeKeymap,
    directPositions,
    mergeNodeBlob,
    NodeKeymap,
    readNodeKeymap,
} from './nodeKeymap'
import type { NodeDeviceConfigApi } from './deviceConfig'
import { RemapprJoystickService } from './joystickService'
import { RemapprMouseService } from './mouseService'

const MOUSE: ConfigDevice = {
    schemaVersion: 1,
    kind: 'remappr.device',
    meta: { name: 'Mouse' },
    personality: 'mouse',
    mouse: { cpi: 800, buttonActions: [null, { action: 'dpiUp' }] },
}

const device = (doc: ConfigDevice, v = 2) => buildRemapprDeviceBlob(doc, { configVersion: v })
const ids = (b: Uint8Array) => {
    const p = readBlobFrames(b)
    if (p.code !== 0) throw new Error(`bad blob ${p.code}`)
    return p.frames.map((f) => f.id)
}

function km(opts: { writable?: boolean } = {}) {
    const onChange = vi.fn()
    const k = new NodeKeymap({
        positions: 8,
        maxLayers: 4,
        name: 'Mouse',
        writable: opts.writable ?? true,
        direct: () => directPositions(MOUSE.mouse?.buttonActions),
        onChange,
    })
    return { k, onChange }
}

/** A keymap with macros A (calls B), B, C; C bound to button 2, B to button 3. */
function seeded() {
    const { k } = km()
    k.load({})
    const be = k.behaviorEditing
    const c = be.create('macros', { id: 'C', steps: [{ type: 'tap', key: 'key.keyboard_c' }] })
    const b = be.create('macros', { id: 'B', steps: [{ type: 'tap', key: 'key.keyboard_b' }] })
    be.create('macros', { id: 'A', steps: [{ type: 'call', macro: 'B' }] })
    k.buttons.setBinding(0, 2, { type: 'macro', ref: 'C' })
    k.buttons.setBinding(0, 3, { type: 'macro', ref: 'B' })
    return { k, be, b, c }
}

describe('mergeNodeBlob / readNodeKeymap', () => {
    it('keeps the keymap and unknown tables when only the settings change', () => {
        const { k } = seeded()
        const keymap = compileNodeKeymap(k.toWrite()!.doc, { configVersion: 2 })
        const original = mergeNodeBlob(device(MOUSE), undefined, keymap)
        expect(ids(original)).toEqual(expect.arrayContaining([TableId.Layer, TableId.Macro, TableId.Mouse]))

        const next = mergeNodeBlob(device({ ...MOUSE, mouse: { cpi: 1600 } }, 3), original)
        expect(ids(next)).toEqual(expect.arrayContaining([TableId.Layer, TableId.Binding, TableId.Macro]))
        expect(readNodeKeymap(next).keymap?.macros?.map((m) => m.id)).toEqual(['C', 'B', 'A'])
        // The device's own tables come from the new settings only.
        expect(ids(next).filter((i) => i === TableId.ActionBinding)).toHaveLength(0)
        expect(new DataView(next.buffer).getUint32(8, true)).toBe(3)
    })

    it('reads no keymap from a settings-only blob (engine idle)', () => {
        expect(readNodeKeymap(device(MOUSE))).toEqual({})
        expect(readNodeKeymap(new Uint8Array())).toEqual({})
    })

    it('does not carry a blob of another personality', () => {
        const joy = device({ schemaVersion: 1, kind: 'remappr.device', meta: { name: 'J' }, personality: 'joystick' })
        const out = mergeNodeBlob(device(MOUSE), joy)
        expect(out).toEqual(device(MOUSE))
    })

    it('carries its keymap when the node takes any personality', () => {
        const { k } = seeded()
        const keymap = compileNodeKeymap(k.toWrite()!.doc, { configVersion: 2 })
        const joy = device({ schemaVersion: 1, kind: 'remappr.device', meta: { name: 'J' }, personality: 'joystick' })
        const original = mergeNodeBlob(joy, undefined, keymap)
        expect(ids(mergeNodeBlob(device(MOUSE), original))).not.toContain(TableId.Layer)
        const out = mergeNodeBlob(device(MOUSE), original, undefined, true)
        expect(readNodeKeymap(out).keymap?.macros?.map((m) => m.id)).toEqual(['C', 'B', 'A'])
        expect(ids(out).filter((i) => i === TableId.Personality)).toHaveLength(1)
    })
})

describe('NodeKeymap', () => {
    it('is read-only until loaded and on a read-only view', () => {
        const { k } = km()
        expect(k.readOnly()).toBe(true)
        k.load({})
        expect(k.readOnly()).toBe(false)
        const ro = km({ writable: false }).k
        ro.load({})
        expect(ro.behaviorEditing.collections()[0]!.operations).toEqual(['read'])
        expect(() => ro.buttons.setBinding(0, 0, { type: 'none' })).toThrow(/read-only/)
    })

    it('starts an empty device on one transparent base layer', () => {
        const { k, onChange } = km()
        k.load({})
        expect(k.buttons.layers()).toEqual([])
        expect(k.pending()).toBe(false)
        k.buttons.setBinding(0, 1, { type: 'key_press', key: 'key.keyboard_a' })
        const [base] = k.buttons.layers()
        expect(base!.bindings).toHaveLength(8)
        expect(base!.bindings[0]).toEqual({ type: 'transparent' })
        expect(base!.bindings[1]).toEqual({ type: 'key_press', key: 'key.keyboard_a' })
        expect(k.pending()).toBe(true)
        expect(onChange).toHaveBeenCalled()
        expect(k.buttons.shadowed()).toEqual(new Set([1]))
    })

    it('deletes a used macro, keeps the others bound, and round-trips (plan regression)', () => {
        const { k, be, b, c } = seeded()
        const preview = be.previewDelete(b)
        expect(preview.allowed).toBe(true)
        expect(preview.affected.length).toBe(2) // A's call + button 3
        be.applyDelete(preview)
        expect(be.get(c)?.value.id).toBe('C')
        const base = k.buttons.layers()[0]!
        expect(base.bindings[2]).toEqual({ type: 'macro', ref: 'C' })
        expect(base.bindings[3]).toEqual({ type: 'none' })
        expect(be.validate().filter((d) => d.level === 'error')).toEqual([])
        // Undo restores every use; redo deletes again.
        expect(be.undo()).toBe(true)
        expect(k.buttons.layers()[0]!.bindings[3]).toEqual({ type: 'macro', ref: 'B' })
        expect(be.redo()).toBe(true)

        const blob = mergeNodeBlob(device(MOUSE), undefined, compileNodeKeymap(k.toWrite()!.doc, { configVersion: 2 }))
        k.committed(k.toWrite())
        expect(k.pending()).toBe(false)
        const back = readNodeKeymap(blob).keymap!
        expect(back.macros?.map((m) => m.id)).toEqual(['C', 'A'])
        expect(back.layers[0]!.bindings[2]).toEqual({ type: 'macro', ref: 'C' })
    })

    it('reports support and capacity from the table limits', () => {
        const k = new NodeKeymap({
            positions: 8,
            maxLayers: 4,
            name: 'Mouse',
            writable: true,
            tableLimits: [{ table: TableId.Macro, resource: 0, unit: 0, kind: 0, max: 4 }],
            direct: () => new Set(),
            onChange: () => {},
        })
        k.load({})
        const info = (c: string) => k.behaviorEditing.collections().find((x) => x.collection === c)!
        expect(info('macros')).toMatchObject({ supported: true, capacity: 4 })
        expect(info('combos').supported).toBe(false)
        expect(info('combos').operations).not.toContain('create')
    })

    it('adds and removes layers within the device bounds', () => {
        const { k } = km()
        k.load({})
        expect(k.buttons.addLayer('Fn')).toBe(1)
        k.buttons.addLayer()
        k.buttons.addLayer()
        expect(() => k.buttons.addLayer()).toThrow(/4 layers/)
        expect(() => k.buttons.removeLayer(0)).toThrow(/base/)
        k.buttons.removeLayer(1)
        expect(k.buttons.layers().map((l) => l.name)).toEqual(['Base', 'Layer 2', 'Layer 3'])
        expect(() => k.buttons.setBinding(0, 8, { type: 'none' })).toThrow(/position 8/)
    })

    it('discards a draft', () => {
        const { k } = seeded()
        k.discard()
        expect(k.pending()).toBe(false)
        expect(k.buttons.layers()).toEqual([])
    })

    it('refuses a compile error', () => {
        const { k } = seeded()
        k.buttons.setBinding(0, 0, { type: 'macro', ref: 'missing' })
        expect(() => compileNodeKeymap(k.toWrite()!.doc, { configVersion: 2 })).toThrow(/cannot be saved/)
    })
})

describe('mouse and joystick services: one save for settings and keymap', () => {
    const node = { positions: 8, maxLayers: 4 }

    function fakeNodeDevice(doc: ConfigDevice) {
        const calls: { config: ConfigDevice; keymap?: unknown }[] = []
        const api: NodeDeviceConfigApi = {
            personality: doc.personality,
            writable: true,
            read: () => Promise.resolve({ config: structuredClone(doc), configVersion: 3, stored: true }),
            write: (config) => {
                calls.push({ config })
                return Promise.resolve(4)
            },
            writeNode: (config, opts) => {
                calls.push({ config, keymap: opts?.keymap })
                return Promise.resolve(4)
            },
        }
        return { api, calls }
    }

    const JOY: ConfigDevice = { schemaVersion: 1, kind: 'remappr.device', meta: { name: 'J' }, personality: 'joystick' }
    const services = [
        ['mouse', MOUSE, (api: NodeDeviceConfigApi) =>
            new RemapprMouseService({ deviceInfo: { name: 'M', firmware: 'remappr' }, device: api, writable: true, node })],
        ['joystick', JOY, (api: NodeDeviceConfigApi) =>
            new RemapprJoystickService({ deviceInfo: { name: 'J', firmware: 'remappr' }, device: api, writable: true, node })],
    ] as const

    for (const [kind, doc, build] of services) {
        it(`${kind}: a keymap edit is pending and saved in the same push`, async () => {
            const { api, calls } = fakeNodeDevice(doc)
            const svc = build(api)
            await vi.waitFor(() => expect(svc.buttons!.readOnly()).toBe(false))
            svc.buttons!.setBinding(0, 0, { type: 'key_press', key: 'key.keyboard_a' })
            expect(svc.hasPendingChanges()).toBe(true)
            await svc.commit()
            expect(calls).toHaveLength(1)
            expect(calls[0]!.keymap).toBeDefined()
            expect(svc.hasPendingChanges()).toBe(false)
            // Nothing changed since: no second push.
            await svc.commit()
            expect(calls).toHaveLength(1)
        })

        it(`${kind}: discard drops the keymap draft`, async () => {
            const { api, calls } = fakeNodeDevice(doc)
            const svc = build(api)
            await vi.waitFor(() => expect(svc.buttons!.readOnly()).toBe(false))
            svc.behaviorEditing!.create('macros', { id: 'M', steps: [] })
            expect(svc.hasPendingChanges()).toBe(true)
            await svc.discardChanges()
            expect(svc.hasPendingChanges()).toBe(false)
            expect(svc.behaviorEditing!.list('macros')).toEqual([])
            await svc.commit()
            expect(calls).toHaveLength(0)
        })
    }

    for (const [kind, doc, build] of services) {
        it(`${kind}: settings and keymap edits made while a save runs stay for the next`, async () => {
            const { api, calls } = fakeNodeDevice(doc)
            let hook = (): void => undefined
            const { write, writeNode } = api
            api.write = (c) => (hook(), write(c))
            api.writeNode = (c, o) => (hook(), writeNode(c, o))
            const svc = build(api)
            await vi.waitFor(() => expect(svc.buttons!.readOnly()).toBe(false))
            const draft = svc.device!.draft!
            const rename = (name: string) => draft.set({ ...draft.get()!, meta: { name } })
            const bind = (n: number) => svc.buttons!.setBinding(0, n, { type: 'key_press', key: 'key.keyboard_a' })
            const bound = () => svc.buttons!.layers()[0]!.bindings.flatMap((b, i) => (b.type === 'key_press' ? [i] : []))

            bind(0)
            rename('one')
            hook = () => {
                bind(1)
                rename('two')
            }
            await svc.commit()
            hook = () => undefined
            expect(svc.hasPendingChanges()).toBe(true)
            expect([calls[0]!.config.meta.name, draft.get()!.meta.name, bound()]).toEqual(['one', 'two', [0, 1]])
            await svc.commit()
            expect(calls).toHaveLength(2)
            expect(calls[1]!.config.meta.name).toBe('two')
            expect((calls[1]!.keymap as ConfigKeymap).layers[0]!.bindings.map((b) => b.type === 'key_press').lastIndexOf(true)).toBe(1)
            expect(svc.hasPendingChanges()).toBe(false)

            // A settings-only save, a keymap edit meanwhile, then a discard.
            rename('three')
            hook = () => bind(2)
            await svc.commit()
            hook = () => undefined
            expect(svc.hasPendingChanges()).toBe(true)
            await svc.discardChanges()
            expect([svc.hasPendingChanges(), draft.get()!.meta.name, bound()]).toEqual([false, 'three', [0, 1]])

            // A discard asked for during a save waits for it.
            rename('four')
            let dropped: Promise<void> | undefined
            hook = () => void (dropped ??= svc.discardChanges())
            await svc.commit()
            await dropped
            expect([svc.hasPendingChanges(), draft.get()!.meta.name]).toEqual([false, 'four'])
        })
    }

    it('has no keymap facades without an engine', () => {
        const { api } = fakeNodeDevice(MOUSE)
        const svc = new RemapprMouseService({ deviceInfo: { name: 'M', firmware: 'remappr' }, device: api, writable: true })
        expect(svc.behaviorEditing).toBeUndefined()
        expect(svc.buttons).toBeUndefined()
    })
})
