// pattern-check: skip — test wiring: board-gen's derived build gates and capacities.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getCompiler, parseKeymap } from '../../index'
import type { ConfigKeymap } from '../../types'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const golden = (name: string): ConfigKeymap => parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const compile = (c: ConfigKeymap) => getCompiler('remappr-board').compile(c)
const conf = (c: ConfigKeymap): string => String(compile(c).files.find((f) => f.filename.endsWith('.conf'))?.content ?? '')
const snippets = (c: ConfigKeymap): string[] =>
    JSON.parse(String(compile(c).files.find((f) => f.filename === 'build.json')!.content)).images[0].snippets
const errors = (c: ConfigKeymap) => compile(c).diagnostics.filter((d) => d.level === 'error').map((d) => d.message)

/** A config edited as v1 JSON (the parser fills the defaults back in). */
const edit = (name: string, f: (raw: Record<string, any>) => void): ConfigKeymap => {
    const raw = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'))
    f(raw)
    return parseKeymap(JSON.stringify(raw))
}

describe('derived build gates (device JSON v2 phase 2)', () => {
    it('writes nothing for a config the default image already runs', () => {
        expect(conf(golden('promicro_uf2'))).not.toContain('derived by board-gen')
        expect(conf(golden('pointer'))).not.toContain('derived by board-gen')
    })

    it('turns on the USB mouse interface when a keyboard keymap drives the pointer', () => {
        expect(snippets(golden('promicro_uf2'))).not.toContain('remappr-hid-mouse')
        const c = edit('promicro_uf2', (r) => (r.layers[0].bindings[1] = { type: 'mouse_key', button: 'left' }))
        expect(errors(c)).toEqual([])
        expect(snippets(c)).toContain('remappr-hid-mouse')
    })

    it('turns it on when board.usb.interfaces names it, and refuses a pointer keymap that leaves it out', () => {
        const on = edit('promicro_uf2', (r) => (r.board.usb = { interfaces: ['keyboard', 'mouse', 'control'] }))
        expect(snippets(on)).toContain('remappr-hid-mouse')
        const off = edit('promicro_uf2', (r) => {
            r.board.usb = { interfaces: ['keyboard', 'control'] }
            r.layers[0].bindings[1] = { type: 'mouse_key', button: 'left' }
        })
        expect(errors(off).join('\n')).toMatch(/leaves out "mouse"/)
    })

    it('turns on the rule tables, behaviors and pools a mouse keymap uses past the standard engine', () => {
        const c = edit('pointer', (r) => {
            r.tapDances = [{ id: 'td', taps: [{ count: 1, action: 'A' }, { count: 2, action: 'B' }] }]
            r.layers[0].bindings[0] = { type: 'tap_dance', ref: 'td' }
            r.combos = Array.from({ length: 10 }, (_, i) => ({ name: `c${i}`, keys: [0, 1], action: 'C', layers: [] }))
            r.layers.push(...['l1', 'l2', 'l3', 'l4', 'l5'].map((name) => ({ name, bindings: ['A', 'B'] })))
        })
        const text = conf(c)
        expect(text).toContain('CONFIG_REMAPPR_BH_MULTITAP=y')
        expect(text).toContain('CONFIG_REMAPPR_BEHAVIOR_COMBOS=y')
        expect(text).toContain('CONFIG_REMAPPR_NODE_ENGINE_CFG_COMBOS=10')
        expect(text).toContain('CONFIG_REMAPPR_NODE_ENGINE_LAYERS=6')
        expect(text).not.toContain('REMAPPR_KB_CFG')
        expect(text).not.toContain('CONFIG_REMAPPR_BH_KEY=')
    })

    it('turns on the autocorrect matcher when the config has a dictionary', () => {
        const c = edit('promicro_uf2', (r) => (r.autocorrect = { entries: [{ typo: 'teh', correction: 'the' }] }))
        expect(conf(c)).toContain('CONFIG_REMAPPR_AUTOCORRECT=y')
    })
})

