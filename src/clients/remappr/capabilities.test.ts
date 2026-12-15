// pattern-check: skip — capability snapshot tests against a fake rpc.
import { describe, expect, it } from 'vitest'
import {
    canBind,
    type CapabilitySnapshot,
    discoverCapabilities,
    editorCapabilities,
    sameSnapshot,
    tableSupport,
} from './capabilities'
import { catalogByName } from './behaviorCatalog'
import { BehaviorFlag, KeyboardVerb, Status } from './protocol'
import type { RemapprRpc } from './rpc'

const B = BehaviorFlag.BUILT
const U = BehaviorFlag.USED

const deviceInfo = { protoMax: 2, fwMajor: 0, fwMinor: 1, fwPatch: 0, hwRev: 1, configVersion: 7 }
const disc = (extra: object = {}) => ({ deviceInfo, protoMax: 2, ...extra }) as never

function inv(entries: [number, number, number][]): Uint8Array {
    const body = entries.flatMap(([id, flags, miss]) => [id, flags, miss, 0])
    return Uint8Array.of(entries.length, 0, entries.length, 0, 0, ...body)
}
function lim(recs: [number, number, number][]): Uint8Array {
    const body = recs.flatMap(([t, r, max]) => [8, t, r, 0, 0, max & 0xff, max >> 8, 0, 0])
    return Uint8Array.of(1, recs.length, 0, 0, 0, recs.length, 0, ...body)
}
const bounds = Uint8Array.of(8, 2, 60, 0)

function rpcOf(replies: Partial<Record<number, Uint8Array | { status: number } | Error>>): RemapprRpc {
    return {
        callUniversalPlain: async (_ns: number, verb: number) => {
            const r = replies[verb]
            if (r instanceof Error) throw r
            if (r === undefined) return { status: Status.ERR_CMD, data: new Uint8Array() }
            if (r instanceof Uint8Array) return { status: Status.OK, data: r }
            return { status: r.status, data: new Uint8Array() }
        },
    } as unknown as RemapprRpc
}

const MACRO = catalogByName('macro')!.id
const KEY = catalogByName('key')!.id

describe('discoverCapabilities', () => {
    it('builds a snapshot from inventory, limits and bounds', async () => {
        const snap = await discoverCapabilities(
            rpcOf({
                [KeyboardVerb.GET_BEHAVIORS]: inv([[KEY, B, 0], [MACRO, B, 0]]),
                [KeyboardVerb.GET_TABLE_LIMITS]: lim([[6, 0, 8], [5, 0, 0]]),
                [KeyboardVerb.GET_KEYMAP_BOUNDS]: bounds,
            }),
            { discovery: disc(), targetNode: 3 },
        )
        expect(snap.targetNode).toBe(3)
        expect(snap.revision).toBe('7')
        expect(snap.keymapBounds?.maxLayers).toBe(8)
        expect(snap.errors).toEqual([])
        expect(snap.key).toContain('node3')
        expect(tableSupport(snap, 'macros')).toMatchObject({ state: 'supported', capacity: 8 })
        // a zero primary limit is supported-but-full, not absent
        expect(tableSupport(snap, 'combos')).toMatchObject({ state: 'supported', capacity: 0 })
        // a complete listing without leader sequences proves it absent
        expect(tableSupport(snap, 'leaderSequences').state).toBe('unsupported')
    })
    it('a changed build or revision changes the key', async () => {
        const mk = (ids: number[], revision: string) =>
            discoverCapabilities(
                rpcOf({
                    [KeyboardVerb.GET_BEHAVIORS]: inv(ids.map((i) => [i, B, 0] as [number, number, number])),
                    [KeyboardVerb.GET_TABLE_LIMITS]: lim([[6, 0, 8]]),
                }),
                { discovery: disc(), revision },
            )
        const a = await mk([KEY], 'a')
        expect(sameSnapshot(a, await mk([KEY], 'a'))).toBe(true)
        expect(sameSnapshot(a, await mk([KEY], 'b'))).toBe(false)
        expect(sameSnapshot(a, await mk([KEY, MACRO], 'a'))).toBe(false)
    })
    it('failed reads stay unknown and retryable, never an empty catalog', async () => {
        const snap = await discoverCapabilities(
            rpcOf({
                [KeyboardVerb.GET_BEHAVIORS]: new Error('timeout'),
                [KeyboardVerb.GET_TABLE_LIMITS]: { status: Status.ERR_STATE },
            }),
            { discovery: disc() },
        )
        expect(snap.behaviors.status).toBe('unknown')
        expect(snap.limits.status).toBe('unknown')
        expect(snap.errors).toHaveLength(2)
        const caps = editorCapabilities(snap)
        expect(caps.retryable).toBe(true)
        expect(caps.sheet).toBe(false)
        expect(caps.collections.every((c) => c.state === 'unknown')).toBe(true)
        expect(editorCapabilities(snap, new Set(['macros'])).sheet).toBe(true)
    })
    it('legacy firmware: unsupported limits are unknown, a family advertised off is unsupported', async () => {
        const noFamilies = 0x2000 // BEHAVIOR_FAMILIES set, every family bit clear
        const snap = await discoverCapabilities(rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv([[KEY, B, 0], [catalogByName('altrepeat')!.id, B, 0]]) }), {
            discovery: disc({ limits: { featureBitmask: noFamilies, families: {} } }),
        })
        expect(snap.limits).toMatchObject({ status: 'unknown', reason: 'unsupported' })
        expect(tableSupport(snap, 'combos').state).toBe('unsupported')
        expect(tableSupport(snap, 'combos').reason).toMatch(/family/)
        expect(tableSupport(snap, 'altRepeat').state).toBe('unknown')
    })
    it('leader and tap-dance are told apart by the inventory, not the family bit', async () => {
        const snap = await discoverCapabilities(
            rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv([[catalogByName('multitap')!.id, B, 0]]) }),
            { discovery: disc() },
        )
        expect(tableSupport(snap, 'tapDances').state).toBe('unknown') // built, limits unknown
        expect(tableSupport(snap, 'leaderSequences')).toMatchObject({ state: 'unsupported' })
    })
})

