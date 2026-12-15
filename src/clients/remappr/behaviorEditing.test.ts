// pattern-check: skip — test wiring: behavior-editing plan v3 §5 regression over
// a real RemapprKeyboardService + fake config store (create, reference, delete,
// undo, commit, fresh decode).
import { describe, expect, it } from 'vitest'

import type { ConfigKeymap } from '../../config'
import { parseKeymap } from '../../config'
import { buildRemapprBlob } from '../../config/compilers/remappr'
import { decodeRemapprBlob } from '../../config/compilers/remappr/decode'

import { REMAPPR_KIND_MACRO } from './actions'
import { FakeConfigDevice } from './fakeConfigDevice.fixture'
import { Feature, type Limits } from './protocol'
import { RemapprKeyboardService, type RemapprServiceDeps } from './service'

const CONFIG = parseKeymap(`{
    "version": 2, "kind": "remappr.keymap",
    "meta": { "name": "EditTest" },
    "keyboard": { "id": "et", "name": "EditTest",
        "keys": [{"x":0,"y":0},{"x":1,"y":0},{"x":2,"y":0},{"x":3,"y":0}] },
    "layers": [{ "name": "base", "keys": ["A", "B", "C", "D"] }]
}`)

const limits: Limits = {
    maxUnsealedChunk: 48,
    maxSealedChunk: 16,
    transportFrameCap: 64,
    blobAlign: 16,
    maxConfigBytes: 4096,
    maxOutstandingRequests: 1,
    supportsFragmentation: true,
    featureBitmask: Feature.MACRO_CALL,
    families: null,
}

function setup(config: ConfigKeymap = CONFIG, extra: Partial<RemapprServiceDeps> = {}) {
    const dev = new FakeConfigDevice({
        active: buildRemapprBlob(config, { configVersion: 3 }).blob,
    })
    const svc = new RemapprKeyboardService({
        rpc: dev.rpc,
        deviceInfo: { name: 'EditTest', firmware: 'remappr' },
        config,
        configVersion: dev.version,
        layouts: [],
        activeLayoutId: 0,
        maxLayers: 8,
        limits,
        ...extra,
    })
    return { dev, svc, ed: svc.behaviorEditing }
}

const tap = (key: string) => ({ type: 'tap' as const, key: `key.keyboard_${key.toLowerCase()}` })

