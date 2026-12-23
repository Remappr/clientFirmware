// pattern-check: skip — test wiring: board-gen feature reach, the input group
// (L1.11, L1.12): off-matrix buttons, sliders, the mouse node, qdec timings.
import { describe, expect, it } from 'vitest'

import type { CompileResult } from '../../compiler'
import { getCompiler, parseKeymap } from '../../index'
import { dtcCheck, dtcToolchain } from './dtcHarness'

const TC = dtcToolchain()

function pad(
    board: Record<string, unknown>,
    keys: Record<string, unknown>[] = [],
    extra: Record<string, unknown> = {},
): string {
    const all = [
        { x: 0, y: 0, matrix: [0, 0] },
        { x: 1, y: 0, matrix: [0, 1] },
        ...keys,
    ]
    return JSON.stringify({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Pad', target: 'zmk' },
        keyboard: { id: 'pad', name: 'Pad', keys: all },
        layers: [{ name: 'base', bindings: all.map(() => 'A') }],
        board: {
            controller: 'nrf52840dk/nrf52840',
            matrix: { diode: 'col2row', rows: ['P0.03'], cols: ['P1.01', 'P1.02'] },
            ...board,
        },
        ...extra,
    })
}

const compile = (json: string): CompileResult =>
    getCompiler('remappr-board').compile(parseKeymap(json))
const overlayOf = (r: CompileResult): string =>
    String(r.files.find((f) => f.filename.endsWith('.overlay'))!.content)
const errors = (r: CompileResult): string[] =>
    r.diagnostics.filter((d) => d.level === 'error').map((d) => d.message)

/** A board whose keys are all buttons: no matrix. */
function buttonsOnly(layers = 1): string {
    const keys = [{ x: 0, y: 0 }, { x: 1, y: 0 }]
    return JSON.stringify({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Pad', target: 'zmk' },
        keyboard: { id: 'pad', name: 'Pad', keys },
        layers: Array.from({ length: layers }, (_, i) => ({ name: `l${i}`, bindings: ['A', 'B'] })),
        board: {
            controller: 'nrf52840dk/nrf52840',
            buttons: [
                { key: 0, pin: 'P1.01' },
                { key: 1, pin: 'P1.02', code: 'INPUT_KEY_ENTER' },
            ],
        },
    })
}