describe('unlisted tables and operations', () => {
    it('distinguishes a dictionary from its toggle and reports the typo limit', async () => {
        const mk = (entries: [number, number, number][], records: [number, number, number][]) =>
            discoverCapabilities(
                rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv(entries), [KeyboardVerb.GET_TABLE_LIMITS]: lim(records) }),
                { discovery: disc() },
            )
        const on = await mk([[KEY, B, 0]], [[24, 2, 24]])
        expect(tableSupport(on, 'autocorrect')).toMatchObject({ state: 'supported', capacity: null })
        const toggle = await mk([[catalogByName('autocorrect')!.id, B, 0]], [[6, 0, 8]])
        expect(tableSupport(toggle, 'autocorrect').state).toBe('unsupported')
        expect(tableSupport(toggle, 'actions').state).toBe('unknown')
    })
    it('a peripheral alias needs its driver in the op listing', async () => {
        const periph = catalogByName('peripheral')!.id
        const ops = (avail: number) => {
            const body = Array.from({ length: 10 }, (_, k) => [8, 1, k, k === avail ? 1 : 0, k === avail ? 0 : 1, 0, 0, 255, 255]).flat()
            return Uint8Array.of(1, 10, 0, 0, 0, 10, 0, ...body)
        }
        const mk = (avail: number) =>
            discoverCapabilities(rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv([[periph, B, 0]]), [KeyboardVerb.GET_OP_SUPPORT]: ops(avail) }), { discovery: disc() })
        expect(canBind(await mk(2), 'haptic', { action: 1 })).toEqual({ ok: true })
        expect(canBind(await mk(2), 'midi', { code: 1 })).toMatchObject({ ok: false, reason: 'op-unavailable' })
        const noOps = await discoverCapabilities(rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv([[periph, B, 0]]) }), { discovery: disc() })
        expect(canBind(noOps, 'midi', { code: 1 })).toEqual({ ok: true }) // unknown is not refused
    })
})

describe('canBind', () => {
    const snapOf = async (entries: [number, number, number][]): Promise<CapabilitySnapshot> =>
        discoverCapabilities(
            rpcOf({ [KeyboardVerb.GET_BEHAVIORS]: inv(entries), [KeyboardVerb.GET_KEYMAP_BOUNDS]: bounds }),
            { discovery: disc() },
        )
    it('refuses a behavior the image lacks, one used but missing, and an unknown name', async () => {
        const s = await snapOf([[KEY, B, 0], [MACRO, U, 0]])
        expect(canBind(s, 'key', { key: 4 })).toEqual({ ok: true })
        expect(canBind(s, 'macro')).toMatchObject({ ok: false, reason: 'not-built' })
        expect(canBind(s, 'leader', { window: 200 })).toMatchObject({ ok: false, reason: 'not-built' })
        expect(canBind(s, 'nope')).toMatchObject({ ok: false, reason: 'unknown-behavior' })
    })
    it('refuses a behavior whose output route is missing, naming it', async () => {
        const s = await snapOf([[KEY, B, 1]])
        expect(canBind(s, 'key', { key: 4 })).toMatchObject({ ok: false, reason: 'output-missing', missing: ['keyboard'] })
        expect(s.outputsMissing.has('keyboard')).toBe(true)
    })
    it('checks parameter count and range, with layer bounded by the keymap', async () => {
        const s = await snapOf([[catalogByName('momentary')!.id, B, 0], [KEY, B, 0]])
        expect(canBind(s, 'momentary', { layer: 7 })).toEqual({ ok: true })
        expect(canBind(s, 'momentary', { layer: 8 })).toMatchObject({ ok: false, reason: 'param-range' })
        expect(canBind(s, 'momentary')).toMatchObject({ ok: false, reason: 'param-count' })
        expect(canBind(s, 'key', { key: 0x10000 })).toMatchObject({ ok: false, reason: 'param-range' })
        expect(canBind(s, 'key', { key: 4, bogus: 1 })).toMatchObject({ ok: false, reason: 'param-count' })
    })
    it('resolves an alias to its target', async () => {
        const s = await snapOf([[catalogByName('mouse')!.id, B, 0]])
        expect(canBind(s, 'mousebtn', { button: 1 })).toEqual({ ok: true })
        const none = await snapOf([[KEY, B, 0]])
        expect(canBind(none, 'mousebtn', { button: 1 })).toMatchObject({ ok: false, reason: 'not-built' })
    })
    it('allows but flags a binding when the inventory is unknown', async () => {
        const s = await discoverCapabilities(rpcOf({}), { discovery: disc() })
        expect(canBind(s, 'key', { key: 4 })).toEqual({ ok: true, unverified: true })
    })
})
