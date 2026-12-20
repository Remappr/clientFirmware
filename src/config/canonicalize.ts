// pattern-check: skip — pure functions over a JSON document, no abstraction.
//
// Minimal canonical device JSON (boards plan §5 item 8): what a catalog file
// or a "save to source" writes. No nulls, empty containers, disabled feature
// blocks, legacy spellings or timestamps; defaults the build supplies itself
// and (with a controller) facts the controller already carries are left out;
// keys sorted. `hardwareHash` runs `pruneEmpty` and `boardWithDefaults`
// over its view, so stripping never changes the hash.
import type { ControllerEntry } from './boards/types'
import { nameAsProduct } from './compilers/remappr/boardController'
import { migrateBoardFields } from './controller'
import type { ConfigBoard, ConfigKeymap, DiodeDirection } from './types'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Keymap content: only null/undefined fields go; an empty list or `{}` here
 *  can be data (a layer with no bindings), so it stays. */
const KEEP_TOP = new Set([
    'layers',
    'combos',
    'tapDances',
    'macros',
    'modMorphs',
    'holdTaps',
    'conditionalLayers',
    'keyOverrides',
    'leaderSequences',
    'actionBindings',
    'autocorrect',
    'altRepeat',
])
/** Written first, in this order; every other key follows, sorted. */
const HEADER = ['schemaVersion', 'kind', 'meta'] as const

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

function sortKeys(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sortKeys)
    if (!isObj(v)) return v
    return Object.fromEntries(
        Object.keys(v)
            .sort(cmp)
            .map((k) => [k, sortKeys(v[k])]),
    )
}

/** Drops null/undefined fields only. */
function tidy(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(tidy)
    if (!isObj(v)) return v
    return Object.fromEntries(
        Object.entries(v)
            .filter(([, x]) => x != null)
            .map(([k, x]) => [k, tidy(x)]),
    )
}

/**
 * Drops null/undefined fields, empty arrays and objects, and a block that
 * only says `{ enabled: false }`, bottom-up; undefined when nothing is left.
 * List elements stay (their order is data), pruned inside.
 */
export function pruneEmpty(v: unknown): unknown {
    if (Array.isArray(v)) {
        const a = v.map((x) => pruneEmpty(x) ?? x)
        return a.length ? a : undefined
    }
    if (isObj(v)) {
        const e = Object.entries(v)
            .map(([k, x]) => [k, pruneEmpty(x)] as const)
            .filter(([, x]) => x !== undefined)
        if (!e.length || (e.length === 1 && e[0][0] === 'enabled' && e[0][1] === false)) return undefined
        return Object.fromEntries(e)
    }
    return v ?? undefined
}

/** The diode direction a board with none of its own gets (boardMatrix.ts). */
function inheritedDiode(config: ConfigKeymap): string {
    const ks = config.keyboard.hardware?.kscan
    return (ks?.type === 'matrix' ? ks.diodeDirection : undefined) ?? config.keyboard.matrix?.diodeDirection ?? 'col2row'
}

/** `board` with the schema defaults left out: `matrix.diode` when it is the one the board would get anyway. */
export function boardWithoutDefaults(config: ConfigKeymap): ConfigBoard | undefined {
    const b = config.board
    const m = b?.matrix
    if (!b || !m || m.diode !== inheritedDiode(config)) return b
    const { diode: _d, ...matrix } = m
    return { ...b, matrix }
}

/** `board` as the build sees it: the diode direction always written out. What
 *  `hardwareHash` reads, so leaving a default out or in is no change. */
export function boardWithDefaults(config: ConfigKeymap): ConfigBoard | undefined {
    const b = config.board
    if (!b?.matrix) return b
    return { ...b, matrix: { ...b.matrix, diode: b.matrix.diode ?? (inheritedDiode(config) as DiodeDirection) } }
}

/** `board` without a USB product that only repeats the name board-gen would use
 *  anyway (nameAsProduct): a default, so no change to the hash either. */
export function withoutNameProduct(board: ConfigBoard | undefined, config: ConfigKeymap): ConfigBoard | undefined {
    const usb = board?.usb
    if (!board || !usb?.product || usb.product !== nameAsProduct(config)) return board
    const { product: _p, ...rest } = usb
    const { usb: _u, ...b } = board
    return Object.keys(rest).length ? { ...b, usb: rest } : b
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))

/** `board` without the facts the controller carries and the device repeats unchanged. */
function withoutInherited(board: ConfigBoard, controller: ControllerEntry): ConfigBoard {
    const ctl = controller as Obj
    const b: Obj = { ...board }
    for (const k of ['safeBoot', 'watchdog']) if (b[k] !== undefined && same(b[k], ctl[k])) delete b[k]
    if (isObj(b.update)) {
        const u = { ...b.update }
        const ctlUpdate = isObj(ctl.update) ? ctl.update : {}
        if (u.bootloader !== undefined && u.bootloader === ctlUpdate.bootloader) delete u.bootloader
        if (u.flashmap === 'default') delete u.flashmap
        b.update = u
    }
    return b as ConfigBoard
}

/**
 * The minimal, deterministic form of a device document. Legacy fields
 * (`keyboard.hardware.board/shield`, `firmware.remappr.storage`) are moved to
 * their one home first (`migrateBoardFields`); `updatedAt` is dropped. With a
 * `controller`, board facts equal to its own are left out too. Then
 * `hardwareHash` of the result equals the document's own, except for those
 * controller-inherited facts: hash the document hydrated from its controller.
 */
export function canonicalizeDeviceJson(doc: ConfigKeymap, opts: { controller?: ControllerEntry } = {}): ConfigKeymap {
    const c = migrateBoardFields(doc)
    let board = boardWithoutDefaults(c)
    if (board && opts.controller) board = withoutInherited(board, opts.controller)
    const { updatedAt: _u, ...top } = { ...c, board } as ConfigKeymap & { updatedAt?: unknown }
    const { updatedAt: _mu, ...meta } = top.meta as ConfigKeymap['meta'] & { updatedAt?: unknown }
    const { keys, ...kb } = top.keyboard
    const out: Obj = {}
    for (const [k, v] of Object.entries({ ...top, meta, keyboard: kb })) {
        const x = KEEP_TOP.has(k) ? (Array.isArray(v) && !v.length ? undefined : tidy(v)) : pruneEmpty(v)
        if (x !== undefined) out[k] = x
    }
    out.keyboard = { ...(isObj(out.keyboard) ? out.keyboard : {}), keys: tidy(keys) }
    const sorted = sortKeys(out) as Obj
    return Object.fromEntries([
        ...HEADER.filter((k) => k in sorted).map((k) => [k, sorted[k]]),
        ...Object.entries(sorted).filter(([k]) => !(HEADER as readonly string[]).includes(k)),
    ]) as unknown as ConfigKeymap
}

/** `canonicalizeDeviceJson` as the file text: 2-space indent, trailing newline. */
export function stringifyCanonicalDeviceJson(doc: ConfigKeymap, opts: { controller?: ControllerEntry } = {}): string {
    return JSON.stringify(canonicalizeDeviceJson(doc, opts), null, 2) + '\n'
}