describe('board build settings (device JSON v2 phase 2)', () => {
    it('writes radio tuning on the images that build it, and refuses it elsewhere', () => {
        const c = edit('promicro_uf2', (r) => {
            r.communication = { wireless: { protocols: ['esb', 'ble'] } }
            r.board.radio = { txPowerDbm: 4, autoPair: false }
            r.board.ble = { appearance: 'keyboard', hosts: 3 }
            r.board.usb = { maxPowerMa: 100 }
        })
        expect(errors(c)).toEqual([])
        const text = conf(c)
        for (const line of [
            'CONFIG_REMAPPR_ESB_TX_POWER_DBM=4',
            'CONFIG_REMAPPR_RADIO_AUTOPAIR=n',
            'CONFIG_BT_DEVICE_APPEARANCE=961',
            'CONFIG_REMAPPR_PROFILE_SLOT_COUNT=3',
            'CONFIG_REMAPPR_USBD_MAX_POWER=50',
        ])
            expect(text).toContain(line)
        const wrong = edit('promicro_uf2', (r) => (r.board = { ...r.board, radio: { rateCapHz: 1000, gamepad: true }, ble: { hosts: 2 } }))
        expect(errors(wrong).join('\n')).toMatch(/rateCapHz is a mouse's[\s\S]*gamepad is a dongle's[\s\S]*board\.ble needs "ble"/)
    })

    it('writes safe-mode timing on a node with a safe-boot button only', () => {
        const ok = edit('remappr_bench14', (r) => (r.board.update = { ...r.board.update, safeMode: { threshold: 5, markGoodMs: 10000 } }))
        expect(conf(ok)).toContain('CONFIG_REMAPPR_SAFE_MODE_THRESHOLD=5\nCONFIG_REMAPPR_SAFE_MODE_MARK_GOOD_MS=10000')
        const mouse = edit('pointer', (r) => Object.assign(r.board, { safeBoot: 'button3', update: { safeMode: { threshold: 5 } } }))
        expect(errors(mouse)).toEqual([])
        expect(conf(mouse)).toContain('CONFIG_REMAPPR_SAFE_MODE_THRESHOLD=5')
        const no = edit('promicro_uf2', (r) => (r.board.update = { safeMode: { threshold: 5 } }))
        expect(errors(no).join()).toMatch(/safe-boot button/)
    })

    it('builds node.security in, and refuses what the firmware cannot do yet', () => {
        const c = edit('split_u5', (r) => {
            r.node = { ...r.node, security: { hostAuth: true, clusterId: 7, clusterIdLock: true } }
        })
        expect(errors(c)).toEqual([])
        expect(conf(c)).toContain('CONFIG_REMAPPR_CONTROL_AUTH_SVC=y\nCONFIG_REMAPPR_CLUSTER_ID=0x7\nCONFIG_REMAPPR_CLUSTER_ID_LOCK=y')
        const device = edit('promicro_uf2', (r) => (r.node = { ...r.node, security: { clusterKey: 'device' } }))
        expect(errors(device).join()).toMatch(/clusterKey "device" signs the failover election/)
        const elect = (key: 'device' | 'off' | 'app' | undefined) =>
            edit('split_u5', (r) => {
                r.communication = { nodeBus: { role: 'main', transport: 'usart', bus: 'uart1', failover: 'election' } }
                r.node = { ...r.node, security: key ? { clusterKey: key } : {} }
            })
        expect(errors(elect('device'))).toEqual([])
        expect(conf(elect('device'))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_DEVICE=y')
        expect(conf(elect('device'))).not.toContain('CLUSTER_KEY_APP')
        // App mode (the default) with an election: the app's key, handed on.
        expect(conf(elect('app'))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_APP=y')
        expect(conf(elect(undefined))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_APP=y')
        expect(conf(elect('off'))).not.toContain('CLUSTER_KEY')
        const off = compile(elect('off')).diagnostics
        expect(off.filter((d) => d.level === 'error')).toEqual([])
        expect(off.some((d) => d.level === 'warn' && /not signed/.test(d.message))).toBe(true)
        const lone = edit('promicro_uf2', (r) => (r.node = { ...r.node, security: { clusterId: 7 } }))
        expect(errors(lone).join()).toMatch(/cluster member/)
    })
})

describe('features the image cannot run', () => {
    type Raw = Record<string, any>
    const KNOB = [{ a: 'P1.10', b: 'P1.11' }]
    const SLIDER = [{ adc: { adc: 'adc', channel: 3 } }]
    const HAPTIC = { pwm: 'pwm0', channel: 0, periodNs: 20000000 }
    const SENSOR = { part: 'pixart,paw3395', bus: 'spi1', motion: 'P1.12', cpi: { native: 800 } }
    const MATRIX = { diode: 'col2row', rows: ['P0.03'], cols: ['P1.13', 'P1.14'] }
    const STRIP = { ws2812: { spi: 'spi3', dataPin: 'P1.13', chainLength: 2 } }
    const SCREEN = [
        {
            id: 'd', kind: 'display', name: 'Screen', x: 3, y: 0, w: 3, h: 1.5,
            display: { chip: 'SSD1306', bus: 'i2c', width: 128, height: 32, address: 0x3c },
        },
    ]
    const BUS = [{ uart: 'uart1' }]
    const LIGHT_KEY = { type: 'lighting', target: 'underglow', action: 'toggle' }
    const knobBinding = (cw: unknown) => (r: Raw) => {
        r.keyboard.encoders = [{ x: 0, y: 0 }]
        r.layers[0].encoders = [{ cw, ccw: cw }]
    }
    const sliderBinding = (r: Raw) => {
        r.keyboard.sliders = [{ x: 0, y: 0 }]
        r.layers[0].sliders = [{ map: 'keys', up: 'A', down: 'B' }]
    }
    const inputs = (r: Raw) => {
        knobBinding('A')(r)
        sliderBinding(r)
        Object.assign(r.board, { encoders: KNOB, sliders: SLIDER })
    }
    const board = (b: Raw) => (r: Raw) => void Object.assign(r.board, b)
    const lighting = (l: Raw) => (r: Raw) => void (r.keyboard.lighting = l)
    const KB = 'promicro_uf2'
    const MOUSE = 'pointer'
    const JOY = 'joystick_nrf'

    it.each<[string, string, string, (r: Raw) => void]>([
        ['binding of an encoder it does not have', MOUSE, 'layers.0.encoders.0', knobBinding('A')],
        ['unbound slot of an encoder it does not have', MOUSE, 'layers.0.encoders.0', knobBinding({ type: 'transparent' })],
        ['binding of an encoder it does not have', JOY, 'layers.0.encoders.0', knobBinding('A')],
        ['binding of a second encoder', JOY, 'layers.0.encoders.1', (r) => {
            knobBinding('A')(r)
            r.keyboard.encoders.push({ x: 1, y: 0 })
            r.layers[0].encoders.push({ cw: 'B', ccw: 'B' })
            r.board.encoders = KNOB
        }],
        ['pointer sensor', KB, 'board.sensor', board({ sensor: SENSOR })],
        ['pointer sensor', JOY, 'board.sensor', board({ sensor: SENSOR })],
        ['binding of a slider it does not have', MOUSE, 'layers.0.sliders.0', sliderBinding],
        ['binding of a slider it does not have', JOY, 'layers.0.sliders.0', sliderBinding],
        ['key matrix', JOY, 'board.matrix.rows', board({ matrix: MATRIX })],
        ['key matrix', MOUSE, 'board.matrix.rows', board({ matrix: MATRIX })],
    ])('refuses: %s on %s', (_, name, path, f) => {
        const c = edit(name, f)
        const found = compile(c).diagnostics.filter((d) => d.level === 'error' && d.path.join('.') === path)
        expect(found).toHaveLength(1)
        expect(found[0]!.message).toContain(`(${path}) does not work on this ${c.node?.personality} node: `)
    })

    it.each<[string, string, (r: Raw) => void]>([
        ['a wheel on a mouse', MOUSE, board({ encoders: KNOB })],
        ['an unbound encoder slot on a mouse with that wheel', MOUSE, (r) => {
            knobBinding({ type: 'transparent' })(r)
            r.board.encoders = KNOB
        }],
        ['an encoder and a slider with bindings on a mouse', MOUSE, inputs],
        ['an encoder and a slider with bindings on a joystick', JOY, inputs],
        ['an encoder and a slider with no bindings on a joystick', JOY, board({ encoders: KNOB, sliders: SLIDER })],
        ['LEDs, their settings and a lighting key on a mouse', MOUSE, (r) => {
            r.keyboard.hardware = STRIP
            lighting({ underglow: { effect: 'solid' } })(r)
            r.layers[0].rgb = { 0: '#ff0000' }
            r.layers[0].bindings[1] = LIGHT_KEY
        }],
        ['per-key colors and a lighting key in a combo on a joystick', JOY, (r) => {
            lighting({ perKey: { 0: '#ff0000' } })(r)
            r.combos = [{ name: 'c', keys: [0, 1], action: LIGHT_KEY }]
        }],
        ['a haptic with no node bus', KB, board({ haptic: HAPTIC })],
        ['a haptic over a node bus', KB, board({ haptic: HAPTIC, nodeBus: BUS })],
        ['a haptic on a mouse', MOUSE, board({ haptic: HAPTIC })],
        ['a haptic on a joystick', JOY, board({ haptic: HAPTIC })],
        ['a screen with no node bus', KB, (r) => (r.keyboard.parts = SCREEN)],
        ['a screen beside a node bus', KB, (r) => ((r.keyboard.parts = SCREEN), (r.board.nodeBus = BUS))],
        ['a screen on a mouse', MOUSE, (r) => (r.keyboard.parts = SCREEN)],
        ['encoders, sliders and lighting on a keyboard', KB, (r) => {
            Object.assign(r.board, { encoders: KNOB, sliders: SLIDER })
            r.keyboard.lighting = { underglow: { effect: 'solid' } }
            r.layers[0].bindings[1] = LIGHT_KEY
        }],
    ])('keeps building: %s', (_, name, f) => {
        expect(errors(edit(name, f)).filter((m) => m.includes('does not work on'))).toEqual([])
    })
})
