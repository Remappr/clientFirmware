// pattern-check: skip — test wiring: device JSON v2 round-trip and compiler parity.
//
// Every keymap fixture in the repo goes v1 -> v2 -> back, and must give the
// same canonical document and the same output from every compiler (plan
// device-json-v2 R8, Q7 parity check).
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getCompiler, parseKeymap } from '../index'
import { buildViaJson } from '../compilers/viaJson'
import { buildVialJson } from '../compilers/vialJson'
import { isDeviceConfig, parseDeviceConfig } from '../device'
import { buildRemapprDeviceBlob, decodeRemapprDeviceBlob } from '../compilers/remappr/device'
import {
    actionFromV2,
    actionToV2,
    detectDeviceJsonStyle,
    deviceSettingsToDeviceJson,
    formatDeviceJson,
    isDeviceJson,
    serializeDeviceJson,
    withoutDerived,
} from '../deviceJson'
import { serializeKeymap } from '../serialize'
import type { ConfigKeymap } from '../types'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', '..')
const GOLDEN = join(SRC, 'config', 'compilers', 'remappr', '__golden__')

const FIXTURES: [string, string][] = [
    ...readdirSync(GOLDEN)
        .filter((f) => f.endsWith('.json'))
        .map((f) => [`golden/${f}`, join(GOLDEN, f)] as [string, string]),
    ['corne', join(HERE, 'corne.keymap.json')],
    ['mock seed', join(SRC, 'clients', 'mock', 'seed.keymap.json')],
    ['mock deck9', join(SRC, 'clients', 'mock', 'devices', 'deck9.keymap.json')],
    ['pad15', join(HERE, 'deviceJson', 'pad15.v1.json')],
]

const TARGETS = ['remappr', 'remappr-board', 'zmk', 'qmk', 'keychron'] as const

/** Every compiler's output for a config, comparable as plain data. */
function outputs(config: ConfigKeymap): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const t of TARGETS) {
        const r = getCompiler(t).compile(config)
        out[t] = {
            files: r.files.map((f) => [f.filename, typeof f.content === 'string' ? f.content : Array.from(f.content as Uint8Array)]),
            diagnostics: r.diagnostics.map((d) => [d.level, d.message]),
        }
    }
    out.via = buildViaJson(config)
    out.vial = buildVialJson(config)
    return out
}

describe.each(FIXTURES)('device JSON v2 round trip: %s', (_name, path) => {
    const v1 = parseKeymap(readFileSync(path, 'utf8'))
    const text = serializeDeviceJson(v1)
    const v2 = parseKeymap(text)

    it('is a v2 file', () => {
        expect(isDeviceJson(JSON.parse(text))).toBe(true)
    })

    it('loads back to the same document (derived facts in their one place)', () => {
        expect(serializeKeymap(v2)).toBe(serializeKeymap(withoutDerived(v1)))
    })

    it('gives every compiler the same output', () => {
        expect(outputs(v2)).toEqual(outputs(v1))
    })

    it('writes the same text again (stable)', () => {
        expect(serializeDeviceJson(v2)).toBe(text)
    })

    it('is much shorter than v1', () => {
        expect(text.split('\n').length).toBeLessThan(serializeKeymap(v1).split('\n').length)
    })
})

describe('the hand-written pad15 v2 example', () => {
    const v2 = parseKeymap(readFileSync(join(HERE, 'deviceJson', 'pad15.v2.json'), 'utf8'))

    it.each(['remappr', 'remappr-board'] as const)('compiles for %s without errors', (t) => {
        const r = getCompiler(t).compile(v2)
        expect(r.diagnostics.filter((d) => d.level === 'error')).toEqual([])
    })

    it('reads short names, a mod-tap, a named hold-tap and friendly modifiers', () => {
        const base = v2.layers[0].bindings
        expect(base[4]).toMatchObject({ type: 'hold_tap', ref: 'hrm' })
        expect(base[8]).toMatchObject({ type: 'tap_hold' })
        expect(v2.keyOverrides?.[0].triggerMods).toEqual(['LEFT_SHIFT'])
    })
})

