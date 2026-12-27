// pattern-check: skip — tests for the update routes, the hardware hash and the
// compatibles board-gen writes (firmware update plan, phase 1c).
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getBuiltinCatalog, getCompiler, parseKeymap } from '../../index'
import type { ConfigKeymap } from '../../types'
import { FW_UPDATE_BUILD_ROUTES, FW_UPDATE_CATALOG, hardwareHash } from './boardUpdate'
import { type BuildFacts, configBytesFor, configSlotBytes, parseBuildFacts } from './buildFacts'
import { EMITTED_COMPATIBLES } from './compatibles'
import { dtcToolchain } from './dtcHarness'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const golden = (name: string): ConfigKeymap =>
    parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const GOLDENS = readdirSync(DIR).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
const overlay = (c: ConfigKeymap): string =>
    String(getCompiler('remappr-board').compile(c).files.find((f) => f.filename.endsWith('.overlay'))?.content)
const errors = (c: ConfigKeymap): string[] =>
    getCompiler('remappr-board').compile(c).diagnostics.filter((d) => d.level === 'error').map((d) => d.message)
const clone = (c: ConfigKeymap): ConfigKeymap => structuredClone(c)

describe('board.update', () => {
    it('defaults from the board: the U5 Nucleo takes ST ROM DFU', () => {
        expect(overlay(golden('remappr_bench14'))).toContain('routes = <&st_rom_stm32u5>;')
    })

    it('names a catalog entry, or turns the route off with "none"', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = { ...c.board, update: { bootloader: 'nordic-open-dfu' } }
        expect(overlay(c)).toContain('#include <remappr/fw-update/nordic-open-dfu.dtsi>')
        c.board.update = { bootloader: 'none' }
        expect(overlay(c)).not.toContain('fw-update')
    })

    it('refuses a name the catalog does not have', () => {
        const c = clone(golden('remappr_bench14'))
        c.board = { ...c.board, update: { bootloader: 'stm32-dfu' } }
        expect(errors(c).join()).toContain('not in the firmware\'s catalog')
    })
})

describe('board.update in build.json', () => {
    const recipe = (c: ConfigKeymap) =>
        JSON.parse(
            String(getCompiler('remappr-board').compile(c).files.find((f) => f.filename === 'build.json')?.content),
        ).images[0]

    it('keeps the firmware defaults unless told; the memory map is the controller\'s', () => {
        const r = recipe(golden('remappr_bench14'))
        expect(r.sysbuild).toEqual({})
        expect(r.flashmap).toBe('flashmap/nucleo_u5a5zj_q.overlay')
    })

    it('copies the controller\'s memory map into the bundle (J4)', () => {
        const files = getCompiler('remappr-board').compile(golden('remappr_bench14')).files
        const map = files.find((f) => f.filename === 'flashmap/nucleo_u5a5zj_q.overlay')
        const cat = getBuiltinCatalog()
        expect(String(map?.content)).toBe(cat.text('remappr', 'controllers/st/nucleo_u5a5zj_q/flashmap/default.overlay'))
        expect(String(map?.content)).toContain('config_a_partition')
    })

    it('takes a named map of the controller, and refuses one it does not have', () => {
        const c = clone(golden('radio_nrf'))
        c.board = { ...c.board, update: { flashmap: 'store' } }
        expect(recipe(c).flashmap).toBe('flashmap/nrf52840dk_store.overlay')
        c.board.update = { flashmap: 'nope' }
        expect(errors(c).join()).toContain('is not one of nrf52840dk\'s maps (default, store)')
    })

    it('turns MCUboot off for a catalog controller with no memory map', () => {
        const c = clone(golden('radio_nrf'))
        c.board = { ...c.board, controller: 'nrf54l15dk' }
        const r = recipe(c)
        expect(r.board).toBe('nrf54l15dk/nrf54l15/cpuapp')
        expect(r.flashmap).toBeUndefined()
        expect(r.sysbuild).toEqual({ REMAPPR_MCUBOOT: 'n' })
    })

    it('turns MCUboot off in front of a bootloader that must stay first', () => {
        expect(recipe(golden('promicro_uf2')).sysbuild).toEqual({ REMAPPR_MCUBOOT: 'n' })
    })

    it('passes MCUboot, its USB DFU and the memory map through', () => {
        const c = clone(golden('radio_nrf'))
        c.board = { ...c.board, update: { mcuboot: true, mcubootDfu: 'usb', flashmap: 'flashmap/dk.overlay' } }
        const r = recipe(c)
        expect(r.sysbuild).toEqual({ REMAPPR_MCUBOOT: 'y', REMAPPR_MCUBOOT_DFU_USB: 'y' })
        expect(r.flashmap).toBe('flashmap/dk.overlay')
    })

    it('gives MCUboot\'s USB DFU the board maker\'s ids', () => {
        const c = clone(golden('radio_nrf'))
        c.board = {
            ...c.board,
            usb: { vendorId: '0x1D50', productId: '0x61AB', dfuProductId: '0x61AC' },
            update: { mcuboot: true, mcubootDfu: 'usb' },
        }
        expect(recipe(c).sysbuild).toMatchObject({
            REMAPPR_MCUBOOT_DFU_USB_VID: '0x1d50',
            REMAPPR_MCUBOOT_DFU_USB_PID: '0x61ac',
        })
        c.board.update = { mcuboot: true }
        expect(recipe(c).sysbuild).not.toHaveProperty('REMAPPR_MCUBOOT_DFU_USB_VID')
    })

    it('refuses MCUboot USB DFU without MCUboot', () => {
        const c = clone(golden('promicro_uf2'))
        c.board = { ...c.board, update: { mcubootDfu: 'usb' } }
        expect(errors(c).join()).toContain('needs MCUboot')
    })
})

