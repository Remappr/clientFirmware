// pattern-check: skip vitest cases, no production logic
//
// Behavior-editing plan v3 §5: definitions survive save → fresh read with no
// binding, keep their ids and order, and a stale or newer directory is never
// trusted or silently replaced. TBL_ALT_REPEAT absent / empty / pairs.

import { describe, expect, it } from 'vitest'
import { parseKeymap } from '../index'
import { buildRemapprBlob } from '../compilers/remappr'
import { appendFrame } from '../compilers/remappr/carry'
import { decodeRemapprBlob, readBlobFrames } from '../compilers/remappr/decode'
import { TableId } from '../compilers/remappr/blobWriter'
import type { CanonAction, ConfigKeymap } from '../types'

const kb = (n: number): string =>
    `"keyboard": { "id": "t", "name": "T", "keys": [${Array.from(
        { length: n },
        (_, i) => `{"x":${i},"y":0}`,
    ).join(',')}] }`

const doc = (body: string, keys = 2): ConfigKeymap =>
    parseKeymap(`{
        "schemaVersion": 1, "kind": "remappr.keymap",
        "meta": { "name": "D", "target": "zmk" }, ${kb(keys)},
        ${body}
    }`)

const errors = (d: readonly { level: string; message: string }[]): string[] =>
    d.filter((x) => x.level === 'error').map((x) => x.message)

/** Compile, read back as a fresh client would, compile again: same bytes. */
function readBack(cfg: ConfigKeymap): ConfigKeymap {
    const first = buildRemapprBlob(cfg, { configVersion: 1 })
    expect(errors(first.diagnostics)).toEqual([])
    const dec = decodeRemapprBlob(first.blob)
    expect(errors(dec.diagnostics)).toEqual([])
    const again = buildRemapprBlob(dec.config!, { configVersion: 1 })
    expect(errors(again.diagnostics)).toEqual([])
    expect(again.blob).toEqual(first.blob)
    return dec.config!
}

/** Without the surface spelling (`_keySrc`), which the wire does not keep. */
const plain = <T>(v: T): T =>
    JSON.parse(JSON.stringify(v, (k, x) => (k === '_keySrc' ? undefined : x)))

const tables = (blob: Uint8Array): number[] => readBlobFrames(blob).frames.map((f) => f.id)

const UNBOUND = `
    "layers": [{ "name": "base", "bindings": ["A", "B"] }],
    "tapDances": [
        { "id": "td_b", "taps": [{ "count": 1, "action": "X" }, { "count": 2, "action": "Y" }] },
        { "id": "td_a", "tappingTermMs": 180, "taps": [{ "count": 1, "action": "Z" }] },
        { "id": "td_a_copy", "tappingTermMs": 180, "taps": [{ "count": 1, "action": "Z" }] }
    ],
    "modMorphs": [
        { "id": "mm_comma", "mods": ["LEFT_SHIFT"], "bindings": ["C", "D"] }
    ],
    "holdTaps": [
        { "id": "ht_home", "flavor": "tap-preferred", "tappingTermMs": 220,
          "holdTriggerKeyPositions": [0, 1], "bindings": ["&kp", "&kp"] }
    ]`

