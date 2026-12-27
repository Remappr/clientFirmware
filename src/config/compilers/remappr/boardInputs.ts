// Pattern check: no GoF pattern (-) — rejected — pure key-split function and DT-fragment emitters, single caller.
//
// Inputs that are not matrix keys, for the board generator:
//   • board.buttons → a gpio-keys child per button (its pin and input code) and
//                     a remappr,extra-input node that gives the code an engine
//                     position and the key's rect in the drawn layout.
//   • board.sliders → remappr,slider on an ADC channel.
//
// A board whose keys are all buttons has no matrix: its keymap node has no
// scan and lists the button codes as extra-input-codes, so the layers and
// max-layers still reach the firmware (the buttons-only form it supports).
//
// The firmware puts extra-input positions after the keymap's, in node order,
// and the config's positions are the keyboard.keys indices. So the button
// keys must be the last keys, in board.buttons order: then key i is engine
// position i for every key, and the matrix nodes take only the keys before
// them.
import type { DiagnosticBag } from '../../diagnostics'
import { ROLE_FLAGS } from '../../pinmaps'
import { buttonGroup, checkButtonOrder, nodeFunctions } from '../../positions'
import type { CanonGeometry, ConfigKeymap } from '../../types'
import type { AdcBook } from './boardAdc'
import type { PeripheralFragment } from './boardHardware'
import type { PinBook } from './boardPins'
import type { Origin } from './boardPlacement'

const EMPTY: PeripheralFragment = { includes: [], nodes: [], kconfig: [] }

/** Default codes: F13..F24, which type a key of their own until the config
 *  binds the button. */
const DEFAULT_CODES = Array.from({ length: 12 }, (_, i) => `INPUT_KEY_F${13 + i}`)

/** How many keys are matrix keys: those before the first button. The button
 *  keys must follow them in the firmware's order (positions.ts). */
export function matrixKeyCount(config: ConfigKeymap, diag: DiagnosticBag): number {
    const m = Math.max(0, checkButtonOrder(config, diag).matrix)
    config.keyboard.keys.slice(m).forEach((k, i) => {
        if (k.matrix)
            diag.error(
                `key ${m + i} is a button and has a matrix cell`,
                ['keyboard', 'keys', m + i, 'matrix'],
            )
    })
    return m
}

/** A key's rect and rotation in 1/100 key-unit and 1/100 degree, shifted
 *  like the placement. The firmware rotates an extra input about its rect's
 *  centre, so another pivot is warned about. */
function rectOf(
    k: CanonGeometry,
    origin: Origin,
    diag: DiagnosticBag,
    path: (string | number)[],
): string[] {
    const c = (v: number): number => Math.round(v * 100)
    const rect = `\t\trect = <${c(k.x + origin.dx)} ${c(k.y + origin.dy)} ${c(k.w)} ${c(k.h)}>;`
    if (!k.r) return [rect]
    const cx = k.x + k.w / 2
    const cy = k.y + k.h / 2
    if ((k.rx !== undefined && k.rx !== cx) || (k.ry !== undefined && k.ry !== cy))
        diag.warn(
            `this button turns about its centre: the firmware has no other pivot ` +
                `for an off-matrix key`,
            path,
        )
    const rot = Math.round(k.r * 100)
    return [rect, `\t\trot = <${rot < 0 ? `(${rot})` : rot}>;`]
}

/** Each button's input code: its own, else the next of F13..F24. Two
 *  buttons on one code, or a thirteenth with none, is an error (and gets ""). */
export function buttonCodes(config: ConfigKeymap, diag: DiagnosticBag): string[] {
    const seen = new Map<string, number>()
    let nextDefault = 0
    return (config.board?.buttons ?? []).map((b, i) => {
        const path = ['board', 'buttons', i, 'code']
        const code = b.code ?? DEFAULT_CODES[nextDefault++]
        if (!code) {
            diag.error(`more than 12 buttons: give each one a code`, path)
            return ''
        }
        const prior = seen.get(code)
        if (prior !== undefined)
            diag.error(`buttons ${prior} and ${i} both report ${code}`, path)
        seen.set(code, i)
        return code
    })
}

/** The label of a button an input layout can press. */
const buttonLabel = (i: number): string => `remappr_button_${i}`

/** Whose button each board.buttons entry is (positions.ts). */
export function buttonGroups(config: ConfigKeymap): ReturnType<typeof buttonGroup>[] {
    const functions = nodeFunctions(config.node)
    return (config.board?.buttons ?? []).map((b) => buttonGroup(functions, b.code))
}

