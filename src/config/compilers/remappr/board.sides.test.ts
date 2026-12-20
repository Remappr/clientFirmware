// pattern-check: skip — test wiring: board-gen split boards (universal device
// model §3.6): one JSON, one shield per side, and the side map it implies.
import { describe, expect, it } from 'vitest'

import { LimitsFeature } from '../../../clients/remappr/protocol'
import type { CompileResult } from '../../compiler'
import { configRequiredFeatures } from '../../featureWarnings'
import { getCompiler, parseKeymap } from '../../index'
import { buildRemapprBlob } from './index'
import { DecodeCode, decodeRemapprBlob } from './decode'
import { dtcCheck, dtcToolchain } from './dtcHarness'

const TC = dtcToolchain()

type Json = Record<string, unknown>

/** A 2 + 3 key split: the left half on a U5A5, the right on an nRF52840 with
 *  an encoder; the left faces the right over usart2, the right's strap is low. */
function split(over: { keys?: Json[]; board?: Json; node?: Json } = {}): string {
    return JSON.stringify({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Split', target: 'zmk' },
        keyboard: {
            id: 'split',
            name: 'Split',
            keys: over.keys ?? [
                { x: 0, y: 0, side: 0 },
                { x: 1, y: 0, side: 0 },
                { x: 4, y: 0, side: 1 },
                { x: 5, y: 0, side: 1 },
                { x: 6, y: 0, side: 1 },
            ],
        },
        layers: [{ name: 'base', bindings: ['A', 'B', 'C', 'D', 'E'] }],
        ...(over.node ? { node: over.node } : {}),
        board: {
            matrix: { diode: 'row2col' },
            sides: [
                {
                    side: 0,
                    controller: 'nucleo_u5a5zj_q',
                    matrix: { diode: 'row2col', rows: ['PE11'], cols: ['PF15', 'PE13'] },
                    nodeBus: [{ uart: 'usart2', direction: 'downstream', sideStrap: 'PB2' }],
                },
                {
                    side: 1,
                    controller: 'nrf52840dk/nrf52840',
                    matrix: { diode: 'col2row', rows: ['P0.03'], cols: ['P1.01', 'P1.02', 'P1.03'] },
                    nodeBus: [
                        {
                            uart: 'uart1',
                            direction: 'upstream',
                            sideStrap: 'P1.04',
                            sideStrapActiveLow: true,
                        },
                    ],
                    encoders: [{ a: 'P1.05', b: 'P1.06' }],
                },
            ],
            ...over.board,
        },
    })
}

const compile = (json: string): CompileResult =>
    getCompiler('remappr-board').compile(parseKeymap(json))
const file = (r: CompileResult, path: string): string =>
    String(r.files.find((f) => f.filename === path)!.content)
const errors = (r: CompileResult): string[] =>
    r.diagnostics.filter((d) => d.level === 'error').map((d) => d.message)

