// pattern-check: skip — tests for the minimal canonical device JSON (boards plan §5 item 8).
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { canonicalizeDeviceJson, hardwareHash, parseKeymap, stringifyCanonicalDeviceJson } from '../index'
import type { ControllerEntry } from '../boards/types'
import type { ConfigKeymap } from '../types'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '../compilers/remappr/__golden__')
const golden = (name: string): ConfigKeymap => parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const clone = (c: ConfigKeymap): ConfigKeymap => structuredClone(c)

const doc = (): ConfigKeymap => {
    const c = clone(golden('remappr_bench14')) as ConfigKeymap & { updatedAt?: string }
    c.updatedAt = '2026-12-01'
    ;(c.meta as { updatedAt?: string }).updatedAt = '2026-12-01'
    c.board = {
        ...c.board,
        encoders: [],
        sensor: undefined,
        matrix: { ...c.board?.matrix, diode: 'col2row' },
        update: { flashmap: 'default', bootloader: 'st-rom-stm32u5' },
        ledZones: [],
        haptic: { enabled: false } as never,
        safeBoot: 'user_button',
        watchdog: 'iwdg',
    }
    c.macros = []
    c.keyboard = { ...c.keyboard, hardware: { board: 'nucleo_u5a5zj_q', shield: 'x' } }
    c.firmware = { remappr: { storage: 'nvs' } }
    return c
}
const controller = {
    schema: 1,
    id: 'nucleo_u5a5zj_q',
    name: 'N',
    soc: 'stm32u5a5',
    target: 'nucleo_u5a5zj_q',
    safeBoot: 'user_button',
    watchdog: 'iwdg',
    update: { bootloader: 'st-rom-stm32u5' },
} as ControllerEntry

describe('canonicalizeDeviceJson', () => {
    it('drops nulls, empty containers, disabled blocks, legacy fields, timestamps and default diode', () => {
        const out = canonicalizeDeviceJson(doc()) as unknown as Record<string, any>
        expect(out.updatedAt).toBeUndefined()
        expect(out.meta.updatedAt).toBeUndefined()
        expect(out.macros).toBeUndefined()
        expect(out.firmware).toBeUndefined()
        expect(out.keyboard.hardware).toBeUndefined()
        expect(out.board.storage).toBe('nvs')
        for (const k of ['encoders', 'sensor', 'ledZones', 'haptic']) expect(out.board).not.toHaveProperty(k)
        expect(out.board.matrix).not.toHaveProperty('diode')
        // Not a default without the controller.
        expect(out.board.update).toEqual({ flashmap: 'default', bootloader: 'st-rom-stm32u5' })
    })

    it('keeps a diode that a kscan direction would otherwise override', () => {
        const c = doc()
        c.keyboard.matrix = { ...c.keyboard.matrix!, diodeDirection: 'row2col' }
        expect(canonicalizeDeviceJson(c).board?.matrix?.diode).toBe('col2row')
    })

    it('with a controller, drops what the controller already says', () => {
        const out = canonicalizeDeviceJson(doc(), { controller }) as unknown as Record<string, any>
        expect(out.board).not.toHaveProperty('safeBoot')
        expect(out.board).not.toHaveProperty('watchdog')
        expect(out.board).not.toHaveProperty('update')
        const other = canonicalizeDeviceJson({ ...doc(), board: { ...doc().board, watchdog: 'wwdg' } }, { controller })
        expect(other.board?.watchdog).toBe('wwdg')
    })

    it('sorts keys, header first, and is idempotent', () => {
        const out = canonicalizeDeviceJson(doc())
        expect(Object.keys(out).slice(0, 3)).toEqual(['schemaVersion', 'kind', 'meta'])
        expect(Object.keys(out).slice(3)).toEqual(Object.keys(out).slice(3).sort())
        expect(canonicalizeDeviceJson(out)).toEqual(out)
        const text = stringifyCanonicalDeviceJson(doc())
        expect(text.endsWith('}\n')).toBe(true)
        expect(text).toContain('\n  "kind"')
        expect(stringifyCanonicalDeviceJson(out)).toBe(text)
    })

    it('keeps an empty layer and the keys', () => {
        const c = clone(golden('remappr_bench14'))
        c.layers = [{ ...c.layers[0], bindings: [] }]
        const out = canonicalizeDeviceJson(c)
        expect(out.layers).toHaveLength(1)
        expect(out.layers[0]).toHaveProperty('bindings', [])
        expect(out.keyboard.keys).toEqual(c.keyboard.keys)
    })

    it('never changes hardwareHash', () => {
        expect(hardwareHash(canonicalizeDeviceJson(doc()))).toBe(hardwareHash(doc()))
        const goldens = readdirSync(DIR).filter((f) => f.endsWith('.json'))
        expect(goldens.length).toBeGreaterThan(0)
        for (const f of goldens) {
            const c = parseKeymap(readFileSync(join(DIR, f), 'utf8'))
            expect(hardwareHash(canonicalizeDeviceJson(c)), f).toBe(hardwareHash(c))
        }
    })
})
