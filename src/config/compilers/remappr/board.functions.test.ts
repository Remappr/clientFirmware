// pattern-check: skip — test wiring: board-gen for a keyboard with a pointer and a gamepad.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { lintDeviceHardware } from '../../boards/lint'
import { getCompiler, parseKeymap } from '../../index'
import type { ConfigKeymap } from '../../types'
import { hardwareHash } from './boardUpdate'
import { dtcCheck, dtcToolchain } from './dtcHarness'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const TC = dtcToolchain()
type Doc = Record<string, any>
const edit = (name: string, f: (d: Doc) => void = () => {}): ConfigKeymap => {
    const d = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'))
    f(d)
    return parseKeymap(JSON.stringify(d))
}
const U5 = 'bench14_trackball_pad'
const DK = 'proto_trackball_pad_nrf'
const BALL = 'proto_trackball_nrf'
const compile = (c: ConfigKeymap) => getCompiler('remappr-board').compile(c)
const file = (c: ConfigKeymap, end: string): string =>
    String(compile(c).files.find((f) => f.filename.startsWith('boards/shields/') && f.filename.endsWith(end))?.content ?? '')
const diags = (c: ConfigKeymap, level: string) =>
    compile(c).diagnostics.filter((d) => d.level === level).map((d) => `${d.path.join('.')}: ${d.message}`)
const count = (s: string, re: RegExp): number => s.match(re)?.length ?? 0

/** A small keyboard on the DK: two matrix keys, then `keys` with `buttons` on them. */
const small = (functions: string[], buttons: Doc[], more: Doc = {}, controller = 'nrf52840dk/nrf52840'): ConfigKeymap =>
    parseKeymap(
        JSON.stringify({
            remappr: 2,
            name: 'Small',
            node: { functions },
            board: {
                controller,
                ...(more.matrix === false ? {} : { matrix: { rows: ['P1.06'], cols: ['P1.03', 'P1.04'] } }),
                buttons: buttons.map((b, i) => ({ key: i + (more.matrix === false ? 0 : 2), ...b })),
                ...more.board,
            },
            keys: [...(more.matrix === false ? [] : [[0, 0, 0, 0], [1, 0, 0, 1]]), ...buttons.map((_, i) => [3 + i, 1])],
            layers: { base: ['A', 'B'] },
        }),
    )