describe('a split board (board.sides)', () => {
    const r = compile(split())
    const left = file(r, 'boards/shields/split_left/split_left.overlay')
    const right = file(r, 'boards/shields/split_right/split_right.overlay')

    it('builds one shield per side, named by side', () => {
        expect(errors(r)).toEqual([])
        expect(r.files.map((f) => f.filename)).toEqual([
            'boards/shields/split_left/split_left.overlay',
            'boards/shields/split_left/Kconfig.shield',
            'boards/shields/split_left/Kconfig.defconfig',
            'boards/shields/split_left/split_left.conf',
            'boards/shields/split_right/split_right.overlay',
            'boards/shields/split_right/Kconfig.shield',
            'boards/shields/split_right/Kconfig.defconfig',
            'boards/shields/split_right/split_right.conf',
            'build.json',
            'flashmap/nucleo_u5a5zj_q.overlay',
            'flashmap/nrf52840dk_store.overlay',
        ])
        expect(file(r, 'boards/shields/split_right/Kconfig.shield')).toContain('config SHIELD_SPLIT_RIGHT')
    })

    it("gives each half its own keys, bindings and pins, on the whole board's grid", () => {
        expect(left).toContain('rows = <2>;')
        expect(left).toMatch(/KEY\(&x 0 &y 0\)\s+KEY\(&x 1 &y 0\)/)
        expect(left).toContain('&gpioe 11')
        expect(left).not.toContain('&gpio1')
        expect(right).toContain('rows = <3>;')
        expect(right).toMatch(/KEY\(&x 4 &y 0\)\s+KEY\(&x 5 &y 0\)\s+KEY\(&x 6 &y 0\)/)
        expect(left).toMatch(/actions = <\s+&key 0x04 &key 0x05\s+>/)
        expect(right).toMatch(/actions = <\s+&key 0x06 &key 0x07 &key 0x08\s+>/)
        expect(right).toContain('gpio-qdec')
        expect(left).not.toContain('gpio-qdec')
    })

    it('emits each side strap with its polarity, and the role from the ports', () => {
        expect(left).toMatch(/side-gpios = <&gpiob 2 \(GPIO_ACTIVE_HIGH \| GPIO_PULL_DOWN\)>;/)
        expect(right).toMatch(/side-gpios = <&gpio1 4 \(GPIO_ACTIVE_LOW \| GPIO_PULL_UP\)>;/)
        expect(file(r, 'boards/shields/split_left/Kconfig.defconfig')).toContain('config REMAPPR_NODE_BUS_MAIN')
        expect(file(r, 'boards/shields/split_right/Kconfig.defconfig')).not.toContain(
            'REMAPPR_NODE_BUS_MAIN',
        )
    })

    it('writes board.usbSide as every port\'s usb-side, and nothing by default', () => {
        expect(left).not.toContain('usb-side')
        const u = compile(split({ board: { usbSide: 'right' } }))
        expect(errors(u)).toEqual([])
        for (const half of ['left', 'right'])
            expect(file(u, `boards/shields/split_${half}/split_${half}.overlay`)).toContain(
                'usb-side = "right";',
            )
    })

    it('builds side numbering into both halves, and not into a one-piece board', () => {
        for (const half of ['left', 'right'])
            expect(file(r, `boards/shields/split_${half}/Kconfig.defconfig`)).toMatch(
                /config REMAPPR_NODE_BUS_POSITION_FWD\n\tdefault y/,
            )
        const json = JSON.parse(split())
        const { sides, ...shared } = json.board
        json.board = { ...shared, ...sides[0], side: undefined }
        json.keyboard.keys = [{ x: 0, y: 0 }, { x: 1, y: 0 }]
        json.layers[0].bindings = ['A', 'B']
        const one = compile(JSON.stringify(json))
        expect(errors(one)).toEqual([])
        expect(file(one, 'boards/shields/split/Kconfig.defconfig')).not.toContain('POSITION_FWD')
    })

    it.skipIf(!TC)('and both halves pass dtc', () => {
        for (const o of [left, right]) {
            const d = dtcCheck(TC!, o)
            expect(d.log).toBe('')
            expect(d.ok).toBe(true)
        }
    })
})

describe('board.sides refuses what the firmware cannot build', () => {
    it('a part tagged with a side, before its schema drops the tag', () => {
        expect(() => compile(split({ board: { buttons: [{ key: 4, pin: 'PC13', side: 1 }] } }))).toThrow(
            /list it under board.sides/,
        )
        const json = JSON.parse(split())
        json.board.sides[1].encoders[0].side = 'right'
        expect(() => compile(JSON.stringify(json))).toThrow(/list it under board.sides/)
    })

    it('keys not grouped by side, or on no listed side', () => {
        const mixed = split({
            keys: [
                { x: 0, y: 0, side: 0 },
                { x: 4, y: 0, side: 1 },
                { x: 1, y: 0, side: 0 },
                { x: 5, y: 0, side: 1 },
                { x: 6, y: 0, side: 2 },
            ],
        })
        const e = errors(compile(mixed))
        expect(e.some((m) => /grouped by side/.test(m))).toBe(true)
        expect(e.some((m) => /key 4 is on no side/.test(m))).toBe(true)
    })

    it('a side listed twice', () => {
        const json = JSON.parse(split())
        json.board.sides[1].side = 0
        expect(errors(compile(JSON.stringify(json))).some((e) => /listed twice/.test(e))).toBe(true)
    })
})

describe("a side's buttons", () => {
    /** The right half's last key is a button instead of a matrix key. */
    const withButton = (key: number): string => {
        const json = JSON.parse(split())
        json.board.sides[1].matrix.cols = ['P1.01', 'P1.02']
        json.board.sides[1].buttons = [{ key, pin: 'P1.07' }]
        return JSON.stringify(json)
    }

    it('name their key by whole-board index and land on their half', () => {
        const r = compile(withButton(4))
        expect(errors(r)).toEqual([])
        const right = file(r, 'boards/shields/split_right/split_right.overlay')
        expect(right).toContain('&gpio1 7')
        expect(file(r, 'boards/shields/split_left/split_left.overlay')).not.toContain('&gpio1 7')
    })

    it('refuse a key of the other half', () => {
        expect(errors(compile(withButton(1))).some((e) => /not on side 1/.test(e))).toBe(true)
    })
})

