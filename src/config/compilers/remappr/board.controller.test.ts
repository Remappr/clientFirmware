// pattern-check: skip — tests for the controller facts, USB budget, communication and the catalog lookups (boards plan steps 5, 6).
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getBuiltinCatalog, getCompiler, parseKeymap, resolveCatalogController } from '../../index'
import type { ConfigKeymap } from '../../types'
import { PRESET_HID_HEADERS } from './boardController'
import { dtcCheck, dtcToolchain } from './dtcHarness'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const golden = (name: string): ConfigKeymap => parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const clone = (c: ConfigKeymap): ConfigKeymap => structuredClone(c)
const compile = (c: ConfigKeymap) => getCompiler('remappr-board').compile(c)
const overlay = (c: ConfigKeymap): string => String(compile(c).files.find((f) => f.filename.endsWith('.overlay'))?.content)
const diags = (c: ConfigKeymap, level: 'error' | 'warn') =>
    compile(c).diagnostics.filter((d) => d.level === level).map((d) => d.message)
const images = (c: ConfigKeymap) =>
    JSON.parse(String(compile(c).files.find((f) => f.filename === 'build.json')?.content)).images
const TC = dtcToolchain()

describe('catalog controllers', () => {
    const cat = getBuiltinCatalog()

    it('resolves a bare id, a full target and a variant target', () => {
        expect(resolveCatalogController(cat, 'promicro_nrf52840')?.target).toBe('promicro_nrf52840/nrf52840/uf2')
        expect(resolveCatalogController(cat, 'promicro_nrf52840/nrf52840/uf2')?.data.id).toBe('promicro_nrf52840')
        expect(resolveCatalogController(cat, 'nrf52840dongle/nrf52840')?.data.id).toBe('nrf52840dongle')
        expect(resolveCatalogController(cat, 'nucleo_u5a5zj_q')?.soc?.usb?.speed).toBe('high')
        const swd = resolveCatalogController(cat, 'promicro_nrf52840/nrf52840')!
        expect([swd.target, swd.data.update?.bootloader]).toEqual(['promicro_nrf52840/nrf52840', 'none'])
        expect(resolveCatalogController(cat, 'no_such_board')).toBeUndefined()
    })

    it('builds a bare catalog id for its Zephyr target, with its bootloader', () => {
        const c = clone(golden('promicro_uf2'))
        c.board = { ...c.board, controller: 'promicro_nrf52840' }
        expect(images(c)[0].board).toBe('promicro_nrf52840/nrf52840/uf2')
        expect(overlay(c)).toContain('routes = <&adafruit_nrf52>;')
        // The SWD variant has no bootloader: no route, MCUboot as the firmware likes.
        c.board.controller = 'promicro_nrf52840/nrf52840'
        expect(overlay(c)).not.toContain('fw-update')
    })

    it('resolves header labels from the controller\'s pins', () => {
        const c = clone(golden('promicro_uf2'))
        c.board = { ...c.board, matrix: { ...c.board?.matrix, rows: ['D4'], cols: ['5'] } }
        const o = overlay(c)
        expect(o).toContain('<&gpio0 22 ') // D4 = P0.22
        expect(o).toContain('<&gpio0 24 ') // 5 = P0.24
    })
})