describe('actions', () => {
    it('reads short and long names alike (R9)', () => {
        const pairs: [unknown, unknown][] = [
            [{ mo: 'fn' }, { momentary: 'fn' }],
            [{ tog: 'num' }, { toggle: 'num' }],
            [{ td: 'esc' }, { tapDance: 'esc' }],
            [{ bt: 1 }, { bluetooth: 1 }],
            [{ rgb: 'toggle' }, { lighting: 'toggle' }],
            [{ ht: 'hrm', hold: 'LGui', tap: 'A' }, { holdTap: 'hrm', hold: 'LGui', tap: 'A' }],
            ['capsword', 'capsWord'],
            ['___', 'transparent'],
        ]
        for (const [s, l] of pairs) expect(actionFromV2(l)).toEqual(actionFromV2(s))
    })

    it('still reads the v2-sugar strings and v1 objects', () => {
        expect(actionFromV2('mo:fn')).toEqual(actionFromV2({ mo: 'fn' }))
        expect(actionFromV2({ type: 'caps_word' })).toEqual({ type: 'caps_word' })
    })

    it('maps tap-hold holds to a modifier, else a layer', () => {
        expect(actionFromV2({ tap: 'Z', hold: 'LShift' })).toMatchObject({ hold: { type: 'modifier', modifier: 'LEFT_SHIFT' } })
        expect(actionFromV2({ tap: 'Z', hold: 'nav' })).toMatchObject({ hold: { type: 'layer', layer: 'nav' } })
        expect(actionToV2({ type: 'tap_hold', tap: 'Z', hold: { type: 'layer', layer: 'Shift' } })).toEqual({ tap: 'Z', hold: 'layer:Shift' })
    })

    it('keeps the trigger keys of a tap-hold written on a key', () => {
        const a = {
            type: 'tap_hold',
            tap: 'A',
            hold: { type: 'modifier', modifier: 'LEFT_SHIFT' },
            holdTriggerKeyPositions: [3, 4],
            holdTriggerOnRelease: true,
        }
        expect(actionFromV2(actionToV2(a))).toEqual(a)
    })

    it('writes long names on request and round-trips them', () => {
        const a = { type: 'layer', mode: 'toggle', layer: 'num' }
        expect(actionToV2(a, { names: 'long' })).toEqual({ toggle: 'num' })
        expect(actionFromV2(actionToV2(a, { names: 'long' }))).toEqual(a)
    })

    it('writes unicode as hex and bluetooth actions as words', () => {
        expect(actionToV2({ type: 'unicode', codepoint: 0x2603 })).toEqual({ uc: '2603' })
        expect(actionFromV2({ uc: '2603' })).toEqual({ type: 'unicode', codepoint: 0x2603 })
        expect(actionToV2({ type: 'output', action: 'bluetooth_clear' })).toEqual({ bt: 'clear' })
    })
})

describe('file forms', () => {
    const v1 = parseKeymap(readFileSync(join(HERE, 'deviceJson', 'pad15.v1.json'), 'utf8'))

    it('keeps object keys and long names when the file used them', () => {
        const text = serializeDeviceJson(v1, { keys: 'object', names: 'long' })
        const raw = JSON.parse(text)
        expect(raw.keys[0]).toEqual({ x: 0, y: 0, row: 0, col: 0 })
        expect(detectDeviceJsonStyle(raw)).toEqual({ keys: 'object', names: 'long' })
        expect(serializeKeymap(parseKeymap(text))).toBe(serializeKeymap(withoutDerived(v1)))
    })

    it('leaves keys out on a full matrix grid, and reads the grid back', () => {
        const grid = {
            remappr: 2,
            name: 'Grid 4',
            board: { controller: 'promicro_nrf52840', matrix: { rows: ['P0.02', 'P0.03'], cols: ['P0.04', 'P0.05'] } },
            layers: { base: ['A', 'B', 'C', 'D'] },
        }
        const km = parseKeymap(JSON.stringify(grid))
        expect(km.keyboard.keys.map((k) => k.matrix)).toEqual([[0, 0], [0, 1], [1, 0], [1, 1]])
        expect(JSON.parse(serializeDeviceJson(km, { keys: 'grid' })).keys).toBeUndefined()
        expect(JSON.parse(serializeDeviceJson(km)).keys).toHaveLength(4)
    })

    it('keeps numeric layer names in a list so their order holds', () => {
        const raw = { remappr: 2, name: 'n', layers: [{ name: '1', keys: ['A'] }, { name: '0', keys: ['B'] }] }
        const km = parseKeymap(JSON.stringify(raw))
        const back = JSON.parse(serializeDeviceJson(km))
        expect(back.layers.map((l: { name: string }) => l.name)).toEqual(['1', '0'])
    })
})

describe('settings-only files (mouse, joystick, dongle)', () => {
    it('carry node.update and buttonActions by index, into the blob and back', () => {
        const raw = { remappr: 2, name: 'Pad', node: { personality: 'joystick', update: { confirmWindowS: 30 } }, joystick: { buttonActions: { '2': 'batteryShow' } } }
        const doc = parseDeviceConfig(JSON.stringify(raw))
        expect(doc.update).toEqual({ confirmWindowS: 30 })
        expect(doc.joystick?.buttonActions).toEqual([null, null, { action: 'batteryShow' }])
        expect(deviceSettingsToDeviceJson(doc as unknown as Record<string, unknown>)).toEqual(raw)
        const back = decodeRemapprDeviceBlob(buildRemapprDeviceBlob(doc, { configVersion: 1 }))
        expect(back.update).toEqual({ confirmWindowS: 30 })
    })

    it('load as remappr.device documents and lift back', () => {
        const raw = { remappr: 2, name: 'Travel mouse', node: { personality: 'mouse' }, mouse: { cpi: 1600 }, parts: { sensor: { angleSnap: false } } }
        expect(isDeviceConfig(raw)).toBe(true)
        const doc = parseDeviceConfig(JSON.stringify(raw))
        expect(doc).toMatchObject({ kind: 'remappr.device', personality: 'mouse', mouse: { cpi: 1600 }, sensor: { settings: { angleSnap: false } } })
        expect(deviceSettingsToDeviceJson(doc as unknown as Record<string, unknown>)).toEqual(raw)
    })
})

