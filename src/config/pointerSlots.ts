// pattern-check: skip — two pure transforms between a v2 file's keys and the canonical ones, no abstraction.
//
// A keyboard with a pointer has eight pointer positions, whichever buttons its
// board has (positions.ts). A device JSON v2 file lists only the buttons that
// exist: `fillPointerSlots` adds the others' keys on load, `dropPointerSlots`
// takes them out on save, and every key index in the document follows. Both work
// on the v1 surface object, before validation, so nothing here is trusted.
//
// A slot no button presses may still hold something (a binding, a combo). Then
// all eight stay in the file, the unpressed ones marked `element: "button"`,
// which is how the loader tells such a file from a short one.
import { buttonPlan, NODE_FUNCTIONS, POINTER_BUTTON_CODES } from './positions'
import type { NodeFunction } from './types'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])

interface Slots {
    keys: Obj[]
    buttons: Obj[]
    functions: NodeFunction[]
    /** The HID indices of the pointer buttons the board has, ascending. */
    present: number[]
}

/** What there is to fill or drop, or null when this document has no such slots:
 *  not a keyboard with a pointer, no board to say which buttons exist, a split
 *  board (each half numbers its own positions), or wiring listed per key. */
function slotsOf(km: Obj): Slots | null {
    const functions = isObj(km.node) ? km.node.functions : undefined
    const board = km.board
    const kb = km.keyboard
    if (!Array.isArray(functions) || !functions.includes('keyboard') || !functions.includes('pointer')) return null
    if (!functions.every((f) => NODE_FUNCTIONS.includes(f))) return null
    if (!isObj(board) || board.sides !== undefined || !isObj(kb) || !Array.isArray(kb.keys)) return null
    const keys = kb.keys
    if (!keys.every(isObj) || keys.some((k) => k.side !== undefined)) return null
    const hw = isObj(kb.hardware) ? kb.hardware : {}
    if (hw.transform !== undefined || (isObj(hw.kscan) && hw.kscan.type === 'direct')) return null
    const buttons = objs(board.buttons)
    const present = POINTER_BUTTON_CODES.flatMap((c, i) => (buttons.some((b) => b.code === c) ? [i] : []))
    return present.length === POINTER_BUTTON_CODES.length ? null : { keys, buttons, functions, present }
}

const codesOf = (s: Slots) => s.buttons.map((b) => b.code as string | undefined)

/** `km` with every key index it holds, beside the keys and bindings, mapped by `to`. */
function mapKeyRefs(km: Obj, to: (key: number) => number): Obj {
    const num = (v: unknown): unknown => (typeof v === 'number' ? to(v) : v)
    const at = (field: string) => (o: unknown) => (isObj(o) && o[field] !== undefined ? { ...o, [field]: num(o[field]) } : o)
    const each = (v: unknown, f: (x: unknown) => unknown): unknown => (Array.isArray(v) ? v.map(f) : v)
    const byKey = (v: unknown): unknown =>
        isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [/^\d+$/.test(k) ? to(Number(k)) : k, x])) : v
    /** Replaces the fields `o` has. */
    const put = (o: unknown, fields: Record<string, (v: unknown) => unknown>): unknown => {
        if (!isObj(o)) return o
        const out = { ...o }
        for (const [k, f] of Object.entries(fields)) if (out[k] !== undefined) out[k] = f(out[k])
        return out
    }
    /** A hold-tap names its trigger keys wherever it is bound. */
    const triggers = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(triggers)
        if (!isObj(v)) return v
        return Object.fromEntries(
            Object.entries(v).map(([k, x]) => [k, k === 'holdTriggerKeyPositions' ? each(x, num) : triggers(x)]),
        )
    }
    return put(km, {
        keyboard: (kb) =>
            put(kb, {
                encoders: (v) => each(v, at('key')),
                sliders: (v) => each(v, at('key')),
                lighting: (l) => put(l, { perKey: byKey }),
            }),
        layers: (v) =>
            each(triggers(v), (l) => put(l, { rgb: byKey, encoderBindings: byKey, sliderBindings: byKey })),
        combos: (v) => each(triggers(v), (c) => put(c, { keys: (k) => each(k, num) })),
        holdTaps: triggers,
        tapDances: triggers,
        modMorphs: triggers,
        leaderSequences: triggers,
        actionBindings: (v) => each(v, at('position')),
        board: (b) =>
            put(b, {
                buttons: (v) => each(v, at('key')),
                inputLayout: (l) => put(l, { controls: (v) => each(v, at('position')) }),
            }),
    }) as Obj
}