describe('controller facts', () => {
    it('writes none the board overrides', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = {
            ...c.board,
            safeBoot: false,
            watchdog: false,
            usb: { maximumSpeed: 'high' },
            statusLeds: [{ function: 'link', led: 'green_led_1' }],
            update: { confirmChecks: ['app'], retainedEntry: 'my_retained' },
        }
        const o = overlay(c)
        for (const s of ['safe-boot', '&iwdg', 'maximum-speed', 'blue_led_1']) expect(o).not.toContain(s)
        expect(o).toContain('led = <&green_led_1>;')
        expect(o).toContain('confirm-checks = "app";')
        expect(o).toContain('entry-retained-mem = <&my_retained>;')
    })

    it('writes the board maker\'s USB ids into the shield .conf, only the name by default', () => {
        const confOf = (c: ConfigKeymap) =>
            compile(c).files.find((f) => f.filename.endsWith('.conf'))?.content
        const c = clone(golden('remappr_bench14'))
        // The product (and BLE) name defaults to the device name (device JSON v2 rule 11).
        expect(confOf(c)).toBe('# USB ids and names the board maker owns (board.usb).\nCONFIG_REMAPPR_USBD_PRODUCT="Remappr Bench 14"\n')
        expect(confOf({ ...c, meta: { ...c.meta, name: 'Name "quoted"' } })).toBeUndefined()
        c.board = { ...c.board, usb: { vendorId: '0x1D50', productId: '0x61AB' } }
        const conf = String(confOf(c))
        expect(conf).toContain('CONFIG_REMAPPR_USBD_VID=0x1d50')
        expect(conf).toContain('CONFIG_REMAPPR_USBD_PID=0x61ab')
        expect(diags(c, 'error')).toEqual([])
        c.board = { ...c.board, usb: { productId: '0x0042' } }
        expect(String(confOf(c))).not.toContain('USBD_VID')
    })

    it('writes the USB names and a mouse\'s layer count into the shield .conf (plan G9, G12)', () => {
        const confOf = (c: ConfigKeymap) => String(compile(c).files.find((f) => f.filename.endsWith('.conf'))?.content)
        const c = clone(golden('remappr_bench14'))
        c.board = { ...c.board, usb: { manufacturer: 'Acme Labs', product: 'Acme Pad 9' }, maxLayers: 6 }
        const conf = confOf(c)
        expect(conf).toContain('CONFIG_REMAPPR_USBD_MANUFACTURER="Acme Labs"')
        expect(conf).toContain('CONFIG_REMAPPR_USBD_PRODUCT="Acme Pad 9"')
        // A keyboard sizes its layers from max-layers in the devicetree, not Kconfig.
        expect(conf).not.toContain('NODE_ENGINE_LAYERS')
        c.node = { ...c.node, personality: 'mouse' }
        expect(confOf(c)).toContain('CONFIG_REMAPPR_NODE_ENGINE_LAYERS=6')
    })

    it('refuses a USB name Kconfig cannot quote', () => {
        const json = JSON.parse(JSON.stringify(golden('remappr_bench14')))
        for (const product of ['Say "hi"', 'back\\slash', 'Ünï', '', 'x'.repeat(127)]) {
            json.board = { ...json.board, usb: { product } }
            expect(() => parseKeymap(JSON.stringify(json)), product).toThrow()
        }
    })

    it('refuses a pin the controller reserves unless board.allowReservedPins lists it (plan G14)', () => {
        const c = clone(golden('tkl87'))
        c.board!.matrix!.rows![0] = 'P0.1'
        expect(diags(c, 'error').join()).toContain('pin &gpio0 1 is reserved for 32.768 kHz crystal XL2 on this controller')
        c.board = { ...c.board, allowReservedPins: [...(c.board?.allowReservedPins ?? []), 'P0.1'] }
        expect(diags(c, 'error')).toEqual([])
    })

    it('drops the fields nothing read, and still loads a file that has them (plan G14)', () => {
        const json = JSON.parse(JSON.stringify(golden('tkl87')))
        json.board.split = true
        json.communication = { wireless: { role: 'receiver', protocols: ['esb'] }, split: { link: 'esb', main: 'left' } }
        const c = parseKeymap(JSON.stringify(json))
        expect(c.board).not.toHaveProperty('split')
        expect(c.communication).toEqual({ wireless: { protocols: ['esb'] }, split: { link: 'esb' } })
    })

    it('refuses a USB id that is not a 16-bit hex string', () => {
        const c = clone(golden('remappr_bench14'))
        const json = JSON.parse(JSON.stringify(c))
        json.board = { ...json.board, usb: { vendorId: '1d50' } }
        expect(() => parseKeymap(JSON.stringify(json))).toThrow()
    })

    it('turns the pointer off on a U575 keyboard, which has 5 IN endpoints', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = { ...c.board, controller: 'nucleo_u575zi_q' }
        const o = overlay(c)
        expect(o).toContain('&hid_mouse {\n\tstatus = "disabled";\n};')
        expect(o).not.toContain('maximum-speed') // already a Full-Speed controller
        expect(diags(c, 'warn').join()).toContain('stm32u575 has 5 USB IN endpoints')
        expect(diags(c, 'error')).toEqual([])
    })

    it('refuses an interface list that does not fit, or a mouse with no pointer', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = {
            ...c.board,
            controller: 'nucleo_u575zi_q',
            usb: { interfaces: ['keyboard', 'nkro', 'consumer', 'system', 'mouse', 'control'] },
        }
        expect(diags(c, 'error').join()).toContain('6 USB interfaces need 6 IN endpoints; stm32u575 has 5')
        c.board.usb = { interfaces: ['keyboard', 'nkro', 'consumer', 'control', { name: 'mouse', enabled: false }] }
        expect(diags(c, 'error')).toEqual([])
        expect(overlay(c)).toContain('&hid_sysctrl {\n\tstatus = "disabled";\n};')
        const m = clone(golden('pointer'))
        m.board = { ...m.board, usb: { interfaces: ['control'] } }
        expect(diags(m, 'error').join()).toContain('a mouse image needs its mouse USB interface')
    })

    it('knows the mouse and joystick presets\' keys, media and system interfaces', () => {
        const m = clone(golden('pointer'))
        m.board = { ...m.board, usb: { interfaces: ['mouse', 'control'] } }
        expect(diags(m, 'error')).toEqual([])
        for (const label of ['hid_kbd', 'hid_consumer', 'hid_sysctrl'])
            expect(overlay(m)).toContain(`&${label} {\n\tstatus = "disabled";\n};`)
        const j = clone(golden('pointer'))
        j.node = { ...j.node, personality: 'joystick' }
        j.board = { ...j.board, sensor: undefined, usb: { interfaces: ['gamepad', 'keyboard', 'control'] } }
        expect(diags(j, 'error')).toEqual([])
        expect(overlay(j)).toContain('&hid_consumer {\n\tstatus = "disabled";\n};')
    })

    /** The HID headers a shield includes, in order. */
    const headers = (c: ConfigKeymap) => [...overlay(c).matchAll(/<remappr\/(\w+)-hid\.dtsi>/g)].map((m) => m[1])
    const leftOut = {
        keyboard: ['remappr_bench14', ['keyboard', 'consumer', 'system', 'control']],
        mouse: ['pointer', ['mouse', 'keyboard', 'control']],
        joystick: ['joystick_nrf', ['gamepad', 'keyboard', 'control']],
    } as const

    it.each(Object.entries(leftOut))('declares a %s\'s interfaces before it turns one off', (preset, [name, interfaces]) => {
        const c = clone(golden(name))
        expect(headers(c)).toEqual([])
        c.board = { ...c.board, usb: { interfaces: [...interfaces] } }
        expect(diags(c, 'error')).toEqual([])
        expect(headers(c)).toEqual(PRESET_HID_HEADERS[preset])
        if (TC) expect(dtcCheck(TC, overlay(c))).toEqual({ ok: true, log: '' })
    })

    it.skipIf(!TC)('includes what the firmware\'s own preset overlays include', () => {
        for (const [preset, names] of Object.entries(PRESET_HID_HEADERS)) {
            const app = readFileSync(join(TC!.firmware, `app/remappr/app_${preset}.overlay`), 'utf8')
            expect([...app.matchAll(/^#include <remappr\/(\w+)-hid\.dtsi>/gm)].map((m) => m[1]), preset).toEqual(names)
        }
    })

    it.skipIf(!TC)('builds with dtc on a U575', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = { ...c.board, controller: 'nucleo_u575zi_q' }
        expect(dtcCheck(TC!, overlay(c))).toEqual({ ok: true, log: '' })
    })
})

