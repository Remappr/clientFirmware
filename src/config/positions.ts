// Pattern check: no GoF pattern (-) — rejected — pure functions over a config, no variants to abstract.
//
// A node with several functions: which it has, and which key each button is.
// Key index = firmware position (app/remappr/src/node/keyboard/kb_internal.h):
//
//   1. the keymap node's keys: the matrix, or on a board without one the plain
//      buttons (its extra-input-codes)
//   2. with a pointer: its EIGHT buttons in HID order, whichever the board has
//   3. the plain buttons of a board with a matrix (remappr,extra-input)
//   4. with a gamepad: its buttons
//
// Plain and gamepad buttons go in board.buttons order. A button's `code` says
// which group it is in; on a node with one function they are all plain.
import type { DiagnosticBag } from './diagnostics'
import type { ConfigKeymap, ConfigNode, NodeFunction } from './types'

export const NODE_FUNCTIONS = ['keyboard', 'pointer', 'gamepad'] as const

/** The personality each function gives a node, the first match winning. */
const PERSONALITY = { keyboard: 'keyboard', pointer: 'mouse', gamepad: 'joystick' } as const

/** The personality a function list implies; undefined for an empty one. */
export function personalityOf(functions: readonly NodeFunction[]): ConfigNode['personality'] {
    const first = NODE_FUNCTIONS.find((f) => functions.includes(f))
    return first && PERSONALITY[first]
}

/** The functions a node has: its list, else what its personality means (none
 *  for a dongle; a keyboard when it names neither). */
export function nodeFunctions(node: Pick<ConfigNode, 'functions' | 'personality'> | undefined): readonly NodeFunction[] {
    if (node?.functions) return node.functions
    const personality = node?.personality ?? 'keyboard'
    return NODE_FUNCTIONS.filter((f) => PERSONALITY[f] === personality)
}

/** Why a function list is refused, with the path under `node`; none when it is fine. */
export function functionListProblems(
    node: Pick<ConfigNode, 'functions' | 'personality'>,
): { path: (string | number)[]; message: string }[] {
    const { functions, personality } = node
    if (!functions) return []
    if (personality === 'dongle')
        return [{ path: ['functions'], message: 'a dongle has no functions of its own: remove node.functions' }]
    if (functions.length === 0)
        return [{ path: ['functions'], message: 'name at least one of "keyboard", "pointer", "gamepad", or remove node.functions' }]
    const twice = functions.findIndex((f, i) => functions.indexOf(f) !== i)
    if (twice >= 0) return [{ path: ['functions', twice], message: `"${functions[twice]}" is listed twice: list each function once` }]
    if (functions.length === 2 && !functions.includes('keyboard'))
        return [
            {
                path: ['functions'],
                message: 'a pointer and a gamepad share a node only with a keyboard: add "keyboard", or make two nodes',
            },
        ]
    const derived = personalityOf(functions)
    if (personality !== undefined && personality !== derived)
        return [
            {
                path: ['personality'],
                message: `node.functions makes this node a "${derived}", not a "${personality}": remove node.personality, or change the list`,
            },
        ]
    return []
}

/** The pointer's buttons in HID order (firmware mouse.c). */
export const POINTER_BUTTON_CODES = ['LEFT', 'RIGHT', 'MIDDLE', 'BACK', 'FORWARD', 'SIDE', 'EXTRA', 'TASK'].map(
    (n) => `INPUT_BTN_${n}`,
)
/** INPUT_BTN_SOUTH .. INPUT_BTN_THUMBR with their aliases, and the d-pad (firmware JOYSTICK_CODE). */
const GAMEPAD_CODE = /^INPUT_BTN_(SOUTH|EAST|NORTH|WEST|[ABCXYZ]|T[LR]2?|SELECT|START|MODE|THUMB[LR]|DPAD_(UP|DOWN|LEFT|RIGHT))$/

/** Where a pointer's and a gamepad's buttons start among a node's positions. */
export interface NodeBlocks {
    pointer?: number
    gamepad?: number
}

/** Whose button a code is on a node with these functions; a plain one is a key. */
export function buttonGroup(functions: readonly NodeFunction[], code: string | undefined): 'pointer' | 'gamepad' | 'plain' {
    if (functions.length < 2 || !code) return 'plain'
    if (functions.includes('pointer') && POINTER_BUTTON_CODES.includes(code)) return 'pointer'
    return functions.includes('gamepad') && GAMEPAD_CODE.test(code) ? 'gamepad' : 'plain'
}

export interface ButtonPlan extends NodeBlocks {
    /** Keys before the first button; below 0 when there are more buttons than keys. */
    matrix: number
    /** The key each board.buttons entry has to be. */
    keys: number[]
}

/** The position rule above, for `keyCount` keys and the buttons' `codes`. */
export function buttonPlan(
    functions: readonly NodeFunction[],
    keyCount: number,
    codes: readonly (string | undefined)[],
): ButtonPlan {
    const composite = functions.length > 1
    const pointer = composite && functions.includes('pointer')
    const gamepad = composite && functions.includes('gamepad')
    const groups = codes.map((c) => buttonGroup(functions, c))
    const pads = groups.filter((g) => g === 'gamepad').length
    const plain = groups.filter((g) => g === 'plain').length
    const slots = pointer ? POINTER_BUTTON_CODES.length : 0
    const matrix = keyCount - plain - slots - pads
    const base = matrix > 0 ? matrix : plain
    let nextPlain = matrix > 0 ? matrix + slots : matrix
    let nextPad = keyCount - pads
    return {
        matrix,
        ...(pointer ? { pointer: base } : {}),
        ...(gamepad ? { gamepad: nextPad } : {}),
        keys: codes.map((c, i) => {
            if (groups[i] === 'pointer') return base + POINTER_BUTTON_CODES.indexOf(c!)
            return groups[i] === 'gamepad' ? nextPad++ : nextPlain++
        }),
    }
}

/** The config's button plan; a button that is another key than it has to be is an error. */
export function checkButtonOrder(config: ConfigKeymap, diag: DiagnosticBag): ButtonPlan {
    const buttons = config.board?.buttons ?? []
    const functions = nodeFunctions(config.node)
    const plan = buttonPlan(functions, config.keyboard.keys.length, buttons.map((b) => b.code))
    buttons.forEach((b, i) => {
        const key = plan.keys[i]
        if (b.key === key) return
        diag.error(
            functions.length > 1
                ? `button ${i} is key ${b.key}, not key ${key}: after the matrix keys come the pointer's eight ` +
                      `buttons (left, right, middle, back, forward, side, extra, task), then the other buttons, ` +
                      `then the gamepad's, the last two in board.buttons order`
                : `button ${i} is key ${b.key}; buttons must be the last keys, in ` +
                      `board.buttons order (key ${key} here), since their engine ` +
                      `positions follow the matrix keys'`,
            ['board', 'buttons', i, 'key'],
        )
    })
    const have = config.keyboard.keys.length
    if (plan.matrix < 0 && functions.length > 1 && buttons.every((b, i) => b.key === plan.keys[i]))
        diag.error(
            `the buttons of this node take ${have - plan.matrix} keys (a pointer always eight), and it has ${have}`,
            ['keyboard', 'keys'],
        )
    return plan
}
