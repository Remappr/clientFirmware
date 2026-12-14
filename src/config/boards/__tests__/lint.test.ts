// pattern-check: skip — tests for the shared hardware linter (boards plan §4.6).
import { describe, expect, it } from 'vitest'

import type { ConfigKeymap } from '../../types'
import { lintDeviceHardware } from '../lint'
import type { ControllerEntry, SocEntry, SocFamily } from '../types'

const dev = (over: Record<string, unknown> = {}): ConfigKeymap =>
    ({
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'T', target: null },
        keyboard: { keys: [] },
        layers: [],
        ...over,
    }) as unknown as ConfigKeymap
const msgs = (c: ConfigKeymap, o?: Parameters<typeof lintDeviceHardware>[1]) => lintDeviceHardware(c, o).map((d) => d.message)

const u575 = { schema: 1, id: 'stm32u575', family: 'stm32u5', usb: { endpoints: { in: 5, out: 5 } } } as SocEntry
const six = ['keyboard', 'consumer', 'mouse', 'nkro', 'control', 'vendor']

describe('lintDeviceHardware', () => {
    it('is quiet for a clean device', () => {
        const c = dev({ board: { matrix: { rows: ['PA0', 'PA1'], cols: ['PB0'] }, encoders: [{ a: 'PC0', b: 'PC1' }] } })
        expect(lintDeviceHardware(c)).toEqual([])
    })

    it('finds a pin used in two places, across kinds, however it is spelled', () => {
        const c = dev({
            board: {
                matrix: { rows: ['PA0'], cols: ['pa0'] },
                encoders: [{ a: '&gpio0 4 GPIO_ACTIVE_LOW', b: 'PC1' }],
                buttons: [{ key: 1, pin: '&gpio0 4' }],
                statusLeds: [{ function: 'link', pin: 'PC1' }],
                sensor: { part: 'x', bus: 'spi', motion: 'PD0', cs: 'PD0' },
            },
        })
        const d = lintDeviceHardware(c)
        expect(d.map((x) => x.path.join('.'))).toEqual([
            'board.matrix.cols.0',
            'board.sensor.motion',
            'board.buttons.0.pin',
            'board.statusLeds.0.pin',
        ])
        expect(d[0].level).toBe('error')
        expect(d[0].message).toContain('matrix row 0 and matrix column 0')
    })

    it('resolves labels from the controller and the board', () => {
        const ctl = { schema: 1, id: 'c', name: 'c', soc: 's', target: 't', pins: { labels: { D2: '&gpio0 2' } } } as ControllerEntry
        const c = dev({ board: { pinMap: { LED: '&gpio0 2' }, matrix: { rows: ['D2'], cols: ['LED'] } } })
        expect(msgs(c, { controller: ctl })).toHaveLength(1)
        expect(msgs(c)).toHaveLength(0)
    })

    it('lets the two halves of a split use the same pin', () => {
        const c = dev({
            board: {
                encoders: [
                    { a: 'PA0', b: 'PA1', side: 'left' },
                    { a: 'PA0', b: 'PA1', side: 'right' },
                ],
                sides: [
                    { side: 0, buttons: [{ key: 0, pin: 'PB0' }] },
                    { side: 1, buttons: [{ key: 0, pin: 'PB0' }] },
                ],
            },
        })
        expect(lintDeviceHardware(c)).toEqual([])
        c.board!.encoders![1].side = 'left'
        expect(msgs(c)).toHaveLength(2)
    })

    it('flags a controller reserved pin unless the board allows it', () => {
        const ctl = { schema: 1, id: 'c', name: 'c', soc: 's', target: 't', reservedPins: [{ pin: 'PA13', use: 'swd' }] } as ControllerEntry
        const c = dev({ board: { matrix: { rows: ['PA13'], cols: ['PA0'] } } })
        const d = lintDeviceHardware(c, { controller: ctl })
        expect(d).toHaveLength(1)
        expect(d[0].message).toContain('reserved on this controller for swd')
        c.board!.allowReservedPins = ['PA13']
        expect(lintDeviceHardware(c, { controller: ctl })).toEqual([])
    })

    it('fails six HID interfaces on the U575 and passes five', () => {
        const c = dev({ board: { usb: { interfaces: six } } })
        expect(msgs(c, { soc: u575 }).join()).toContain('need 6 IN and 6 OUT endpoints; stm32u575 has 5 IN and 5 OUT')
        c.board!.usb = { interfaces: six.slice(1).concat() }
        expect(lintDeviceHardware(c, { soc: u575 })).toEqual([])
        c.board!.usb = { interfaces: [...six.slice(0, 5), { name: 'vendor', enabled: false }] }
        expect(lintDeviceHardware(c, { soc: u575 })).toEqual([])
        expect(lintDeviceHardware(dev({ board: { usb: { interfaces: six } } }))).toEqual([])
    })

    it('needs a pointer or gamepad interface on a mouse or joystick', () => {
        const kbd = { usb: { interfaces: ['keyboard', 'control'] } }
        expect(msgs(dev({ node: { personality: 'mouse' }, board: kbd }))[0]).toContain('no pointer USB interface')
        expect(msgs(dev({ node: { personality: 'joystick' }, board: kbd }))[0]).toContain('no gamepad USB interface')
        expect(lintDeviceHardware(dev({ node: { personality: 'mouse' }, board: { usb: { interfaces: ['control', 'hid_mouse'] } } }))).toEqual([])
        expect(lintDeviceHardware(dev({ node: { personality: 'keyboard' }, board: kbd }))).toEqual([])
    })

    it('checks the link transports of communication and split', () => {
        const comm = (c: object) => dev({ communication: c })
        expect(lintDeviceHardware(comm({ nodeBus: { role: 'main', transport: 'usart', bus: 'usart2' } }))).toEqual([])
        expect(msgs(comm({ nodeBus: { role: 'main', bus: 'usart2' } }))[0]).toContain('names no transport')
        expect(msgs(comm({ nodeBus: { role: 'main', transport: 'can' } }))[0]).toContain('"can" is unknown')
        expect(msgs(comm({ nodeBus: { role: 'main', transport: 'usart' } }))[0]).toContain('names no bus')
        expect(msgs(comm({ nodeBus: { role: 'boss', transport: 'esb' } }))[0]).toContain('"main" or "follower"')
        const spi = lintDeviceHardware(comm({ nodeBus: { role: 'follower', transport: 'spi', bus: 'spi1' } }))
        expect(spi).toMatchObject([{ level: 'warn' }])
        const nrf52 = { schema: 1, id: 'nrf52', vendor: 'nordic', hasUsart: false } as SocFamily
        expect(lintDeviceHardware(comm({ nodeBus: { role: 'main', transport: 'usart', bus: 'u' } }), { family: nrf52 })[0]).toMatchObject({ level: 'warn' })
        expect(msgs(dev({ split: { link: 'wifi' } }))[0]).toContain('"wifi" is unknown')
        expect(lintDeviceHardware(dev({ split: { link: 'esb' } }))).toEqual([])
        expect(msgs(comm({ wireless: { protocols: ['esb', 'lora'], coproc: { controller: 'x', bus: 'spi1', cs: 'PA4' } } })).join('|')).toMatch(
            /"lora".*\|.*its irq/,
        )
    })

    it('counts the coprocessor pins with the rest', () => {
        const c = dev({
            board: { matrix: { rows: ['PA4'], cols: ['PA6'] } },
            communication: { wireless: { coproc: { controller: 'x', bus: 'spi1', cs: 'PA4', irq: 'PA5' } } },
        })
        expect(msgs(c)).toHaveLength(1)
    })
})