describe('communication', () => {
    it('lowers a node bus to the node\'s port; usart on an nRF is its UART', () => {
        const c = clone(golden('tkl87'))
        c.communication = { nodeBus: { role: 'follower', transport: 'usart', bus: 'uart1' } }
        const o = overlay(c)
        expect(o).toContain('uart = <&uart1>;')
        expect(o).toContain('direction = "upstream";')
        c.communication = { nodeBus: { role: 'main', transport: 'usart', bus: 'usart2' } }
        expect(diags(c, 'error').join()).toContain('nrf52840 has no USART')
    })

    it('adds the coprocessor image and its SPI link', () => {
        const c = clone(golden('remappr_bench14'))
        c.communication = {
            wireless: { protocols: ['esb'], coproc: { controller: 'nrf52840dk', bus: 'arduino_spi', cs: 'PD14', irq: 'PG1' } },
        }
        expect(diags(c, 'error')).toEqual([])
        expect(overlay(c)).toContain('compatible = "remappr,spi-link";')
        const [main, coproc] = images(c)
        expect(main.snippets).toEqual(['remappr-radio-spi'])
        expect(coproc).toEqual({
            name: 'coproc',
            app: 'app/remappr',
            board: 'nrf52840dk/nrf52840',
            preset: 'coproc',
            snippets: [],
            extraConf: [],
            sysbuild: {},
            flashmap: 'flashmap/nrf52840dk.overlay',
        })
        const files = compile(c).files.map((f) => f.filename)
        expect(files).toContain('flashmap/nrf52840dk.overlay')
    })

    it('needs a radio for a wireless protocol', () => {
        const c = clone(golden('remappr_bench14'))
        c.communication = { wireless: { protocols: ['esb'] } }
        expect(diags(c, 'error').join()).toContain('stm32u5a5 has no esb radio')
        c.communication = { split: { link: 'esb' } }
        expect(diags(c, 'error').join()).toContain('has no 2.4 GHz radio')
    })

    it('is part of the hardware hash', () => {
        const c = clone(golden('tkl87'))
        const before = compile(c).files.find((f) => f.filename.endsWith('.overlay'))?.content
        c.communication = { nodeBus: { role: 'main', transport: 'uart', bus: 'uart1' } }
        const after = compile(c).files.find((f) => f.filename.endsWith('.overlay'))?.content
        const hash = (o: unknown) => /hw-hash = \[([^\]]+)\]/.exec(String(o))?.[1]
        expect(hash(after)).not.toBe(hash(before))
    })
})