describe('the memory map follows the preset (json-config-coverage-plan G1)', () => {
    const compile = (c: ConfigKeymap, buildFacts?: BuildFacts) => getCompiler('remappr-board').compile(c, { buildFacts })
    const image = (c: ConfigKeymap, buildFacts?: BuildFacts) =>
        JSON.parse(String(compile(c, buildFacts).files.find((f) => f.filename === 'build.json')?.content)).images[0]

    it('gives a keyboard the map whose config slot holds its configs, with MCUboot as that map says', () => {
        const r = image(golden('radio_nrf'))
        expect(r.flashmap).toBe('flashmap/nrf52840dk_store.overlay')
        expect(r.sysbuild).toEqual({ REMAPPR_MCUBOOT: 'n' })
    })

    it('keeps the default map where it fits: a mouse on the DK', () => {
        const r = image(golden('pointer'))
        expect(r.flashmap).toBe('flashmap/nrf52840dk.overlay')
        expect(r.sysbuild).toEqual({})
    })

    it('reads the sizes from the firmware\'s build facts', () => {
        const small: BuildFacts = { format: 1, configBytes: { default: 1024, keyboard: 4096 } }
        expect(image(golden('radio_nrf'), small).flashmap).toBe('flashmap/nrf52840dk.overlay')
    })

    it('refuses a named map whose config slot is too small', () => {
        const c = clone(golden('radio_nrf'))
        c.board = { ...c.board, update: { flashmap: 'default' } }
        expect(errors(c).join()).toContain('memory map "default" of nrf52840dk has a 4 KiB config slot; this image accepts configs up to 8 KiB')
    })

    it('refuses MCUboot with a map that has no MCUboot slots', () => {
        const c = clone(golden('radio_nrf'))
        c.board = { ...c.board, update: { mcuboot: true } }
        expect(errors(c).join()).toContain('memory map "store" has no MCUboot slots')
    })

    it('measures config_a in either form a map writes it', () => {
        expect(configSlotBytes('config_a_partition: partition@fc000 {\n\treg = <0xfc000 DT_SIZE_K(4)>;\n};')).toBe(4096)
        expect(configSlotBytes('config_a_partition: partition@dc000 {\n\treg = <0x000dc000 0x00002000>;\n};')).toBe(8192)
        expect(configSlotBytes('/* no slots */')).toBeUndefined()
    })

    it('takes node-bus sizes and refuses facts of another format', () => {
        const f: BuildFacts = { format: 1, configBytes: { default: 1, keyboard: 2, 'keyboard+node-bus': 3 } }
        expect([configBytesFor(f, 'keyboard', true), configBytesFor(f, 'keyboard', false), configBytesFor(f, 'mouse', true)]).toEqual([3, 2, 1])
        expect(() => parseBuildFacts('{"format": 2}')).toThrow('format 2, this board-gen reads 1')
    })
})