/** `km` with other keys, and each layer's bindings changed the same way. */
function withKeys(km: Obj, keys: Obj[], bindings: (list: unknown[]) => unknown[]): Obj {
    return {
        ...km,
        keyboard: { ...(km.keyboard as Obj), keys },
        ...(Array.isArray(km.layers)
            ? {
                  layers: km.layers.map((l) =>
                      isObj(l) && Array.isArray(l.bindings) ? { ...l, bindings: bindings(l.bindings) } : l,
                  ),
              }
            : {}),
    }
}

/** A v2 file's keys -> canonical: the pointer buttons the board lacks added. */
export function fillPointerSlots(km: Obj): Obj {
    const s = slotsOf(km)
    if (!s) return km
    const missing = POINTER_BUTTON_CODES.length - s.present.length
    const named = new Set(s.buttons.map((b) => b.key))
    if (s.keys.filter((k, i) => k.element === 'button' && !k.matrix && !named.has(i)).length === missing) return km
    const { pointer: base = 0 } = buttonPlan(s.functions, s.keys.length + missing, codesOf(s))
    // Listed in another order: left as it is, for checkButtonOrder to name.
    const inOrder = s.present.every((hid, rank) =>
        s.buttons.some((b) => b.code === POINTER_BUTTON_CODES[hid] && b.key === base + rank),
    )
    if (!inOrder) return km

    const to = (key: number): number => {
        if (key < base) return key
        const rank = key - base
        return rank < s.present.length ? base + s.present[rank] : key + missing
    }
    // In a row of their own below the board, so they cover no real key.
    const num = (v: unknown, d: number): number => (typeof v === 'number' ? v : d)
    const y = Math.ceil(Math.max(0, ...s.keys.map((k) => num(k.y, 0) + num(k.h, 1))))
    const keys: Obj[] = POINTER_BUTTON_CODES.map((_, hid) => ({ x: hid, y, element: 'button' }))
    const spread = <T>(list: readonly T[], empty: (at: number) => T): T[] => {
        const out: T[] = []
        list.forEach((v, i) => {
            while (out.length < to(i)) out.push(empty(out.length))
            out.push(v)
        })
        return out
    }
    const all = spread(s.keys, (at) => keys[at - base])
    while (all.length < s.keys.length + missing) all.push(keys[all.length - base])
    return withKeys(mapKeyRefs(km, to), all, (list) => spread<unknown>(list, () => ({ type: 'transparent' })))
}

/** Canonical keys -> a v2 file's: the pointer buttons the board lacks taken out. */
export function dropPointerSlots(km: Obj): Obj {
    const s = slotsOf(km)
    if (!s) return km
    const plan = buttonPlan(s.functions, s.keys.length, codesOf(s))
    const base = plan.pointer ?? 0
    const empty = new Set(POINTER_BUTTON_CODES.flatMap((_, hid) => (s.present.includes(hid) ? [] : [base + hid])))

    // Not the canonical order, or a matrix key where a slot should be: left as
    // it is, for the compilers to name.
    if (plan.matrix < 0 || s.buttons.some((b, i) => b.key !== plan.keys[i])) return km
    if (s.keys.some((k, i) => empty.has(i) && k.matrix)) return km

    let used = false
    mapKeyRefs(km, (key) => {
        used ||= empty.has(key)
        return key
    })
    for (const l of objs(km.layers))
        (Array.isArray(l.bindings) ? l.bindings : []).forEach((b, i) => {
            used ||= empty.has(i) && !(isObj(b) && b.type === 'transparent')
        })
    if (used) {
        return withKeys(
            km,
            s.keys.map((k, i) => (empty.has(i) ? { ...k, element: 'button' } : k)),
            (list) => list,
        )
    }
    const gone = [...empty]
    const keep = (_: unknown, i: number): boolean => !empty.has(i)
    return withKeys(
        mapKeyRefs(km, (key) => key - gone.filter((g) => g < key).length),
        s.keys.filter(keep),
        (list) => list.filter(keep),
    )
}
