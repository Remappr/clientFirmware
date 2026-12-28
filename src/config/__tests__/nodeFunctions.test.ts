// pattern-check: skip — tests of the function list, the position rule and the composite tables.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import type { SensorInfo } from '../../devices/types'
import { TableId } from '../compilers/remappr/blobWriter'
import { matrixKeyCount } from '../compilers/remappr/boardInputs'
import { DecodeCode, decodeRemapprBlob, readBlobFrames } from '../compilers/remappr/decode'
import { isDeviceConfig, parseDeviceConfig } from '../device'
import { serializeDeviceJson, toDeviceJson } from '../deviceJson'
import { DiagnosticBag } from '../diagnostics'
import { buildRemapprBlob } from '../compilers/remappr/index'
import { parseKeymap, safeParseSurface } from '../index'
import { buttonPlan, nodeFunctions } from '../positions'
import { serializeKeymap, toSurfaceObject } from '../serialize'
import type { ConfigKeymap, NodeFunction } from '../types'

const text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'deviceJson', 'trackball-pad.v2.json'), 'utf8')
type Doc = Record<string, any>
const file = (edit: (d: Doc) => void = () => {}): string => {
    const d = JSON.parse(text)
    edit(d)
    return JSON.stringify(d)
}
const part = (index: number, cls: SensorInfo['cls'], channels: number): SensorInfo => ({
    index, cls, model: cls, channels, io: [], settings: [], procedures: [], metrics: [],
})
const PARTS = [part(0, 'matrix', 1), part(1, 'pointer', 1), part(2, 'analog', 2)]
const compile = (c: ConfigKeymap, opts: Partial<Parameters<typeof buildRemapprBlob>[1]> = {}) =>
    buildRemapprBlob(c, { configVersion: 1, ...opts })
const frame = (blob: Uint8Array, id: number) => {
    const f = readBlobFrames(blob).frames.find((t) => t.id === id)
    return f && { version: f.version, bytes: Array.from(blob.subarray(f.start, f.end)) }
}
const ALL: NodeFunction[] = ['keyboard', 'pointer', 'gamepad']

describe('the function list', () => {
    const node = (n: object) => JSON.stringify({ remappr: 2, name: 'x', node: n, keys: [[0, 0]], layers: { base: ['A'] } })
    const issues = (n: object) => {
        const r = safeParseSurface(node(n))
        return r.success ? [] : r.error.issues.map((i) => [i.path.join('.'), i.message])
    }

    it.each([
        [['keyboard', 'pointer'], 'keyboard'],
        [['gamepad', 'keyboard'], 'keyboard'],
        [['pointer'], 'mouse'],
        [['gamepad'], 'joystick'],
    ])('%j is a %s', (functions, personality) => {
        const c = parseKeymap(node({ functions }))
        expect(c.node).toEqual({ functions, personality })
        expect(nodeFunctions(c.node)).toEqual(functions)
        expect(JSON.parse(serializeKeymap(c)).node).toEqual({ functions })
        expect(parseKeymap(node({ functions, personality })).node).toEqual(c.node)
    })

    it.each([
        [undefined, ['keyboard']],
        [{}, ['keyboard']],
        [{ personality: 'mouse' as const }, ['pointer']],
        [{ personality: 'joystick' as const }, ['gamepad']],
        [{ personality: 'dongle' as const }, []],
    ])('without a list, %j has %j', (n, functions) => {
        expect(nodeFunctions(n)).toEqual(functions)
    })

    it('refuses an empty list', () => {
        expect(issues({ functions: [] })).toEqual([['node.functions', expect.stringContaining('name at least one')]])
    })
    it('refuses a function listed twice', () => {
        expect(issues({ functions: ['keyboard', 'pointer', 'pointer'] })).toEqual([['node.functions.2', expect.stringContaining('list each function once')]])
    })
    it('refuses a pointer and a gamepad with no keyboard', () => {
        expect(issues({ functions: ['pointer', 'gamepad'] })).toEqual([['node.functions', expect.stringContaining('add "keyboard"')]])
    })
    it('refuses a list on a dongle', () => {
        expect(issues({ personality: 'dongle', functions: ['keyboard'] })).toEqual([['node.functions', expect.stringContaining('remove node.functions')]])
    })
    it('refuses a personality that disagrees', () => {
        expect(issues({ personality: 'mouse', functions: ['keyboard', 'pointer'] })).toEqual([['node.personality', expect.stringContaining('makes this node a "keyboard"')]])
    })

    it('reads a settings-only file by its list', () => {
        const doc = { remappr: 2, name: 'M', node: { functions: ['pointer'] }, mouse: { cpi: 800 } }
        expect(isDeviceConfig(doc)).toBe(true)
        expect(parseDeviceConfig(JSON.stringify(doc))).toMatchObject({ personality: 'mouse', mouse: { cpi: 800 } })
        // A refused list goes to the keymap schema, which names it.
        expect(isDeviceConfig({ ...doc, node: { functions: ['pointer'], personality: 'joystick' } })).toBe(false)
    })
})