describe('the radio snippets (json-config-coverage-plan phase 3)', () => {
    const snippets = (c: ConfigKeymap, buildFacts?: BuildFacts) =>
        JSON.parse(
            String(getCompiler('remappr-board').compile(c, { buildFacts }).files.find((f) => f.filename === 'build.json')?.content),
        ).images[0].snippets
    const withProtocols = (protocols: ('esb' | 'ble')[]) => {
        const c = clone(golden('radio_nrf'))
        c.communication = { ...c.communication, wireless: { ...c.communication?.wireless, protocols } }
        return c
    }

    it('takes the on-chip radio for esb and the BLE snippet for ble', () => {
        expect(snippets(withProtocols(['esb']))).toEqual(['remappr-radio-local'])
        expect(snippets(withProtocols(['esb', 'ble']))).toEqual(['remappr-radio-local', 'remappr-ble'])
        expect(snippets(golden('radio_nrf'))).toEqual([])
    })

    it('reads communication from the device.json text (parseKeymap kept board, dropped communication)', () => {
        const parsed = parseKeymap(JSON.stringify(withProtocols(['esb'])))
        expect(parsed.communication).toEqual({ wireless: { protocols: ['esb'] } })
        expect(snippets(parsed)).toEqual(['remappr-radio-local'])
    })

    it('gives a dongle its receiver radio', () => {
        const c = clone(golden('custom_dongle'))
        c.node = { ...c.node, personality: 'dongle' }
        expect(snippets(c)).toEqual(['remappr-dongle-radio'])
    })

    it('takes the node bus\'s failover and writes a member\'s node id', () => {
        const c = clone(golden('tkl87'))
        c.communication = { nodeBus: { role: 'follower', transport: 'usart', bus: 'uart1', nodeId: 2, failover: 'degrade' } }
        expect(snippets(c)).toEqual(['remappr-failover-degrade'])
        const kc = String(getCompiler('remappr-board').compile(c).files.find((f) => f.filename.endsWith('Kconfig.defconfig'))?.content)
        expect(kc).toMatch(/config REMAPPR_NODE_BUS_NODE_ID\n\tdefault 2/)
        c.communication.nodeBus!.failover = 'election'
        expect(snippets(c)).toEqual(['remappr-failover-election'])
    })

    it('refuses a BLE device whose product name does not fit the scan response', () => {
        const c = withProtocols(['ble'])
        c.board = { ...c.board, usb: { product: 'x'.repeat(29) } }
        const errors = () => getCompiler('remappr-board').compile(c).diagnostics.filter((d) => d.level === 'error').map((d) => d.message)
        expect(errors()).toEqual([])
        c.board.usb!.product = 'x'.repeat(30)
        expect(errors().join()).toContain('a BLE device advertises it, 29 at most')
    })

    it('refuses a snippet the firmware does not have', () => {
        const old: BuildFacts = { format: 1, configBytes: { default: 1024, keyboard: 8192 }, snippets: ['remappr-ble'] }
        const r = getCompiler('remappr-board').compile(withProtocols(['esb']), { buildFacts: old })
        expect(r.diagnostics.filter((d) => d.level === 'error').map((d) => d.message).join()).toContain(
            'the firmware has no snippet "remappr-radio-local"',
        )
    })
})