describe('the side map a split board implies (TBL_CLUSTER v2)', () => {
    const sidesOf = (json: string) => {
        const { blob, diagnostics } = buildRemapprBlob(parseKeymap(json), { configVersion: 1 })
        const { code, config } = decodeRemapprBlob(blob)
        expect(code).toBe(DecodeCode.OK)
        return { sides: config?.node?.clusterSides, diagnostics }
    }

    it('derives each side from its keys, encoders and sliders', () => {
        expect(sidesOf(split()).sides).toEqual([
            { side: 0, rows: 1, cols: 2 },
            { side: 1, rows: 1, cols: 3, encoders: 1 },
        ])
        expect(configRequiredFeatures(parseKeymap(split())) & LimitsFeature.tblClusterV2).toBeTruthy()
    })

    it('keeps a written map, and warns when it disagrees', () => {
        const written = [
            { side: 0, rows: 1, cols: 2 },
            { side: 1, rows: 1, cols: 4 },
        ]
        const { sides, diagnostics } = sidesOf(split({ node: { clusterSides: written } }))
        expect(sides).toEqual(written)
        expect(diagnostics.some((d) => d.level === 'warn' && /disagrees/.test(d.message))).toBe(true)
    })
})

/** A 2 + 2 same-image split (§5.2, D7 part 4): one U5A5 board for both halves,
 *  a side strap on the one cluster port, the slider on the left half only. */
function sameImage(over: { keys?: Json[]; board?: Json; node?: Json } = {}): string {
    return JSON.stringify({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Same', target: 'zmk' },
        keyboard: {
            id: 'same',
            name: 'Same',
            keys: over.keys ?? [
                { x: 0, y: 0, side: 0 },
                { x: 1, y: 0, side: 0 },
                { x: 4, y: 0, side: 1 },
                { x: 5, y: 0, side: 1 },
            ],
        },
        layers: [{ name: 'base', bindings: ['A', 'B', 'C', 'D'] }],
        ...(over.node ? { node: over.node } : {}),
        board: {
            controller: 'nucleo_u5a5zj_q',
            matrix: { diode: 'row2col', rows: ['PE11'], cols: ['PF15', 'PE13'] },
            clusterPorts: [{ uart: 'usart2', sideStrap: 'PB2' }],
            usbSide: 'right',
            sliders: [{ adc: { adc: 'adc1', channel: 1 }, side: 'left' }],
            ...over.board,
        },
    })
}

describe('a same-image split (keys with a side, no board.sides)', () => {
    const r = compile(sameImage())
    const o = file(r, 'boards/shields/same/same.overlay')
    const kc = file(r, 'boards/shields/same/Kconfig.defconfig')

    it('builds one shield of one half, numbered by side', () => {
        expect(errors(r)).toEqual([])
        expect(r.files.map((f) => f.filename)).toEqual([
            'boards/shields/same/same.overlay',
            'boards/shields/same/Kconfig.shield',
            'boards/shields/same/Kconfig.defconfig',
            'boards/shields/same/same.conf',
            'build.json',
            'flashmap/nucleo_u5a5zj_q.overlay',
        ])
        expect(o).toMatch(/KEY\(&x 0 &y 0\)\s+KEY\(&x 1 &y 0\)/)
        expect(o).not.toContain('&x 4')
        expect(kc).toMatch(/config REMAPPR_NODE_BUS_POSITION_FWD\n\tdefault y/)
        expect(kc).not.toContain('REMAPPR_KB_CLUSTER_SIDES')
    })

    it('links over one auto cluster port with the strap and the USB side, and no fixed role', () => {
        expect(o).toContain('compatible = "remappr,cluster-port";')
        expect(o).toContain('transport = "uart";')
        expect(o).toContain('bus = <&usart2>;')
        expect(o).toContain('direction = "auto";')
        expect(o).toMatch(/side-gpios = <&gpiob 2 \(GPIO_ACTIVE_HIGH \| GPIO_PULL_DOWN\)>;/)
        expect(o).toContain('usb-side = "right";')
        expect(o).not.toContain('remappr,node-bus-port')
        expect(kc).toMatch(/config REMAPPR_NODE_BUS\n\tdefault y/)
        expect(kc).not.toContain('REMAPPR_NODE_BUS_MAIN')
    })

    it('holds a side-tagged part back on the other half', () => {
        expect(o).toContain('&slider_0 {\n\tzephyr,deferred-init;\n};')
        expect(o).toContain('compatible = "remappr,side-parts";')
        expect(o).toContain('left = <&slider_0>;')
        expect(o).not.toMatch(/\bright = </)
    })

    it('writes the side count past two', () => {
        const keys = [0, 1, 2].flatMap((side) => [
            { x: side * 4, y: 0, side },
            { x: side * 4 + 1, y: 0, side },
        ])
        const three = compile(
            sameImage({ keys }).replace('"bindings":["A","B","C","D"]', '"bindings":["A","B","C","D","E","F"]'),
        )
        expect(errors(three)).toEqual([])
        expect(file(three, 'boards/shields/same/Kconfig.defconfig')).toMatch(
            /config REMAPPR_KB_CLUSTER_SIDES\n\tdefault 3/,
        )
    })

    it.skipIf(!TC)('and passes dtc', () => {
        const d = dtcCheck(TC!, o)
        expect(d.log).toBe('')
        expect(d.ok).toBe(true)
    })
})