describe('the position rule', () => {
    const B = (n: string) => `INPUT_BTN_${n}`

    it('puts eight pointer buttons after the matrix, plain ones next, the gamepad last', () => {
        const codes = [B('SOUTH'), undefined, B('TASK'), 'INPUT_KEY_A', B('LEFT'), B('DPAD_LEFT')]
        expect(buttonPlan(ALL, 4 + 8 + 2 + 2, codes)).toEqual({ matrix: 4, pointer: 4, gamepad: 14, keys: [14, 12, 11, 13, 4, 15] })
    })
    it('puts the plain buttons first on a board with no matrix', () => {
        expect(buttonPlan(ALL, 2 + 8 + 1, [undefined, B('EAST'), 'INPUT_KEY_A', B('RIGHT')])).toEqual({ matrix: 0, pointer: 2, gamepad: 10, keys: [0, 10, 1, 3] })
    })
    it('moves nothing for a gamepad, whose codes are plain without the function', () => {
        const codes = [undefined, B('SOUTH')]
        expect(buttonPlan(['keyboard', 'gamepad'], 6, codes).keys).toEqual([4, 5])
        expect(buttonPlan(['keyboard', 'pointer'], 14, codes)).toEqual({ matrix: 4, pointer: 4, keys: [12, 13] })
    })
    it('keeps the last-keys rule of a node with one function', () => {
        for (const f of ALL) expect(buttonPlan([f], 6, [B('SOUTH'), B('LEFT')])).toEqual({ matrix: 4, keys: [4, 5] })
    })
    it('is what board-gen counts its matrix keys by', () => {
        const c = parseKeymap(text)
        const ok = new DiagnosticBag()
        expect(matrixKeyCount(c, ok)).toBe(4)
        expect(ok.all).toEqual([])
        c.board!.buttons![1].key = 5
        const bad = new DiagnosticBag()
        matrixKeyCount(c, bad)
        expect(bad.errors.map((e) => [e.path.join('.'), e.message])).toEqual([
            ['board.buttons.1.key', expect.stringContaining('is key 5, not key 4')],
        ])
    })
})