describe('a joystick from JSON (json-config-coverage-plan G6, G7)', () => {
    const o = overlay(golden('joystick_nrf'))

    it('writes its analog axes on the ADC channels, unscaled', () => {
        expect(o).toContain('compatible = "analog-axis";')
        expect(o).toMatch(/axis_1 \{\n\t\t\tio-channels = <&adc 2>;[^}]*zephyr,axis = <INPUT_ABS_Y>;/)
        expect(o).toContain('out-max = <4095>;')
    })

    it('writes its input layout in 1/100 key-unit', () => {
        expect(o).toContain('form = <INPUT_FORM_GAMEPAD>;')
        expect(o).toMatch(/class = <INPUT_CLASS_STICK>;\n\t\t\tshape = <INPUT_SHAPE_STICK>;\n\t\t\trect = <115 233 170 170>;/)
        expect(o).toContain('label = "Left stick";')
    })
})

describe('hardware hash', () => {
    const base = golden('remappr_bench14')

    it('ignores the keymap and the names', () => {
        const c = clone(base)
        c.layers[0].bindings[0] = c.layers[0].bindings[1]
        c.meta.name = 'renamed'
        expect(hardwareHash(c)).toBe(hardwareHash(base))
    })

    it('follows a pin, a layer count and the update route', () => {
        const pin = clone(base)
        pin.board = { ...pin.board, matrix: { ...pin.board?.matrix, rows: ['PA0'] } }
        const layers = clone(base)
        layers.layers.push({ ...layers.layers[0], name: 'extra' })
        const route = clone(base)
        route.board = { ...route.board, update: { bootloader: 'none' } }
        const h = hardwareHash(base)
        expect(new Set([h, hardwareHash(pin), hardwareHash(layers), hardwareHash(route)]).size).toBe(4)
    })

    // The hash must cover everything board-gen reads: strip every field the
    // view leaves out (the keymap bindings and the names stay, as board-gen
    // writes them) and the shield must not change.
    it.each(GOLDENS)('%s: board-gen reads nothing the hash leaves out', (name) => {
        const c = golden(name)
        const k = c.keyboard
        const keyFields = ['x', 'y', 'w', 'h', 'r', 'rx', 'ry', 'matrix', 'option', 'element', 'side']
        const pick = (o: object | undefined, keys: string[]) =>
            o && Object.fromEntries(Object.entries(o).filter(([f]) => keys.includes(f)))
        const stripped = {
            schemaVersion: c.schemaVersion,
            kind: c.kind,
            meta: { name: c.meta.name },
            keyboard: {
                id: k.id,
                keys: k.keys.map((key) =>
                    Object.fromEntries(Object.entries(key).filter(([f]) => keyFields.includes(f))),
                ),
                matrix: pick(k.matrix, ['diodeDirection', 'mode']),
                pins: pick(k.pins, ['rows', 'cols']),
                hardware: pick(k.hardware, ['transform', 'kscan', 'ws2812', 'battery']),
                controller: k.controller && { board: k.controller.board },
                parts: k.parts?.filter((p) => p.display).map((p) => pick(p, ['id', 'display', 'pins'])),
            },
            layers: c.layers,
            node: pick(c.node, ['functions', 'personality', 'role', 'sensor', 'clusterSides']),
            board: c.board,
        } as unknown as ConfigKeymap
        const files = (x: ConfigKeymap) => getCompiler('remappr-board').compile(x).files.map((f) => String(f.content))
        expect(files(stripped)).toEqual(files(c))
    })
})