/** The same split over a BLE peer link (§8.5) on nRF52840 halves. */
const blePeer = (controller = 'nrf52840dk/nrf52840'): string =>
    sameImage({
        board: {
            controller,
            matrix: { diode: 'row2col', rows: ['P0.3'], cols: ['P0.4', 'P0.28'] },
            clusterPorts: [{ transport: 'ble-peer', sideStrap: 'P0.11', label: 'peer' }],
            sliders: undefined,
        },
    })

describe('a same-image split over a BLE peer link', () => {
    const r = compile(blePeer())
    const o = file(r, 'boards/shields/same/same.overlay')
    const kc = file(r, 'boards/shields/same/Kconfig.defconfig')

    it('emits a ble-peer cluster port with no bus, the strap and the USB side', () => {
        expect(errors(r)).toEqual([])
        expect(o).toContain('compatible = "remappr,cluster-port";')
        expect(o).toContain('transport = "ble-peer";')
        expect(o).toContain('direction = "auto";')
        expect(o).toMatch(/side-gpios = <&gpio0 11 /)
        expect(o).toContain('usb-side = "right";')
        expect(o).toContain('label = "peer";')
        expect(o).not.toMatch(/bus = </)
    })

    it('takes Bluetooth and the BLE peer from the firmware\'s snippets, not from Kconfig here', () => {
        expect(kc).not.toMatch(/config BT\b|REMAPPR_CLUSTER_PEER_LINK/)
        expect(JSON.parse(file(r, 'build.json')).images[0].snippets).toEqual(['remappr-ble', 'remappr-ble-peer'])
    })

    it('is refused on a half that is not a single-chip nRF', () => {
        expect(errors(compile(blePeer('nucleo_u5a5zj_q'))).some((e) => /single-chip nRF/.test(e))).toBe(true)
    })
})

describe('a same-image split over an ESB peer link (§8.4)', () => {
    const r = compile(blePeer().replace('"transport":"ble-peer"', '"transport":"esb-peer"'))

    it('emits an esb-peer cluster port and takes the on-chip radio and the ESB peer snippets', () => {
        expect(errors(r)).toEqual([])
        expect(file(r, 'boards/shields/same/same.overlay')).toContain('transport = "esb-peer";')
        expect(JSON.parse(file(r, 'build.json')).images[0].snippets).toEqual(['remappr-radio-local', 'remappr-esb-peer'])
    })
})

describe('a same-image split refuses', () => {
    const has = (json: string, re: RegExp): boolean => errors(compile(json)).some((e) => re.test(e))

    it('sides of different sizes', () => {
        const keys = [
            { x: 0, y: 0, side: 0 },
            { x: 1, y: 0, side: 0 },
            { x: 4, y: 0, side: 1 },
        ]
        const three = sameImage({ keys }).replace('"bindings":["A","B","C","D"]', '"bindings":["A","B","C"]')
        expect(has(three, /the same keys/)).toBe(true)
    })

    it('a fixed role, and a node-bus port', () => {
        expect(has(sameImage({ node: { role: 'coordinator' } }), /elects its coordinator/)).toBe(true)
        expect(has(sameImage({ board: { nodeBus: [{ uart: 'usart3' }] } }), /use board.clusterPorts/)).toBe(true)
    })

    it('a side on a part the firmware cannot start late', () => {
        expect(() =>
            compile(sameImage({ board: { haptic: { pwm: 'pwm1', channel: 1, periodNs: 1000, side: 'left' } } })),
        ).toThrow(/board.haptic cannot be/)
    })

    it('a part side or a cluster port on a one-piece board', () => {
        const keys = [
            { x: 0, y: 0 },
            { x: 1, y: 0 },
        ]
        const one = sameImage({ keys }).replace('"bindings":["A","B","C","D"]', '"bindings":["A","B"]')
        expect(has(one, /is for a same-image split/)).toBe(true)
        expect(has(one, /same-image split's link/)).toBe(true)
    })
})