/** The gpio-keys node that reads board.buttons: a pin and a code each. */
export function emitButtons(
    config: ConfigKeymap,
    codes: string[],
    book: PinBook,
): PeripheralFragment {
    const buttons = config.board?.buttons ?? []
    if (buttons.length === 0) return EMPTY
    const groups = buttonGroups(config)
    const keys = buttons.flatMap((b, i) =>
        codes[i]
            ? [
                  `\t\t${groups[i] === 'plain' ? '' : `${buttonLabel(i)}: `}button_${i} {`,
                  `\t\t\tgpios = <${book.spec(b.pin, ROLE_FLAGS.direct, ['board', 'buttons', i, 'pin'])}>;`,
                  `\t\t\tzephyr,code = <${codes[i]}>;`,
                  `\t\t};`,
              ]
            : [],
    )
    return {
        includes: [],
        nodes: [`/ {`, `\tremappr_buttons {`, `\t\tcompatible = "gpio-keys";`, ...keys, `\t};`, `};`],
        kconfig: [],
    }
}

/** A remappr,extra-input node per plain button: its engine position after the
 *  matrix keys', and its key's rect in the drawn layout. A pointer's and a
 *  gamepad's buttons have their positions from the firmware. A board with no
 *  matrix keys lists the codes on its keymap node instead. */
export function emitButtonPositions(
    config: ConfigKeymap,
    codes: string[],
    origin: Origin,
    diag: DiagnosticBag,
): PeripheralFragment {
    const buttons = config.board?.buttons ?? []
    const groups = buttonGroups(config)
    if (!groups.includes('plain')) return EMPTY
    const extra = buttons.flatMap((b, i) => {
        if (!codes[i] || groups[i] !== 'plain') return []
        const k = config.keyboard.keys[b.key]
        return [
            `\tbutton_${i}_key {`,
            `\t\tcompatible = "remappr,extra-input";`,
            `\t\tinput-code = <${codes[i]}>;`,
            ...(k ? rectOf(k, origin, diag, ['keyboard', 'keys', b.key]) : []),
            `\t};`,
        ]
    })
    return {
        includes: [],
        nodes: [`/ {`, `\t/* One engine position per button, after the matrix keys'. */`, ...extra, `};`],
        kconfig: [],
    }
}

/** remappr,slider nodes from board.sliders. */
export function emitSliders(config: ConfigKeymap, adc: AdcBook): PeripheralFragment {
    const sliders = config.board?.sliders
    if (!sliders || sliders.length === 0) return EMPTY
    const nodes: string[] = [`/ {`]
    sliders.forEach((s, i) => {
        const path = ['board', 'sliders', i]
        nodes.push(
            `\tslider_${i}: slider_${i} {`,
            `\t\tcompatible = "remappr,slider";`,
            `\t\tio-channels = <${adc.use(s.adc, [...path, 'adc'])}>;`,
            ...(s.function ? [`\t\tfunction = "${s.function}";`] : []),
            ...(s.deadband !== undefined ? [`\t\tdeadband = <${s.deadband}>;`] : []),
            ...(s.pollMs !== undefined ? [`\t\tpoll-ms = <${s.pollMs}>;`] : []),
            `\t};`,
        )
    })
    nodes.push(`};`)
    return { includes: [], nodes, kconfig: [] }
}

/** Zephyr analog-axis from board.analogAxes: a joystick's sticks and
 *  triggers, one ADC channel each. The reading is passed through unscaled
 *  (out = in range), as the firmware's joystick normalises it. */
export function emitAnalogAxes(config: ConfigKeymap, adc: AdcBook): PeripheralFragment {
    const a = config.board?.analogAxes
    if (!a) return EMPTY
    const nodes: string[] = [`/ {`, `\tanalog_axis {`, `\t\tcompatible = "analog-axis";`]
    if (a.pollMs !== undefined) nodes.push(`\t\tpoll-period-ms = <${a.pollMs}>;`)
    a.axes.forEach((x, i) => {
        const path = ['board', 'analogAxes', 'axes', i]
        nodes.push(
            `\t\taxis_${i} {`,
            `\t\t\tio-channels = <${adc.use(x.adc, [...path, 'adc'])}>;`,
            `\t\t\tin-min = <${dtInt(x.inMin)}>;`,
            `\t\t\tin-max = <${dtInt(x.inMax)}>;`,
            `\t\t\tout-min = <${dtInt(x.inMin)}>;`,
            `\t\t\tout-max = <${dtInt(x.inMax)}>;`,
            ...(x.deadzone !== undefined ? [`\t\t\tin-deadzone = <${x.deadzone}>;`] : []),
            ...(x.invert ? [`\t\t\tinvert-input;`] : []),
            `\t\t\tzephyr,axis = <INPUT_ABS_${x.axis.toUpperCase()}>;`,
            `\t\t};`,
        )
    })
    nodes.push(`\t};`, `};`)
    return { includes: [], nodes, kconfig: [] }
}