describe('one board target and one storage field (boards plan J1, J2)', () => {
    const base = golden('remappr_bench14')
    const target = base.board?.controller as string

    it('hashes the resolved target once: moving it between fields is no change', () => {
        const both = clone(base)
        both.keyboard.controller = { ...both.keyboard.controller, board: target }
        const moved = clone(base)
        delete moved.board!.controller
        moved.keyboard.controller = { board: target }
        const legacy = clone(base)
        delete legacy.board!.controller
        legacy.keyboard.hardware = { ...legacy.keyboard.hardware, board: target }
        const h = hardwareHash(base)
        expect([hardwareHash(both), hardwareHash(moved), hardwareHash(legacy)]).toEqual([h, h, h])
    })

    it('hashes storage once, whichever field it came from', () => {
        const inBoard = clone(base)
        inBoard.board = { ...inBoard.board, storage: 'zms' }
        const inFirmware = clone(base)
        inFirmware.firmware = { remappr: { storage: 'zms' } }
        expect(hardwareHash(inFirmware)).toBe(hardwareHash(inBoard))
        expect(hardwareHash(inBoard)).not.toBe(hardwareHash(base))
    })

    it('refuses board.controller and keyboard.controller.board that differ', () => {
        const c = clone(base)
        c.keyboard.controller = { board: 'nrf52840dk/nrf52840' }
        expect(errors(c).join()).toContain('keyboard.controller.board "nrf52840dk/nrf52840" differ')
        c.keyboard.controller = { board: target }
        expect(errors(c)).toEqual([])
    })

    it('builds a custom board for its target, else its name', () => {
        const board = (c: ConfigKeymap) =>
            JSON.parse(
                String(getCompiler('remappr-board').compile(c).files.find((f) => f.filename === 'build.json')?.content),
            ).images[0].board
        const c = clone(base)
        c.board = { ...c.board, controller: { custom: true, soc: 'stm32u5a5zj', name: 'My pad' } }
        expect(board(c)).toBe('My pad')
        c.board.controller = { custom: true, soc: 'stm32u5a5zj', name: 'My pad', target: 'my_pad/stm32u5a5xx' }
        expect(board(c)).toBe('my_pad/stm32u5a5xx')
    })

    it('reads firmware.remappr.storage when the compiler gets an unmigrated config', () => {
        const c = clone(base)
        c.firmware = { remappr: { storage: 'nvs' } }
        const defconfig = getCompiler('remappr-board')
            .compile(c)
            .files.find((f) => f.filename.endsWith('Kconfig.defconfig'))
        expect(String(defconfig?.content)).toContain('default REMAPPR_SETTINGS_BACKEND_NVS')
    })
})

describe('compatibles', () => {
    it.each(GOLDENS)('%s emits only listed compatibles', (name) => {
        // The memory maps are copied from the boards catalog, not written here.
        const all = getCompiler('remappr-board')
            .compile(golden(name))
            .files.filter((f) => !f.filename.startsWith('flashmap/'))
            .map((f) => String(f.content))
            .join('\n')
        for (const m of all.matchAll(/compatible = ((?:"[^"]+"\s*,?\s*)+);/g)) {
            for (const [, c] of m[1].matchAll(/"([^"]+)"/g)) {
                expect(EMITTED_COMPATIBLES as readonly string[]).toContain(c)
            }
        }
    })

    // Against the firmware tree, where it is present (dtcHarness finds it).
    const fw = dtcToolchain()?.firmware
    const coverage = fw && join(fw, 'dts', 'coverage.yaml')

    it.skipIf(!coverage || !existsSync(coverage))('every one is in the firmware coverage list as board-gen', () => {
        const listed = new Map<string, string>()
        for (const line of readFileSync(coverage as string, 'utf8').split('\n')) {
            const m = /^([a-z0-9,.-]+):\s*\{kind:\s*[\w-]+,\s*emitter:\s*([^}]+)\}/.exec(line)
            if (m) listed.set(m[1], m[2].trim())
        }
        for (const c of EMITTED_COMPATIBLES) expect([c, listed.get(c)]).toEqual([c, 'board-gen'])
    })

    it.skipIf(!fw)('the bootloader catalog matches the firmware\'s', () => {
        const names = readdirSync(join(fw as string, 'dts', 'remappr', 'fw-update'))
            .map((f) => f.replace(/\.dtsi$/, ''))
            .filter((n) => !(FW_UPDATE_BUILD_ROUTES as readonly string[]).includes(n))
            .sort()
        expect([...FW_UPDATE_CATALOG].sort()).toEqual(names)
    })
})