describe('image identity in build.json', () => {
    it('names each image under board.hwId, with the hash prefix', () => {
        const c = clone(golden('split_u5'))
        c.board = { ...c.board, hwId: 'acme/k1@2' }
        const imgs = images(c)
        expect(imgs.map((i: { sysbuild: Record<string, string> }) => i.sysbuild.REMAPPR_HW_ID)).toEqual(
            imgs.map((i: { name: string }) => `acme/k1/${i.name}@2`),
        )
        expect(imgs[0].sysbuild.REMAPPR_HW_HASH).toMatch(/^[0-9a-f]{16}$/)
        c.board.hwId = 'Acme K1'
        expect(diags(c, 'error').join()).toContain('board.hwId "Acme K1"')
    })

    it('writes none without board.hwId', () => {
        expect(images(golden('remappr_bench14'))[0].sysbuild).toEqual({})
    })
})

describe('board is closed', () => {
    it('refuses a field it does not know', () => {
        const raw = JSON.parse(readFileSync(join(DIR, 'tkl87.json'), 'utf8'))
        raw.board.colour = 'red'
        expect(() => parseKeymap(JSON.stringify(raw))).toThrow(/colour/)
        delete raw.board.colour
        raw.board.update = { bootloader: 'none', flashmap: 'store', mcuboot: true, mcubootDfu: 'usb' }
        raw.board.matrix = { ...raw.board.matrix, extra: 1 }
        expect(() => parseKeymap(JSON.stringify(raw))).toThrow(/extra/)
    })
})
