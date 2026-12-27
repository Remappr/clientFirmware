// pattern-check: skip — test fixture: the replies of a keyboard with a trackball and gamepad controls
//
// A keyboard node with a trackball and gamepad controls, as the firmware's
// rigs build it (remappr-firmware tests/rigs/trackball and tests/rigs/gamepad,
// nucleo_u5a5zj_q.overlay on the 14-key shield remappr_bench14).
//
// Positions: 14 matrix keys, the eight buttons of a pointer (the ball has
// three), then the gamepad's eight. GET_KEY_LAYOUT puts every position without
// a place in a row under the board; GET_INPUT_LAYOUT lists the matrix keys and
// what the devicetree declares, a button by the position of its `press`.
import type { DiscoveryResult } from './discovery'
import type { InputLayout } from './inputLayout'
import {
    Cmd,
    INPUT_NONE,
    InputClass,
    InputForm,
    InputShape,
    InputVerb,
    KeyboardVerb,
    type InputLayoutEntry,
    Namespace,
    parseLimits,
    SensorVerb,
    Status,
} from './protocol'
import type { RemapprRpc } from './rpc'
import { plainMutations } from './plainRpc.fixture'

export const MATRIX = 14
export const POINTER_BASE = MATRIX
export const PAD_BASE = POINTER_BASE + 8
/** Position of each declared button. */
export const POS = {
    left: POINTER_BASE,
    right: POINTER_BASE + 1,
    middle: POINTER_BASE + 2,
    a: PAD_BASE,
    b: PAD_BASE + 1,
    click: PAD_BASE + 2,
    start: PAD_BASE + 3,
    up: PAD_BASE + 4,
    down: PAD_BASE + 5,
    dpadLeft: PAD_BASE + 6,
    dpadRight: PAD_BASE + 7,
} as const

type Rect = [x: number, y: number, w: number, h: number]

/** The shield's keys: rows of 3, 3, 4 and 4. */
const MATRIX_RECTS: Rect[] = [3, 3, 4, 4].flatMap((n, row) =>
    Array.from({ length: n }, (_, col): Rect => [col * 100, row * 100, 100, 100]),
)

/** GET_KEY_LAYOUT's rects for `count` positions. */
export const keyRects = (count: number): Rect[] => [
    ...MATRIX_RECTS,
    ...Array.from({ length: count - MATRIX }, (_, i): Rect => [i * 100, 425, 100, 100]),
]

const entry = (
    cls: number,
    shape: number,
    ordinal: number,
    [x, y, w, h]: Rect,
    position: number = INPUT_NONE,
): InputLayoutEntry => ({
    cls,
    shape,
    inputId: (cls << 8) | ordinal,
    position,
    x,
    y,
    w,
    h,
    rot: 0,
    rotx: x + w / 2,
    roty: y + h / 2,
})

const KEYS = MATRIX_RECTS.map((r, p) => entry(InputClass.KEY, InputShape.KEY, p, r, p))

const BALL = [
    entry(InputClass.BUTTON, InputShape.AUTO, 0, [450, 0, 100, 100], POS.left),
    entry(InputClass.BUTTON, InputShape.AUTO, 1, [650, 0, 100, 100], POS.right),
    entry(InputClass.BUTTON, InputShape.AUTO, 2, [550, 0, 100, 100], POS.middle),
    entry(InputClass.SENSOR, InputShape.SENSOR, 0, [500, 100, 200, 200]),
]

const PAD = [
    entry(InputClass.STICK, InputShape.STICK, 0, [800, 0, 170, 170], POS.click),
    entry(InputClass.HAT, InputShape.DPAD, 0, [800, 200, 180, 180], POS.up),
    entry(InputClass.BUTTON, InputShape.ROUND, 3, [1080, 80, 75, 75], POS.a),
    entry(InputClass.BUTTON, InputShape.ROUND, 4, [1160, 0, 75, 75], POS.b),
    entry(InputClass.BUTTON, InputShape.ROUND, 5, [1080, 240, 75, 75], POS.start),
]

const layout = (...entries: InputLayoutEntry[]): InputLayout => ({
    form: InputForm.PERSONALITY,
    entries,
})

/** The three images: the keys alone, with the ball, with the gamepad too. */
export const IMAGES = {
    keyboard: { count: MATRIX, layout: layout(...KEYS), namespaces: [] },
    trackball: { count: PAD_BASE, layout: layout(...KEYS, ...BALL), namespaces: [Namespace.MOUSE] },
    gamepad: {
        count: PAD_BASE + 8,
        layout: layout(...KEYS, ...BALL, ...PAD),
        namespaces: [Namespace.MOUSE, Namespace.JOYSTICK, Namespace.SENSOR],
    },
    /** The same on a board that declares no layout: every position is a key. */
    undeclared: {
        count: PAD_BASE + 8,
        layout: layout(
            ...keyRects(PAD_BASE + 8).map((r, p) => entry(InputClass.KEY, InputShape.KEY, p, r, p)),
        ),
        namespaces: [Namespace.MOUSE, Namespace.JOYSTICK, Namespace.SENSOR],
    },
} as const

export type Image = keyof typeof IMAGES

/** REMAPPR_FN_* of a keyboard with a USB mouse interface: set for mouse keys
 *  too, so it does not say the node has a pointer. */
const FN_KEYS_AND_POINTER = 0x0f

/** What discover() resolves to for `image`. `list: false` = firmware from
 *  before the namespace list. */