describe('a keyboard, trackball and gamepad file', () => {
    const c = parseKeymap(text)

    it('gets a key for each missing pointer button, and every index follows', () => {
        expect(c.keyboard.keys).toHaveLength(16)
        expect(c.board!.buttons!.map((b) => b.key)).toEqual([12, 4, 5, 7, 13, 14, 15])
        expect(c.layers[0].bindings[7]).toMatchObject({ type: 'key_press' })
        expect(c.layers[0].bindings.map((b, i) => (b.type === 'transparent' ? -1 : i)).filter((i) => i >= 0)).toEqual([0, 1, 2, 3, 7, 12, 14])
        expect(c.combos![0].keys).toEqual([4, 13])
        expect(c.holdTaps![0].holdTriggerKeyPositions).toEqual([2, 12])
        expect(c.layers[1].rgb).toEqual({ 0: '#ff0000', 13: '#00ff00' })
        expect(c.keyboard.lighting!.perKey).toEqual({ 15: '#0000ff' })
    })

    it('lifts back to the same file, and loads the same again', () => {
        const again = serializeDeviceJson(c)
        const lifted = JSON.parse(again)
        const source = JSON.parse(text)
        for (const k of ['node', 'board', 'keys', 'combos', 'holdTaps', 'lighting', 'mouse', 'joystick', 'actionBindings'])
            expect(lifted[k], k).toEqual(source[k])
        expect(parseKeymap(again)).toEqual(c)
        expect(parseKeymap(serializeKeymap(c))).toEqual(c)
    })

    it('keeps all eight in the file when an unpressed one holds something', () => {
        const held = structuredClone(c)
        held.layers[0].bindings[6] = c.layers[0].bindings[0]
        const lifted = JSON.parse(serializeDeviceJson(held))
        expect(lifted.keys).toHaveLength(16)
        expect(parseKeymap(serializeDeviceJson(held)).layers).toEqual(held.layers)
        expect(parseKeymap(serializeDeviceJson(held)).combos).toEqual(held.combos)
    })

    it('fills a ball with no buttons after a grid of keys left out', () => {
        const ball = parseKeymap(
            JSON.stringify({
                remappr: 2, name: 'Ball', node: { functions: ['keyboard', 'pointer'] },
                board: { matrix: { rows: ['P0.11'], cols: ['P0.24', 'P0.25'] } }, layers: { base: ['A', 'B'] },
            }),
        )
        expect(ball.keyboard.keys).toHaveLength(10)
        const lifted = JSON.parse(serializeDeviceJson(ball, { keys: 'grid' }))
        expect(lifted.keys).toBeUndefined()
        expect(parseKeymap(JSON.stringify(lifted))).toEqual(ball)
    })

    it('leaves buttons out of order alone, for the compile to name', () => {
        const bad = parseKeymap(file((d) => { d.board.buttons[1].key = 5; d.board.buttons[2].key = 4 }))
        expect(bad.keyboard.keys).toHaveLength(11)
        expect(compile(bad).diagnostics.filter((d) => d.level === 'error').map((d) => d.path.slice(0, 2).join('.'))).toContain('board.buttons')
    })

    it('compiles to one blob with every table, the actions at their positions', () => {
        const { blob, diagnostics, usage } = compile(c, { parts: PARTS })
        expect(diagnostics).toEqual([])
        expect(frame(blob, TableId.Personality)!.bytes[0]).toBe(1)
        expect(frame(blob, TableId.Mouse)).toBeDefined()
        // u8 hat, u8 count, then { input, axis }: decode_joystick.c, version 2.
        expect(frame(blob, TableId.Joystick)).toEqual({ version: 2, bytes: [4, 2, 0, 0, 1, 1] })
        const rec = (pos: number, kind: number, code: number, arg0 = 0) => [pos, 0, kind, 0, code, 0, arg0 & 0xff, arg0 >> 8, 0, 0]
        expect(frame(blob, TableId.ActionBinding)!.bytes).toEqual([
            3, 0, 16, 0, ...rec(0, 18, 2, 0x8001), ...rec(4 + 3, 7, 1), ...rec(13 + 1, 16, 12),
        ])
        expect(usage.resources.find((u) => u.table === TableId.ActionBinding)?.used).toBe(3)
    })

    it('names each axis whose shaping it cannot place, and writes the rest', () => {
        const { blob, diagnostics } = compile(c)
        expect(diagnostics).toEqual([
            expect.objectContaining({ level: 'warn', path: ['node', 'joystick', 'axes', 1], message: expect.stringContaining('left out') }),
        ])
        expect(frame(blob, TableId.Joystick)!.version).toBe(2)
    })

    it('reads back into the same fields when the device says what it is', () => {
        const { blob } = compile(c, { parts: PARTS })
        const known = { functions: ALL, blocks: { pointer: 4, gamepad: 13 } }
        const d = decodeRemapprBlob(blob, known)
        expect(d.code).toBe(DecodeCode.OK)
        expect(d.config!.node).toEqual({
            functions: ALL, personality: 'keyboard', mouse: c.node!.mouse, joystick: c.node!.joystick,
        })
        expect(d.config!.actionBindings).toEqual(c.actionBindings)
        const again = compile(d.config!, { parts: PARTS, blocks: known.blocks })
        expect(again.diagnostics).toEqual([])
        for (const id of [TableId.Joystick, TableId.ActionBinding, TableId.Mouse, TableId.Sensor])
            expect(frame(again.blob, id), `table ${id}`).toEqual(frame(blob, id))
    })

    it('round-trips a blob read with nothing else known through a file', () => {
        const { blob } = compile(c, { parts: PARTS })
        const read = decodeRemapprBlob(blob).config!
        expect(read.node!.functions).toEqual(['keyboard', 'gamepad'])
        expect(read.actionBindings).toHaveLength(3)
        const back = parseKeymap(JSON.stringify(toDeviceJson(toSurfaceObject(read))))
        expect(back.keyboard.keys).toHaveLength(16)
        expect(back.node).toEqual(read.node)
        const a = compile(read, { parts: PARTS })
        expect(compile(back, { parts: PARTS }).blob).toEqual(a.blob)
        expect(frame(a.blob, TableId.ActionBinding)).toEqual(frame(blob, TableId.ActionBinding))
        expect(frame(a.blob, TableId.Joystick)).toEqual(frame(blob, TableId.Joystick))
    })

    it('drops an axis the user removed instead of carrying its shaping', () => {
        const { blob } = compile(c, { parts: PARTS })
        const less = structuredClone(c)
        less.node!.joystick!.axes!.pop()
        const saved = compile(less, { parts: PARTS, carryFrom: blob }).blob
        expect(saved).toEqual(compile(less, { parts: PARTS }).blob)
        // Without the part list the compile writes no shaping: the device's stays.
        expect(frame(compile(c, { carryFrom: blob }).blob, TableId.Sensor)).toEqual(frame(blob, TableId.Sensor))
    })

    it('refuses a position named twice', () => {
        const twice = structuredClone(c)
        twice.actionBindings!.push({ position: 7, action: { kind: 'none' } })
        expect(compile(twice, { parts: PARTS }).diagnostics).toEqual([
            expect.objectContaining({ level: 'error', message: expect.stringContaining('position 7 has two actions') }),
        ])
    })

    it('refuses button actions it cannot place', () => {
        const noBoard = structuredClone(c)
        delete noBoard.board
        expect(compile(noBoard, { parts: PARTS }).diagnostics.map((d) => d.path.join('.'))).toEqual([
            'node.mouse.buttonActions', 'node.joystick.buttonActions',
        ])
        const noPad = parseKeymap(file((d) => (d.node.functions = ['keyboard', 'pointer'])))
        expect(compile(noPad, { parts: PARTS }).diagnostics.map((d) => d.message)).toEqual([expect.stringContaining('add "gamepad"')])
    })
})

describe('a node without a list', () => {
    it('keeps a keyboard, mouse or joystick file as it was', () => {
        for (const personality of [undefined, 'keyboard', 'mouse', 'joystick'] as const) {
            const c = parseKeymap(
                file((d) => {
                    d.node = personality ? { personality } : {}
                    d.board.buttons = [{ key: 9, pin: 'P1.01', code: 'LEFT' }, { key: 10, pin: 'P1.02', code: 'SOUTH' }]
                    delete d.actionBindings
                }),
            )
            expect(c.keyboard.keys).toHaveLength(11)
            expect(c.node!.functions).toBeUndefined()
            expect(c.node!.personality).toBe(personality)
            const { blob } = compile(c, { parts: PARTS })
            expect(frame(blob, TableId.Joystick)).toEqual({ version: 1, bytes: [4, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 3, 0, 0, 0, 0] })
            expect(frame(blob, TableId.ActionBinding)!.bytes.slice(0, 6)).toEqual([1, 0, 40, 0, 1, 0])
            expect(decodeRemapprBlob(blob).config!.node?.joystick).toBeUndefined()
        }
    })
})