describe('a board of buttons only', () => {
    it('gets a keymap with no scan: the codes, layers and max-layers', () => {
        const r = compile(buttonsOnly(3))
        expect(errors(r)).toEqual([])
        const o = overlayOf(r)
        expect(o).toContain('remappr_keymap: remappr-keymap {')
        expect(o).not.toContain('scan =')
        expect(o).not.toContain('kbd-matrix')
        expect(o).toContain('extra-input-codes = <INPUT_KEY_F13 INPUT_KEY_ENTER>;')
        expect(o).toMatch(/max-layers = <\d+>;/)
        expect(o.match(/\bKEY\(&/g)?.length).toBe(2)
        expect(o).toContain('layer_2')
        expect(o).toContain('columns = <2>;')
        expect(o).toContain('rows = <2>;')
        expect(o).not.toContain('remappr,extra-input')
        expect(o).toContain('zephyr,code = <INPUT_KEY_ENTER>;')
    })
})

describe('board.buttons', () => {
    const BTN = [{ x: 3, y: 0 }, { x: 4, y: 0, w: 2 }]

    it('emits gpio-keys and an extra-input per button; the matrix takes the rest', () => {
        const r = compile(
            pad({ buttons: [{ key: 2, pin: 'P0.26' }, { key: 3, pin: 'P0.27', code: 'INPUT_KEY_ENTER' }] }, BTN),
        )
        expect(errors(r)).toEqual([])
        const o = overlayOf(r)
        expect(o.match(/\bKEY\(&/g)?.length).toBe(2)
        expect(o).toContain('&key 0x04 &key 0x04\n')
        expect(o).toContain('zephyr,code = <INPUT_KEY_F13>;')
        expect(o).toContain('input-code = <INPUT_KEY_ENTER>;')
        expect(o).toContain('rect = <400 0 200 100>;')
    })

    it('needs the buttons to be the last keys, in order', () => {
        const r = compile(pad({ buttons: [{ key: 3, pin: 'P0.26' }, { key: 2, pin: 'P0.27' }] }, BTN))
        expect(errors(r).join()).toMatch(/must be the last keys/)
    })

    it('refuses a button with a matrix cell, and two buttons on one code', () => {
        const cell = compile(pad({ buttons: [{ key: 2, pin: 'P0.26' }] }, [{ x: 3, y: 0, matrix: [0, 0] }]))
        expect(errors(cell).join()).toMatch(/has a matrix cell/)
        const code = compile(
            pad(
                {
                    buttons: [
                        { key: 2, pin: 'P0.26', code: 'INPUT_KEY_A' },
                        { key: 3, pin: 'P0.27', code: 'INPUT_KEY_A' },
                    ],
                },
                BTN,
            ),
        )
        expect(errors(code).join()).toMatch(/both report/)
    })

    it('shares one origin with the placement', () => {
        const o = overlayOf(compile(pad({ buttons: [{ key: 2, pin: 'P0.26' }] }, [{ x: -1, y: 0 }])))
        expect(o).toContain('KEY(&x 1 &y 0)')
        expect(o).toContain('rect = <0 0 100 100>;')
    })
})

describe('nRF edge interrupts', () => {
    const masks = (controller: unknown, pins: string[], board: Record<string, unknown> = {}) => {
        const r = compile(
            pad(
                { controller, matrix: undefined, buttons: pins.map((pin, i) => ({ key: i + 2, pin })), ...board },
                pins.map((_, i) => ({ x: i + 2, y: 0 })),
            ),
        )
        return {
            warnings: r.diagnostics.map((d) => d.message).join(),
            masks: [...overlayOf(r).matchAll(/&(gpio\d) \{\n\tsense-edge-mask = <(0x[0-9a-f]+)>;/g)].map((m) => `${m[1]} ${m[2]}`),
        }
    }
    const p1 = (n: number, from = 0): string[] =>
        Array.from({ length: n }, (_, i) => `P1.${String(from + i).padStart(2, '0')}`)
    const CUSTOM = { custom: true, name: 'pad', soc: 'nrf52840' }

    it('masks the buttons past 8 pins, on each port, and not before', () => {
        expect(masks(CUSTOM, p1(8)).masks).toEqual([])
        expect(masks(CUSTOM, [...p1(8), 'P0.31']).masks).toEqual(['gpio0 0x80000000', 'gpio1 0xff'])
        expect(masks('nucleo_u5a5zj_q', ['PA0', 'PA1', 'PA2', 'PA3', 'PA4', 'PA5', 'PA6', 'PA7', 'PB0']).masks).toEqual([])
    })

    it('counts the buttons the devkit reads itself, a shared pin once', () => {
        expect(masks('nrf52840dk/nrf52840', p1(4)).masks).toEqual([])
        expect(masks('nrf52840dk/nrf52840', p1(5)).masks).toEqual(['gpio1 0x1f'])
        expect(masks('nrf52840dk/nrf52840', [...p1(4), 'P0.11']).masks).toEqual([])
    })

    it('counts an encoder only when it does not poll', () => {
        const enc = { a: 'P0.26', b: 'P0.27' }
        expect(masks(CUSTOM, p1(8), { encoders: [enc] }).masks).toEqual([])
        expect(masks(CUSTOM, p1(8), { encoders: [{ ...enc, idlePollTimeUs: 0 }] }).masks).toEqual([
            'gpio0 0xc000000',
            'gpio1 0xff',
        ])
    })

    it('has 4 channels for P0 of an nRF54L, 8 for P1 and P3', () => {
        const soc = { custom: true, name: 'pad', soc: 'nrf54l15' }
        const p0 = ['P0.00', 'P0.01', 'P0.02', 'P0.03', 'P0.04']
        expect(masks(soc, [...p1(8), ...p0.slice(1)]).masks).toEqual([])
        expect(masks(soc, [...p1(8), ...p0]).masks).toEqual(['gpio0 0x1f'])
    })

    it('warns when connector pins, which it cannot mask, are too many', () => {
        const pins = Array.from({ length: 9 }, (_, i) => `&pro_micro ${i} GPIO_ACTIVE_LOW`)
        const r = masks(CUSTOM, pins)
        expect(r.masks).toEqual([])
        expect(r.warnings).toMatch(/9 pins need an edge interrupt channel/)
    })
})

describe('board.sliders', () => {
    it('emits remappr,slider on its ADC channel', () => {
        const adc = { adc: 'adc', channel: 6, setup: { gain: 'ADC_GAIN_1_6', reference: 'ADC_REF_INTERNAL', inputPositive: 'NRF_SAADC_AIN6', resolution: 12 } }
        const r = compile(pad({ sliders: [{ adc, function: 'rgb-brightness', pollMs: 30 }] }))
        expect(errors(r)).toEqual([])
        const o = overlayOf(r)
        expect(o).toContain('compatible = "remappr,slider";')
        expect(o).toContain('io-channels = <&adc 6>;')
        expect(o).toContain('poll-ms = <30>;')
    })

    it('refuses a slider on the battery channel', () => {
        const adc = { adc: 'adc', channel: 2 }
        const r = compile(pad({ sliders: [{ adc }], battery: { adc } }))
        expect(errors(r).join()).toMatch(/read twice/)
    })
})

describe('board.sensor.cpi and qdec timings', () => {
    const sensor = { part: 'pixart,paw3395', bus: 'arduino_spi', motion: 'P1.10' }

    it('emits remappr,mouse from cpi', () => {
        const o = overlayOf(compile(pad({ sensor: { ...sensor, cpi: { native: 800, max: 26000 } } })))
        expect(o).toContain('compatible = "remappr,mouse";')
        expect(o).toContain('native-cpi = <800>;')
        expect(o).toContain('cpi-max = <26000>;')
    })

    it('a mouse without cpi is an error: no pointer otherwise', () => {
        const r = compile(pad({ sensor }, [], { node: { personality: 'mouse' } }))
        expect(errors(r).join()).toMatch(/needs board.sensor.cpi/)
    })

    it('writes the qdec timings from JSON; 0 idle poll leaves interrupts on', () => {
        const o = overlayOf(
            compile(pad({ encoders: [{ a: 'P1.04', b: 'P1.05', sampleTimeUs: 1000, idlePollTimeUs: 0 }] })),
        )
        expect(o).toContain('sample-time-us = <1000>;')
        expect(o).toContain('idle-timeout-ms = <200>;')
        expect(o).not.toContain('idle-poll-time-us')
    })
})

describe.skipIf(!TC)('input shields pass dtc and the binding check', () => {
    it('a board of buttons only', () => {
        const d = dtcCheck(TC!, overlayOf(compile(buttonsOnly(2))))
        expect(d.log).toBe('')
        expect(d.ok).toBe(true)
    })

    it('with buttons, a slider, an encoder and a mouse node', () => {
        const r = compile(
            pad(
                {
                    buttons: [{ key: 2, pin: 'P0.26' }],
                    sliders: [{ adc: { adc: 'adc', channel: 1 } }],
                    encoders: [{ a: 'P1.04', b: 'P1.05' }],
                    sensor: { part: 'pixart,paw3395', bus: 'arduino_spi', motion: 'P1.10', cpi: { native: 800 } },
                },
                [{ x: 0, y: 1, r: -10 }],
            ),
        )
        const d = dtcCheck(TC!, overlayOf(r))
        expect(d.log).toBe('')
        expect(d.ok).toBe(true)
    })
})