describe('the image of a keyboard with a pointer and a gamepad', () => {
    it('is the keyboard preset with the functions turned on', () => {
        const c = edit(DK)
        expect(diags(c, 'error')).toEqual([])
        expect(diags(c, 'warn')).toEqual([])
        const img = JSON.parse(String(compile(c).files.find((f) => f.filename === 'build.json')!.content)).images[0]
        expect(img).toMatchObject({ preset: 'keyboard', snippets: [] })
        expect(file(c, '.conf')).toContain('CONFIG_REMAPPR_NODE_MOUSE=y\nCONFIG_REMAPPR_NODE_JOYSTICK=y')
        expect(file(edit(BALL), '.conf')).not.toContain('JOYSTICK')
    })

    it('declares the USB interfaces with the boot keyboard first', () => {
        const at = (c: ConfigKeymap) => file(c, '.overlay').match(/remappr\/(\w+)-hid\.dtsi/g)
        expect(at(edit(DK))).toEqual(['keyboard', 'control', 'gamepad'].map((n) => `remappr/${n}-hid.dtsi`))
        expect(at(edit(BALL))).toEqual(['keyboard', 'control'].map((n) => `remappr/${n}-hid.dtsi`))
    })

    it('gives only plain buttons an extra-input node', () => {
        const c = small(['keyboard', 'pointer', 'gamepad'], [{ pin: 'P1.01', code: 'LEFT' }, { pin: 'P1.02' }, { pin: 'P1.05', code: 'SOUTH' }])
        expect(diags(c, 'error')).toEqual([])
        const o = file(c, '.overlay')
        expect(o.match(/input-code = <\w+>/g)).toEqual(['input-code = <INPUT_KEY_F13>'])
        expect(o.match(/zephyr,code = <\w+>/g)).toHaveLength(3)
        // The button of one function alone stays a plain one.
        expect(count(file(small(['keyboard'], [{ pin: 'P1.01', code: 'LEFT' }]), '.overlay'), /remappr,extra-input/g)).toBe(1)
    })

    it('lists only the plain buttons on the keymap node of a board with no matrix', () => {
        const c = small(['keyboard', 'pointer'], [{ pin: 'P1.02' }, { pin: 'P1.05' }, { pin: 'P1.01', code: 'LEFT' }], { matrix: false })
        expect(diags(c, 'error')).toEqual([])
        const o = file(c, '.overlay')
        expect(o).toContain('extra-input-codes = <INPUT_KEY_F13 INPUT_KEY_F14>;')
        expect(count(o, /KEY\(/g)).toBe(2)
        expect(o).not.toContain('remappr,extra-input"')
        if (TC) expect(dtcCheck(TC, o)).toEqual({ ok: true, log: '' })
    })

    it('needs no hardware for a function: any key may be bound to it', () => {
        const c = small(['keyboard', 'gamepad'], [])
        expect(diags(c, 'error')).toEqual([])
        expect(file(c, '.conf')).toContain('NODE_JOYSTICK=y')
        expect(file(c, '.overlay')).not.toContain('input-layout')
    })

    it('hashes the functions, in any order, and nothing new without a list', () => {
        const c = edit(BALL)
        const h = (functions?: string[]) =>
            hardwareHash({ ...c, node: { ...c.node, functions: functions as never } })
        expect(h(['pointer', 'keyboard'])).toBe(h(['keyboard', 'pointer']))
        expect(new Set([h(), h(['keyboard', 'pointer']), h(['keyboard', 'pointer', 'gamepad'])]).size).toBe(3)
        expect(h(['keyboard'])).toBe(h())
    })
})

describe('the input layout of a keyboard with a pointer and a gamepad', () => {
    it('presses buttons by label: a click, a hat\'s up, each button', () => {
        const o = file(edit(U5), '.overlay')
        expect(o).toMatch(/INPUT_CLASS_STICK>;[^}]*press = <&remappr_button_5>;/)
        expect(o).toMatch(/INPUT_CLASS_HAT>;[^}]*press = <&remappr_button_7>;/)
        expect(o).not.toContain('position = <')
        // The hat stands for its four buttons, so nothing is added.
        expect(count(o, /\n\t\tbutton_\d+ \{\n\t\t\tclass/g)).toBe(0)
    })

    it('keeps `position` for a key that is not a pointer or gamepad button', () => {
        const c = edit(U5, (d) => d.board.controls.push({ class: 'encoder', x: 4, y: 4, w: 1, h: 1, position: 3 }))
        expect(file(c, '.overlay')).toMatch(/INPUT_CLASS_ENCODER>;[^}]*position = <3>;/)
    })

    it('draws a button no control names where its key is', () => {
        const c = edit(U5, (d) => (d.board.controls = d.board.controls.filter((x: Doc) => x.label !== 'Start' && x.class !== 'hat')))
        const added = file(c, '.overlay').match(/\n\t\tbutton_\d+ \{\n\t\t\tclass[^}]*press = <&remappr_button_\d+>;/g)!
        expect(added.map((s) => s.match(/press = <&(\w+)>/)![1])).toEqual([6, 7, 8, 9, 10].map((i) => `remappr_button_${i}`))
        expect(added[0]).toContain('rect = <1080 240 100 100>;')
    })

    it('is written without a drawing too, as the pointer\'s eight keys show otherwise', () => {
        const c = edit(BALL, (d) => delete d.board.controls)
        expect(count(file(c, '.overlay'), /press = </g)).toBe(4)
        if (TC) expect(dtcCheck(TC, file(c, '.overlay'))).toEqual({ ok: true, log: '' })
    })

    it('moves with the keys when a key is left of the origin', () => {
        const c = edit(BALL, (d) => (d.keys[0][0] = -1))
        expect(file(c, '.overlay')).toMatch(/rect = <550 0 100 100>;\n\t\t\tpress = <&remappr_button_0>;/)
    })

    it('refuses a hat whose buttons are not up, down, left, right in order', () => {
        const swap = edit(U5, (d) => {
            const b = d.board.buttons
            ;[b[8].code, b[9].code] = [b[9].code, b[8].code]
        })
        expect(diags(swap, 'error').join()).toMatch(/board\.inputLayout\.controls\.5\.position: a hat's position is its up button/)
        const joystick = edit('joystick_nrf', (d) => (d.board.inputLayout.controls[1].position = 6))
        expect(diags(joystick, 'error').join()).toContain("a hat's position is its up button")
        // Without a hat control the order is free.
        const free = edit(U5, (d) => {
            const b = d.board.buttons
            ;[b[8].code, b[9].code] = [b[9].code, b[8].code]
            d.board.controls = d.board.controls.filter((x: Doc) => x.class !== 'hat')
        })
        expect(diags(free, 'error')).toEqual([])
    })
})