describe('unbound definitions (plan §5.2)', () => {
    it('keeps every unbound definition, its id, order and content after a fresh read', () => {
        const cfg = doc(UNBOUND)
        const back = readBack(cfg)
        expect(back.tapDances).toEqual(plain(cfg.tapDances))
        expect(back.modMorphs).toEqual(plain(cfg.modMorphs))
        expect(back.holdTaps).toEqual(cfg.holdTaps)
        // Untouched bindings stay as they were.
        expect(back.layers[0].bindings).toEqual(plain(cfg.layers[0].bindings))
    })

    it('keeps two equal definitions apart', () => {
        const back = readBack(doc(UNBOUND))
        expect(back.tapDances!.map((t) => t.id)).toEqual(['td_b', 'td_a', 'td_a_copy'])
    })

    it('binds an unbound definition after the reconnect', () => {
        const back = readBack(doc(UNBOUND))
        back.layers[0].bindings[1] = { type: 'tap_dance', ref: 'td_a_copy' }
        const again = readBack(back)
        expect(again.layers[0].bindings[1]).toEqual({
            type: 'tap_dance',
            ref: 'td_a_copy',
        })
        expect(again.tapDances!.map((t) => t.id)).toEqual(['td_b', 'td_a', 'td_a_copy'])
    })

    it('still validates an unbound definition', () => {
        const cfg = doc(`
            "layers": [{ "name": "base", "bindings": ["A", "B"] }],
            "holdTaps": [{ "id": "bad", "bindings": ["&tog", "&mo"] }]`)
        const msgs = errors(buildRemapprBlob(cfg, { configVersion: 1 }).diagnostics)
        expect(msgs).toEqual([
            expect.stringMatching(/tap "&mo" must be a key press/),
            expect.stringMatching(/can't hold "&tog"/),
        ])
    })

    it('leaves a definition-free blob as it was (no directory)', () => {
        const blob = buildRemapprBlob(
            doc(`"layers": [{ "name": "base", "bindings": ["A", "B"] }]`),
            {
                configVersion: 1,
            },
        ).blob
        expect(tables(blob)).not.toContain(TableId.DefDir)
    })

    it('keeps a hold-tap used inside a tap dance (SUBS use)', () => {
        const cfg = doc(`
            "layers": [{ "name": "base", "bindings": [{ "type": "tap_dance", "ref": "td" }, "B"] }],
            "tapDances": [{ "id": "td", "taps": [
                { "count": 1, "action": { "type": "hold_tap", "ref": "ht", "holdParam": "LCTRL", "tapParam": "A" } },
                { "count": 2, "action": "B" }
            ] }],
            "holdTaps": [{ "id": "ht", "bindings": ["&kp", "&kp"] }]`)
        const back = readBack(cfg)
        expect(back.tapDances![0].taps[0].action).toEqual({
            type: 'hold_tap',
            ref: 'ht',
            holdParam: 'LCTRL',
            tapParam: 'A',
        })
    })

    it('refuses hold-trigger positions inside a composite instead of dropping them', () => {
        const cfg = doc(`
            "layers": [{ "name": "base", "bindings": [{ "type": "tap_dance", "ref": "td" }, "B"] }],
            "tapDances": [{ "id": "td", "taps": [
                { "count": 1, "action": { "type": "hold_tap", "ref": "ht", "holdParam": "LCTRL", "tapParam": "A" } }
            ] }],
            "holdTaps": [{ "id": "ht", "holdTriggerKeyPositions": [1], "bindings": ["&kp", "&kp"] }]`)
        const d = buildRemapprBlob(cfg, { configVersion: 1 }).diagnostics
        expect(d.find((x) => x.level === 'error')).toMatchObject({
            entity: 'holdTaps:ht',
            field: 'holdTriggerKeyPositions',
        })
    })
})

describe('plan example regression (macros A, B, C)', () => {
    const before = `
        "layers": [{ "name": "base", "bindings": [{ "type": "macro", "ref": "C" }, "B"] }],
        "macros": [
            { "id": "A", "steps": [{ "type": "tap", "key": "A" }, { "type": "call", "macro": "B" }] },
            { "id": "B", "steps": [{ "type": "tap", "key": "B" }] },
            { "id": "C", "steps": [{ "type": "tap", "key": "C" }] }
        ],
        "combos": [{ "name": "c", "keys": [0, 1], "action": { "type": "macro", "ref": "B" } }]`
    // What deleting B leaves: the call removed, the combo output cleared to &block.
    const after = `
        "layers": [{ "name": "base", "bindings": [{ "type": "macro", "ref": "C" }, "B"] }],
        "macros": [
            { "id": "A", "steps": [{ "type": "tap", "key": "A" }] },
            { "id": "C", "steps": [{ "type": "tap", "key": "C" }] }
        ],
        "combos": [{ "name": "c", "keys": [0, 1], "action": { "type": "none" } }]`

    it('C keeps its id and binding though its wire index shifts', () => {
        const b1 = readBack(doc(before))
        expect(b1.layers[0].bindings[0]).toEqual({ type: 'macro', ref: 'C' })
        const b2 = readBack(doc(after))
        expect(b2.macros!.map((m) => m.id)).toEqual(['A', 'C'])
        expect(b2.layers[0].bindings[0]).toEqual({ type: 'macro', ref: 'C' })
        expect(b2.combos![0].action).toEqual({ type: 'none' })
    })
})

describe('a stale or newer directory', () => {
    const withDefs = (): Uint8Array => buildRemapprBlob(doc(UNBOUND), { configVersion: 1 }).blob
    const dirFrame = (blob: Uint8Array) =>
        readBlobFrames(blob).frames.find((f) => f.id === TableId.DefDir)!

    it('is ignored when an older writer rewrote the keymap but carried it', () => {
        const src = withDefs()
        const f = dirFrame(src)
        // An older app: the keymap changed, the unknown table carried as read.
        const other = buildRemapprBlob(
            doc(`"layers": [{ "name": "base", "bindings": ["Q", "W"] }]`),
            {
                configVersion: 2,
            },
        ).blob
        const stale = appendFrame(other, TableId.DefDir, 1, src.subarray(f.start, f.end))
        const dec = decodeRemapprBlob(stale)
        expect(dec.config!.holdTaps).toBeUndefined()
        expect(dec.diagnostics.map((d) => d.message)).toContainEqual(
            expect.stringMatching(/does not match the keymap/),
        )
    })

    it('stops a save over a newer directory version instead of replacing it', () => {
        const src = withDefs()
        const f = dirFrame(src)
        const plain = buildRemapprBlob(
            doc(`"layers": [{ "name": "base", "bindings": ["A", "B"] }]`),
            {
                configVersion: 1,
            },
        ).blob
        const newer = appendFrame(plain, TableId.DefDir, 2, src.subarray(f.start, f.end))
        const dec = decodeRemapprBlob(newer)
        expect(dec.diagnostics.map((d) => d.message)).toContainEqual(expect.stringMatching(/newer/))
        const save = buildRemapprBlob(dec.config!, {
            configVersion: 2,
            carryFrom: newer,
        })
        expect(errors(save.diagnostics)).toContainEqual(expect.stringMatching(/newer app/))
    })

    it('replaces its own v1 directory on a save rather than carrying a second one', () => {
        const src = withDefs()
        const dec = decodeRemapprBlob(src)
        const save = buildRemapprBlob(dec.config!, {
            configVersion: 2,
            carryFrom: src,
        })
        expect(tables(save.blob).filter((t) => t === TableId.DefDir)).toHaveLength(1)
    })
})

describe('alternate-repeat pairs (TBL_ALT_REPEAT)', () => {
    const layers = `"layers": [{ "name": "base", "bindings": [{ "type": "alt_repeat" }, "B"] }]`

    it('writes no table when absent (firmware defaults)', () => {
        const cfg = doc(layers)
        expect(tables(buildRemapprBlob(cfg, { configVersion: 1 }).blob)).not.toContain(
            TableId.AltRepeat,
        )
        expect(readBack(cfg).altRepeat).toBeUndefined()
    })

    it('keeps an empty list (no pairs) apart from absent', () => {
        const cfg = doc(`${layers}, "altRepeat": []`)
        expect(tables(buildRemapprBlob(cfg, { configVersion: 1 }).blob)).toContain(
            TableId.AltRepeat,
        )
        expect(readBack(cfg).altRepeat).toEqual([])
    })

    it('round-trips pairs in order', () => {
        const pairs = [
            { a: 0x4f, b: 0x50 },
            { a: 0x2a, b: 0x4c },
            { a: 0x04, b: 0x05 },
        ]
        expect(readBack(doc(`${layers}, "altRepeat": ${JSON.stringify(pairs)}`)).altRepeat).toEqual(
            pairs,
        )
    })

    it('rejects a self pair and a key in two pairs', () => {
        const cfg = doc(layers)
        cfg.altRepeat = [
            { a: 4, b: 4 },
            { a: 5, b: 6 },
            { a: 6, b: 7 },
            { a: 0, b: 8 },
        ]
        const d = buildRemapprBlob(cfg, { configVersion: 1 }).diagnostics.filter(
            (x) => x.level === 'error',
        )
        expect(d.map((x) => x.entity)).toEqual(['altRepeat:0', 'altRepeat:2', 'altRepeat:3'])
        expect(d.map((x) => x.message)).toEqual([
            expect.stringMatching(/with itself/),
            expect.stringMatching(/already in pair 1/),
            expect.stringMatching(/not a keyboard key/),
        ])
    })

    it('the schema refuses the same pairs', () => {
        expect(() =>
            doc(`${layers}, "altRepeat": [{ "a": 4, "b": 5 }, { "a": 5, "b": 6 }]`),
        ).toThrow(/already in another/)
    })
})

describe('randomized definition edits (plan §6 stage 3)', () => {
    // Seeded LCG: reproducible.
    const rng = (seed: number) => {
        let s = seed
        const next = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
        return {
            int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
            pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
        }
    }
    const KEYS = ['key.keyboard_a', 'key.keyboard_b', 'key.keyboard_x', 'key.keyboard_z']
    type Ref = { type: 'tap_dance' | 'mod_morph' | 'hold_tap'; ref: string }

    /** Replace every use of `ref` with an explicit no-op. */
    const clearUses = (cfg: ConfigKeymap, type: string, ref: string): ConfigKeymap =>
        JSON.parse(JSON.stringify(cfg), (_k, v) =>
            v && v.type === type && v.ref === ref ? { type: 'none' } : v,
        )

    for (const seed of [1, 7, 42, 99, 1234]) {
        it(`seed ${seed}: every step reads back the same definitions and bindings`, () => {
            const r = rng(seed)
            let cfg = doc(
                `"layers": [
                { "name": "base", "bindings": ["A", "B", "C", "D"] },
                { "name": "fn", "bindings": ["A", "B", "C", "D"] }
            ]`,
                4,
            )
            let n = 0
            for (let step = 0; step < 25; step++) {
                const defs: Ref[] = [
                    ...(cfg.tapDances ?? []).map((d) => ({
                        type: 'tap_dance' as const,
                        ref: d.id,
                    })),
                    ...(cfg.modMorphs ?? []).map((d) => ({
                        type: 'mod_morph' as const,
                        ref: d.id,
                    })),
                    ...(cfg.holdTaps ?? []).map((d) => ({
                        type: 'hold_tap' as const,
                        ref: d.id,
                    })),
                ]
                const op = defs.length === 0 ? 0 : r.int(0, 5)
                const id = `d${n++}`
                if (op === 0) {
                    cfg.tapDances = [
                        ...(cfg.tapDances ?? []),
                        {
                            id,
                            taps: Array.from({ length: r.int(1, 3) }, (_, i) => ({
                                count: i + 1,
                                action: { type: 'key_press', key: r.pick(KEYS) },
                            })),
                            ...(r.int(0, 1) ? { tappingTermMs: r.int(100, 300) } : {}),
                        },
                    ]
                } else if (op === 1) {
                    cfg.modMorphs = [
                        ...(cfg.modMorphs ?? []),
                        {
                            id,
                            mods: ['LEFT_SHIFT'],
                            bindings: [
                                { type: 'key_press', key: r.pick(KEYS) },
                                { type: 'key_press', key: r.pick(KEYS) },
                            ],
                        },
                    ]
                } else if (op === 2) {
                    cfg.holdTaps = [
                        ...(cfg.holdTaps ?? []),
                        {
                            id,
                            bindings: [r.pick(['&kp', '&mo']), '&kp'],
                            flavor: r.pick(['balanced', 'tap-preferred'] as const),
                            ...(r.int(0, 1) ? { tappingTermMs: r.int(150, 250) } : {}),
                        },
                    ]
                } else if (op === 3) {
                    // Delete one definition and clear its uses.
                    const d = r.pick(defs)
                    cfg = clearUses(cfg, d.type, d.ref)
                    cfg.tapDances = cfg.tapDances?.filter((x) => x.id !== d.ref)
                    cfg.modMorphs = cfg.modMorphs?.filter((x) => x.id !== d.ref)
                    cfg.holdTaps = cfg.holdTaps?.filter((x) => x.id !== d.ref)
                } else {
                    // Bind one to a random key.
                    const d = r.pick(defs)
                    const li = r.int(0, 1)
                    const pos = r.int(0, 3)
                    const ht = cfg.holdTaps?.find((h) => h.id === d.ref)
                    cfg.layers[li].bindings[pos] =
                        d.type === 'hold_tap'
                            ? {
                                  type: 'hold_tap',
                                  ref: d.ref,
                                  holdParam: ht!.bindings[0] === '&mo' ? 'Layer 1' : 'LSHIFT',
                                  tapParam: 'A',
                              }
                            : ({ type: d.type, ref: d.ref } as CanonAction)
                }
                const want = plain({
                    ...cfg,
                    layers: cfg.layers.map((l, i) => ({ ...l, name: `Layer ${i}` })),
                })
                const back = readBack(want)
                for (const k of ['tapDances', 'modMorphs', 'holdTaps'] as const)
                    expect(back[k] ?? []).toEqual(want[k] ?? [])
                expect(back.layers.map((l) => l.bindings)).toEqual(
                    want.layers.map((l) => l.bindings),
                )
                // The read-back is the next step's start.
                cfg = back
            }
        })
    }
})