describe('formatter', () => {
    it('lays per-key arrays out by keyboard row and keys one per line', () => {
        const v1 = parseKeymap(readFileSync(join(HERE, 'deviceJson', 'pad15.v1.json'), 'utf8'))
        const text = serializeDeviceJson(v1)
        expect(text).toContain('"keys": [\n    [0, 0, 0, 0],\n    [1, 0, 0, 1],')
        expect(text).toMatch(/"C_MUTE",\n\s+\{"ht"/)
        expect(formatDeviceJson(JSON.parse(text))).toBe(text)
    })
})

describe('phase 2 fields', () => {
    const pad = (): Record<string, any> => JSON.parse(readFileSync(join(HERE, 'deviceJson', 'pad15.v2.json'), 'utf8'))
    const roundTrip = (raw: Record<string, any>): ConfigKeymap => {
        const km = parseKeymap(JSON.stringify(raw))
        const again = parseKeymap(serializeDeviceJson(km))
        expect(serializeKeymap(again)).toBe(serializeKeymap(km))
        expect(outputs(again)).toEqual(outputs(km))
        return km
    }

    it('holdWhileUndecided reaches the hold-tap record, ZMK and back', () => {
        const raw = pad()
        raw.holdTaps.hrm.holdWhileUndecided = true
        const km = roundTrip(raw)
        expect(km.holdTaps?.[0].holdWhileUndecided).toBe(true)
        const zmk = getCompiler('zmk').compile(km).files.map((f) => String(f.content)).join('\n')
        expect(zmk).toContain('hold-while-undecided;')
    })

    it('per-layer RGB round-trips', () => {
        const raw = pad()
        raw.layers.fn.rgb = { '0': '#ff0000', '1': '#00ff00' }
        const km = roundTrip(raw)
        expect(km.layers[1].rgb).toEqual({ 0: '#ff0000', 1: '#00ff00' })
    })
})

describe('node.link knobs by name', () => {
    const base = { remappr: 2, name: 'L', layers: { base: ['A'] } }
    it('reads names and words, writes them back, and keeps a bare profile a string', () => {
        const raw = { ...base, node: { personality: 'keyboard', link: { profile: 'gaming', usartBaud: 1000000, powerTier: 'any' } } }
        const km = parseKeymap(JSON.stringify(raw))
        expect(km.node?.linkProfile).toEqual({ profile: 'gaming', overrides: [{ knob: 0, value: 1000000 }, { knob: 7, value: 0 }] })
        expect(JSON.parse(serializeDeviceJson(km)).node.link).toEqual(raw.node.link)
        const plain = parseKeymap(JSON.stringify({ ...base, node: { personality: 'keyboard', link: 'powerSave' } }))
        expect(JSON.parse(serializeDeviceJson(plain)).node.link).toBe('powerSave')
    })

    it('refuses a knob outside the firmware range', () => {
        const km = parseKeymap(JSON.stringify({ ...base, node: { personality: 'keyboard', link: { electMissLimit: 40 } } }))
        const errs = getCompiler('remappr').compile(km).diagnostics.filter((d) => d.level === 'error')
        expect(errs.map((d) => d.message).join()).toMatch(/electMissLimit is 40; the firmware takes 1\.\.16/)
    })
})

describe('the full v2 examples (firmware docs/plans/json-v2-examples)', () => {
    /** What each example says that waits for firmware (plan phase 3). */
    // null: the example has no phase 3 fields left and loads unchanged.
    const PHASE3: Record<string, ((raw: Record<string, any>) => void) | null> = {
        pad15: (r) => {
            delete r.export.zmk
            r.parts = {}
            // Refused by board-gen: the pad has no node bus to trigger it.
            delete r.board.haptic
        },
        mouse: null,
        joystick: (r) => delete r.parts.axes,
        dongle: null,
    }

    it.each(Object.keys(PHASE3))('%s refuses only its phase 3 fields, then compiles and round-trips', (name) => {
        const text = readFileSync(join(HERE, 'deviceJson', `${name}.v2-full.json`), 'utf8')
        const raw = JSON.parse(text)
        const strip = PHASE3[name]
        if (strip) {
            expect(() => parseKeymap(text)).toThrow(/not supported yet/)
            strip(raw)
        }
        const km = parseKeymap(JSON.stringify(raw))
        for (const t of ['remappr', 'remappr-board'] as const)
            expect(getCompiler(t).compile(km).diagnostics.filter((d) => d.level === 'error')).toEqual([])
        const again = parseKeymap(serializeDeviceJson(km))
        expect(serializeKeymap(again)).toBe(serializeKeymap(km))
        expect(outputs(again)).toEqual(outputs(km))
    })
})