describe('USB endpoints of a keyboard with a pointer and a gamepad', () => {
    const on = (functions: string[], board: Doc = {}) =>
        edit('remappr_bench14', (d) => {
            d.node = { functions }
            Object.assign(d.board, { controller: 'nucleo_u575zi_q' }, board)
        })

    it('refuses all three on a U575, naming the counts, and never drops a function\'s own', () => {
        expect(diags(on(['keyboard', 'pointer', 'gamepad']), 'error').join()).toContain('7 USB interfaces need 7 IN endpoints; stm32u575 has 5')
        expect(diags(on(['keyboard', 'pointer']), 'error').join()).toContain('6 USB interfaces need 6 IN endpoints; stm32u575 has 5')
        expect(diags(on(['keyboard', 'pointer', 'gamepad'], { controller: 'nucleo_u5a5zj_q' }), 'error')).toEqual([])
    })

    it('fits with interfaces left out by hand', () => {
        const c = on(['keyboard', 'pointer'], { usb: { interfaces: ['keyboard', 'consumer', 'system', 'mouse', 'control'] } })
        expect(diags(c, 'error')).toEqual([])
        expect(file(c, '.overlay')).toContain('&hid_nkro {\n\tstatus = "disabled";\n};')
        if (TC) expect(dtcCheck(TC, file(c, '.overlay'))).toEqual({ ok: true, log: '' })
    })

    it('refuses a list without a function\'s interface', () => {
        const c = on(['keyboard', 'pointer', 'gamepad'], { usb: { interfaces: ['keyboard', 'control'] } })
        const e = diags(c, 'error').join()
        expect(e).toContain('a keyboard with a pointer needs its mouse USB interface')
        expect(e).toContain('a keyboard with a gamepad needs its gamepad USB interface')
        expect(lintDeviceHardware(c).map((d) => d.message).join()).toMatch(/keyboard with a pointer device lists no pointer.*keyboard with a gamepad device lists no gamepad/)
    })
})

describe('refusals and warnings by function', () => {
    it('takes a sensor only with a pointer, and analog axes only with a gamepad', () => {
        const without = (f: string) => edit(DK, (d) => (d.node.functions = d.node.functions.filter((x: string) => x !== f)))
        const noBall = diags(without('pointer'), 'error').join()
        expect(noBall).toContain('a pointer sensor (board.sensor) does not work on this keyboard node')
        expect(noBall).not.toContain('analog axis')
        const noPad = diags(without('gamepad'), 'error').join()
        expect(noPad).toContain('an analog axis (board.analogAxes) does not work on this keyboard node')
        expect(noPad).not.toContain('pointer sensor')
    })

    it('needs the sensor\'s cpi, and takes the pointer\'s radio rate cap', () => {
        expect(diags(edit(BALL, (d) => delete d.board.sensor.cpi), 'error').join()).toContain('a pointer needs board.sensor.cpi')
        const capped = edit(BALL, (d) => Object.assign(d.board, { wireless: ['esb'], radio: { rateCapHz: 1000 } }))
        expect(file(capped, '.conf')).toContain('CONFIG_REMAPPR_MOUSE_RADIO_RATE_CAP_HZ=1000')
    })

    it('refuses a pointer or a gamepad on a split board, either kind', () => {
        const split = (f: string[], sides: boolean) =>
            edit('remappr_bench14', (d) => {
                d.node = { functions: f }
                delete d.keyboard.hardware
                d.keyboard.keys.forEach((k: Doc, i: number) => (k.side = i < 7 ? 0 : 1))
                const { matrix, controller } = d.board
                if (sides) d.board = { sides: [0, 1].map((side) => ({ side, matrix, controller })) }
            })
        const refusal = /^node\.functions: a split board cannot have a (pointer|gamepad) yet: each half is its own node/
        for (const sides of [true, false]) {
            for (const f of ['pointer', 'gamepad']) {
                const c = split(['keyboard', f], sides)
                expect(diags(c, 'error')).toEqual([expect.stringMatching(refusal)])
                expect(compile(c).files).toEqual([])
            }
            expect(diags(split(['keyboard'], sides), 'error').join()).not.toMatch(refusal)
        }
    })

    it('says how many keys the buttons take when the keys are too few', () => {
        const c = edit(BALL)
        c.board!.buttons = []
        c.keyboard.keys.length = 6
        expect(diags(c, 'error').join()).toContain('keyboard.keys: the buttons of this node take 8 keys (a pointer always eight), and it has 6')
    })

    it('warns that a gamepad has no Bluetooth or cluster report', () => {
        const ble = edit(DK, (d) => (d.board.wireless = ['ble']))
        expect(diags(ble, 'error')).toEqual([])
        expect(diags(ble, 'warn').join()).toContain('it has no Bluetooth report yet')
        const follower = edit(DK, (d) => (d.node.role = 'follower'))
        expect(diags(follower, 'warn').join()).toContain('a follower cannot send it to its coordinator yet')
    })
})