describe('behaviorEditing (plan v3 §5)', () => {
    it('creates into an empty collection with fresh unique ids', () => {
        const { svc, ed } = setup()
        expect(ed.list('macros')).toEqual([])
        expect(ed.collections().find((c) => c.collection === 'macros')?.operations).toContain('create')
        const a = ed.create('macros', { id: '', steps: [tap('A')] })
        const b = ed.create('macros', { id: 'macro', steps: [tap('B')] })
        expect(ed.list('macros').map((e) => e.label)).toEqual(['macro_1', 'macro'])
        expect(a.id).not.toBe(b.id)
        expect(svc.hasPendingChanges()).toBe(true)
    })

    it('deletes a middle macro: previews uses, clears them, keeps later bindings, undoes', async () => {
        const { svc, ed } = setup()
        const A = ed.create('macros', { id: 'A', steps: [tap('A')] })
        const B = ed.create('macros', { id: 'B', steps: [tap('B')] })
        const C = ed.create('macros', { id: 'C', steps: [tap('C')] })
        // Bind C to key 0 (wire index 2), call B from A, B as a combo output.
        await svc.setKey(0, 0, svc.buildKeyAction(REMAPPR_KIND_MACRO, [2]))
        ed.update(A, { id: 'A', steps: [tap('A'), { type: 'call', macro: 'B' }] })
        ed.create('combos', { name: 'jk', keys: [1, 2], action: { type: 'macro', ref: 'B' } })
        expect(ed.get(B)?.usageCount).toBe(2)

        const preview = ed.previewDelete(B)
        expect(preview.allowed).toBe(true)
        expect(preview.affected.map((u) => [u.site, u.effect])).toEqual([
            ['combo', 'cleared'],
            ['macroCall', 'removed'],
        ])
        ed.applyDelete(preview)

        expect(ed.list('macros').map((e) => e.label)).toEqual(['A', 'C'])
        expect(ed.get(C)?.ref).toEqual(C) // same handle, wire index shifted 2 → 1
        const k0 = (await svc.getKeymap()).layers[0]!.keys[0]!
        expect([k0.kind, k0.params[0], k0.label.secondary]).toEqual([REMAPPR_KIND_MACRO, 1, 'C'])
        expect(ed.get(A)?.value.steps).toEqual([tap('A')])
        expect(ed.list('combos')[0]?.value.action).toEqual({ type: 'none' })

        expect(ed.undo()).toBe(true)
        expect(ed.list('macros').map((e) => e.label)).toEqual(['A', 'B', 'C'])
        expect(ed.get(B)?.usageCount).toBe(2)
        expect((await svc.getKeymap()).layers[0]!.keys[0]!.params[0]).toBe(2)
        expect(ed.redo()).toBe(true)
        expect(ed.get(B)).toBeUndefined()
    })

    it('refuses a stale preview', async () => {
        const { svc, ed } = setup()
        const A = ed.create('macros', { id: 'A', steps: [tap('A')] })
        const preview = ed.previewDelete(A)
        await svc.setKey(0, 1, svc.buildKeyAction(REMAPPR_KIND_MACRO, [0]))
        expect(() => ed.applyDelete(preview)).toThrow(/changed/)
        expect(ed.canUndo()).toBe(false) // a keymap edit after the step
    })

    it('renames a definition and rewrites every reference', () => {
        const { ed } = setup()
        ed.create('macros', { id: 'inner', steps: [tap('A')] })
        const outer = ed.create('macros', { id: 'outer', steps: [{ type: 'call', macro: 'inner' }] })
        const inner = ed.list('macros')[0]!.ref
        ed.create('combos', { name: 'c', keys: [0, 1], action: { type: 'macro', ref: 'inner' } })
        ed.update(inner, { id: 'renamed', steps: [tap('A')] })
        expect(ed.get(outer)?.value.steps).toEqual([{ type: 'call', macro: 'renamed' }])
        expect(ed.list('combos')[0]?.value.action).toEqual({ type: 'macro', ref: 'renamed' })
        expect(() => ed.update(inner, { id: 'outer', steps: [] })).toThrow(/taken/)
    })

    it('duplicates with a fresh id and no uses; reorders rule lists', () => {
        const { ed } = setup()
        const m = ed.create('macros', { id: 'm', steps: [tap('A')] })
        const copy = ed.duplicate(m)
        expect(ed.get(copy)?.label).toBe('m_copy')
        expect(ed.get(copy)?.usageCount).toBe(0)
        const x = ed.create('autocorrect', { typo: 'teh', correction: 'the' })
        ed.create('autocorrect', { typo: 'adn', correction: 'and' })
        ed.move(x, 1)
        expect(ed.list('autocorrect').map((e) => e.value.typo)).toEqual(['adn', 'teh'])
    })

    it('blocks deletion when a redacted private macro might call the target', () => {
        const cfg: ConfigKeymap = {
            ...CONFIG,
            macros: [
                { id: 'secret', private: true, _redacted: true, steps: [] },
                { id: 'open', steps: [tap('A')] },
            ],
        }
        const { ed } = setup(cfg)
        const [secret, open] = ed.list('macros')
        expect(secret!.editable).toBe(false)
        const p = ed.previewDelete(open!.ref)
        expect([p.concealed, p.allowed]).toEqual([true, false])
        expect(() => ed.applyDelete(p)).toThrow(/private macro/)
    })

    it('reports read-only, unsupported and capacity from the device', () => {
        expect(setup(CONFIG, { readOnly: true }).ed.collections()[0]!.operations).toEqual(['read'])
        const { ed } = setup(CONFIG, {
            tableLimits: [
                { table: 6, resource: 0, unit: 0, kind: 0, max: 1 },
                { table: 6, resource: 1, unit: 0, kind: 0, max: 64 },
            ],
        })
        const macros = ed.collections().find((c) => c.collection === 'macros')!
        expect(macros.capacity).toBe(1)
        expect(macros.limits?.map((l) => [l.resource, l.used, l.max])).toEqual([
            [0, 0, 1],
            [1, 0, 64],
        ])
        // A complete listing without table 5 proves combos are not built.
        expect(ed.collections().find((c) => c.collection === 'combos')!.operations).toEqual(['read', 'delete'])
        ed.create('macros', { id: 'a', steps: [tap('A')] })
        ed.create('macros', { id: 'b', steps: [tap('B')] })
        const over = ed.validate().find((d) => d.required !== undefined)
        expect([over?.required, over?.available]).toEqual([2, 1])
        // Unknown limits: alt-repeat is never assumed (would drop TBL_ALT_REPEAT).
        expect(setup().ed.collections().find((c) => c.collection === 'altRepeat')!.supported).toBe(false)
    })

    it('keeps leader support separate from tap dance in a sequences image', () => {
        const { ed } = setup(CONFIG, {
            builtBehaviorIds: new Set([21]),
            tableLimits: [{ table: 15, resource: 0, unit: 0, kind: 0, max: 4 }],
        })
        const supports = (name: string) => ed.collections().find((c) => c.collection === name)?.supported
        expect(supports('leaderSequences')).toBe(true)
        expect(supports('tapDances')).toBe(false)
        expect(supports('modMorphs')).toBe(false)
        expect(supports('holdTaps')).toBe(false)
    })

    it('uses the device step pool for both preview and save, and refreshes on undo', async () => {
        const { svc, dev, ed } = setup(CONFIG, {
            tableLimits: [
                { table: 6, resource: 0, unit: 0, kind: 0, max: 10 },
                { table: 6, resource: 1, unit: 0, kind: 0, max: 1 },
            ],
        })
        const usage = () => ed.collections().find((c) => c.collection === 'macros')
            ?.limits?.find((r) => r.resource === 1)?.used
        expect(usage()).toBe(0)
        ed.create('macros', { id: 'm', steps: [tap('A'), tap('B')] })
        expect(usage()).toBe(2)
        expect(ed.validate()).toContainEqual(expect.objectContaining({ required: 2, available: 1 }))
        const before = dev.version
        await expect(svc.commit()).rejects.toThrow(/macro steps/)
        expect(dev.version).toBe(before)
        expect(svc.hasPendingChanges()).toBe(true)
        ed.undo()
        expect(usage()).toBe(0)
    })

    it('reports the records and positions consumed by a multi-layer combo', () => {
        const config = { ...CONFIG, layers: [...CONFIG.layers, { ...CONFIG.layers[0]!, name: 'fn' }] }
        const { ed } = setup(config, {
            tableLimits: [
                { table: 5, resource: 0, unit: 0, kind: 0, max: 3 },
                { table: 5, resource: 1, unit: 0, kind: 0, max: 8 },
            ],
        })
        ed.create('combos', { name: 'combo', keys: [1, 2], layers: ['base', 'fn'], action: { type: 'none' } })
        const combos = ed.collections().find((c) => c.collection === 'combos')!
        expect(ed.list('combos')).toHaveLength(1)
        expect(combos.limits?.map((r) => r.used)).toEqual([2, 4])
    })

    it('commits the draft and a fresh client keeps the bound macro', async () => {
        const { dev, svc, ed } = setup()
        ed.create('macros', { id: 'A', steps: [tap('A')] })
        const B = ed.create('macros', { id: 'B', steps: [tap('B')] })
        ed.create('macros', { id: 'C', steps: [tap('C')] })
        await svc.setKey(0, 0, svc.buildKeyAction(REMAPPR_KIND_MACRO, [2]))
        ed.applyDelete(ed.previewDelete(B))
        expect(ed.validate().filter((d) => d.level === 'error')).toEqual([])
        await svc.commit()
        expect(svc.hasPendingChanges()).toBe(false)
        expect(ed.canUndo()).toBe(false)

        const decoded = decodeRemapprBlob(dev.active!)
        const fresh = setup(decoded.config!).ed
        const macros = fresh.list('macros')
        expect(macros.map((m) => m.label)).toEqual(['A', 'C'])
        expect(decoded.config!.layers[0]!.bindings[0]).toMatchObject({ type: 'macro', ref: 'C' })
    })
})