export function compositeDiscovery(
    image: Image,
    opts: { list?: boolean; hasActive?: boolean; features?: number } = {},
): DiscoveryResult {
    const own = IMAGES[image].namespaces
    const namespaces = [Namespace.COMMON, Namespace.KEYBOARD, ...own, Namespace.INPUT]
    // The pointer function wires the report rate.
    const common = own.length ? [Cmd.GET_RATE_LIMITS, Cmd.SET_REPORT_RATE] : [Cmd.GET_DEVICE_INFO]
    const verbs = (vs: number[]) => vs.map((verb) => ({ verb, flags: 0, minArg: 0 }))
    const list = opts.list ?? true
    const limits = new Uint8Array(16)
    const dv = new DataView(limits.buffer)
    dv.setUint16(0, 48, true)
    dv.setUint16(8, 8192, true)
    dv.setUint32(12, opts.features ?? 0, true)
    return {
        protoMax: 2,
        deviceInfo: { hasActive: opts.hasActive ?? false, configVersion: 1, protoMax: 2 },
        limits: parseLimits(limits),
        personality: {
            personality: 1,
            namespaces: list ? namespaces.map((namespace) => ({ namespace, verbMask: 0 })) : [],
            hwCaps: 0,
            functionBits: FN_KEYS_AND_POINTER,
        },
        ...(list
            ? { manifest: { namespaces: [{ namespace: Namespace.COMMON, nsVersion: 1, verbs: verbs(common) }] } }
            : {}),
    } as unknown as DiscoveryResult
}

/** Calls the fake device got on its own verbs (not the discovery reads). */
export interface SeenCall {
    ns: number
    verb: number
    arg?: Uint8Array
    opts?: { targetNode?: number; member?: number }
}

/** A fake device serving `image`'s geometry; every other verb goes to
 *  `answer`, or ERR_CMD. */
export function compositeRpc(
    image: Image,
    answer: (c: SeenCall) => Uint8Array | undefined = () => undefined,
): { rpc: RemapprRpc; calls: SeenCall[] } {
    const { count, layout: inputs } = IMAGES[image]
    const calls: SeenCall[] = []
    const rects = keyRects(count)
    const u16 = (arg?: Uint8Array): number => (arg ? arg[0]! | (arg[1]! << 8) : 0)
    const reply = (c: SeenCall): Uint8Array | undefined => {
        const { ns, verb, arg } = c
        if (ns === Namespace.KEYBOARD && verb === KeyboardVerb.GET_KEYMAP_BOUNDS)
            return Uint8Array.of(8, 1, count, 0)
        if (ns === Namespace.KEYBOARD && verb === KeyboardVerb.GET_KEY_LAYOUT) {
            const start = u16(arg)
            const page = rects.slice(start, start + 3)
            const words = page.flatMap(([x, y, w, h]) => [0, x, y, w, h, 0, x + w / 2, y + h / 2])
            return Uint8Array.of(count, 0, start, 0, page.length, ...words.flatMap((v) => [v & 0xff, v >> 8]))
        }
        if (ns === Namespace.INPUT && verb === InputVerb.GET_INPUT_LAYOUT) {
            const start = u16(arg)
            const page = inputs.entries.slice(start, start + 2)
            const total = inputs.entries.length
            return Uint8Array.of(
                1, inputs.form, total, 0, start, 0, page.length,
                ...page.flatMap((e) => [
                    e.cls,
                    e.shape,
                    ...[e.inputId, e.position, e.x, e.y, e.w, e.h, e.rot, e.rotx, e.roty].flatMap((v) => [
                        v & 0xff,
                        (v >> 8) & 0xff,
                    ]),
                ]),
            )
        }
        calls.push(c)
        return answer(c)
    }
    const callUniversalPlain = async (
        ns: number,
        verb: number,
        arg?: Uint8Array,
        opts?: SeenCall['opts'],
    ) => {
        const data = reply({ ns, verb, arg, opts })
        return data
            ? { status: Status.OK, data }
            : { status: Status.ERR_CMD, data: new Uint8Array() }
    }
    const rpc = plainMutations({
        callUniversalPlain,
        callPlain: (cmd: number, arg?: Uint8Array) => callUniversalPlain(Namespace.COMMON, cmd, arg),
        onClosed: () => () => undefined,
        subscribeInput: () => () => undefined,
        close: async () => undefined,
    })
    return { rpc: rpc as unknown as RemapprRpc, calls }
}

/** GET_PARTS: a battery, then two analog parts of two channels each (the
 *  rig's stick, and a second one no config entry names). */
export const partsReply = ({ ns, verb }: SeenCall): Uint8Array | undefined => {
    if (ns !== Namespace.SENSOR || verb !== SensorVerb.GET_SENSORS) return undefined
    const part = (index: number, cls: number, channels: number) => [index, cls, 0, 0, channels, 0, 0, 0, 0, 0]
    return Uint8Array.of(2, 3, 3, ...part(0, 1, 1), ...part(1, 4, 2), ...part(2, 4, 2))
}

/** Serve READ_CONFIG_CHUNK from `blob`. */
export const readsBlob =
    (blob: Uint8Array) =>
    ({ ns, verb, arg }: SeenCall): Uint8Array | undefined => {
        if (ns !== Namespace.COMMON || verb !== Cmd.READ_CONFIG_CHUNK || !arg) return undefined
        const dv = new DataView(arg.buffer, arg.byteOffset, arg.byteLength)
        const off = dv.getUint32(0, true)
        return blob.slice(off, off + dv.getUint16(4, true))
    }