const dtInt = (n: number): string => (n < 0 ? `(${n})` : `${n}`)
const units = (u: number): number => Math.round(u * 100)
const macro = (s: string): string => s.toUpperCase().replace(/-/g, '_')

/** The four d-pad codes a hat's positions have, from its own on. */
const HAT_CODES = ['UP', 'DOWN', 'LEFT', 'RIGHT'].map((d) => `INPUT_BTN_DPAD_${d}`)

/** A hat drawn at a position reads the next three as down, left and right. */
function checkHats(config: ConfigKeymap, diag: DiagnosticBag): void {
    if (!nodeFunctions(config.node).includes('gamepad')) return
    const codeAt = (key: number) => config.board?.buttons?.find((b) => b.key === key)?.code
    config.board?.inputLayout?.controls.forEach((c, i) => {
        if (c.class !== 'hat' || c.position === undefined) return
        if (HAT_CODES.every((code, k) => codeAt(c.position! + k) === code)) return
        diag.error(
            `a hat's position is its up button (key ${c.position} here), and the next three are down, left and ` +
                `right: list DPAD_UP, DPAD_DOWN, DPAD_LEFT and DPAD_RIGHT in that order in board.buttons`,
            ['board', 'inputLayout', 'controls', i, 'position'],
        )
    })
}

/** remappr,input-layout from board.inputLayout: where a mouse's or joystick's
 *  inputs sit, for the app to draw (1/100 key-unit in the devicetree). On a
 *  keyboard with a pointer or a gamepad a control names the button it presses,
 *  and each of their buttons no control names is drawn where its key is: the
 *  firmware leaves out the ones the layout does not declare. */
export function emitInputLayout(config: ConfigKeymap, origin: Origin, diag: DiagnosticBag): PeripheralFragment {
    checkHats(config, diag)
    const composite = nodeFunctions(config.node).length > 1
    const buttons = config.board?.buttons ?? []
    const groups = buttonGroups(config)
    const { dx, dy } = composite ? origin : { dx: 0, dy: 0 }
    /** The pointer or gamepad button at a position, or -1. */
    const pressed = (position: number | undefined): number =>
        position === undefined ? -1 : buttons.findIndex((b, i) => b.key === position && groups[i] !== 'plain')
    const authored = config.board?.inputLayout
    const drawn = new Set(
        (authored?.controls ?? []).flatMap((c) =>
            c.position === undefined ? [] : c.class === 'hat' ? HAT_CODES.map((_, k) => c.position! + k) : [c.position],
        ),
    )
    const missing = buttons.flatMap((b, i) => (groups[i] !== 'plain' && !drawn.has(b.key) ? [i] : []))
    // With a pointer always: without the node the app gets eight keys for it.
    if (!authored && !missing.length && !(composite && nodeFunctions(config.node).includes('pointer'))) return EMPTY
    const l = authored ?? { controls: [] }
    const nodes: string[] = [`/ {`, `\tinput_layout {`, `\t\tcompatible = "remappr,input-layout";`]
    if (l.form) nodes.push(`\t\tform = <INPUT_FORM_${macro(l.form)}>;`)
    l.controls.forEach((c, i) => {
        nodes.push(
            `\t\tinput_${i} {`,
            `\t\t\tclass = <INPUT_CLASS_${macro(c.class)}>;`,
            ...(c.shape ? [`\t\t\tshape = <INPUT_SHAPE_${macro(c.shape)}>;`] : []),
            `\t\t\trect = <${[c.x + dx, c.y + dy, c.w, c.h].map((v) => dtInt(units(v))).join(' ')}>;`,
            ...(c.r ? [`\t\t\trot = <${dtInt(units(c.r))}>;`] : []),
            ...(pressed(c.position) >= 0
                ? [`\t\t\tpress = <&${buttonLabel(pressed(c.position))}>;`]
                : c.position !== undefined
                  ? [`\t\t\tposition = <${c.position}>;`]
                  : []),
            ...(c.label ? [`\t\t\tlabel = "${c.label.replace(/["\\]/g, '')}";`] : []),
            `\t\t};`,
        )
    })
    for (const i of missing) {
        const k = config.keyboard.keys[buttons[i].key]
        if (!k) continue
        nodes.push(
            `\t\tbutton_${i} {`,
            `\t\t\tclass = <INPUT_CLASS_BUTTON>;`,
            ...rectOf(k, origin, diag, ['keyboard', 'keys', buttons[i].key]).map((line) => `\t${line}`),
            `\t\t\tpress = <&${buttonLabel(i)}>;`,
            `\t\t};`,
        )
    }
    nodes.push(`\t};`, `};`)
    return { includes: ['#include <dt-bindings/remappr/input_layout.h>'], nodes, kconfig: [] }
}
