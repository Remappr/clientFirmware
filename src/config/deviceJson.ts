// pattern-check: skip — pure data transforms between two JSON shapes, mirroring migrate.ts; no abstraction.
//
// Device JSON v2 (`"remappr": 2`): the one compact file for every Remappr device
// (firmware docs/plans/device-json-v2-plan.md). Like the v2 sugar in migrate.ts
// it lives only at the edges: `fromDeviceJson` lowers a v2 file to the v1
// surface BEFORE validation, `toDeviceJson` lifts the v1 surface object that
// serialize already default-stripped. normalize / lower / every compiler stay
// untouched, so a v1 file and its v2 spelling compile to the same output.
//
// Shape (each section only when used):
//   header   remappr: 2, name, id?, author?, version?, description?
//   node     { functions | personality, role, ..., link, sides, bus, update }
//   board    v1 board + ws2812, wireless, coproc, axes, form, controls
//   keys     [x, y, row, col, {extra}?] | [x, y, "pin", {extra}?] | objects; omitted = matrix grid
//   layout   keyboard leftovers: encoders/sliders geometry, parts, options, legacy pins
//   defaults, layers {name: keys | {keys, encoders, sliders, rgb, description}}
//   holdTaps / tapDances / modMorphs / macros (dicts), combos, conditionalLayers,
//   keyOverrides, leaderSequences, autocorrect (map), altRepeat (key pairs),
//   actionBindings, lighting, mouse, radio, power, displays, parts, joystick, dongle
//   export   other-firmware facts (target, features, firmwareConfig, vial, ...)
//
// Bindings use the mixed style (plan R6, R9): keys and keywords are strings, an
// action with an argument is a one-field object named after the action, in its
// short or long name: {"mo": "fn"} = {"momentary": "fn"}.

import { HID_USAGE_BY_CANONICAL } from '../catalog/entries'
import { LINK_KNOB_WORDS, LinkProfileKnob } from '../clients/remappr/protocol'
import { boardWithoutDefaults } from './canonicalize'
import { resolveKeycode, resolveModifier, type Modifier } from './keycodes'
import { liftTransform } from './matrix'
import { socOf } from './compilers/remappr/boardPins'
import { withoutNameProduct } from './canonicalize'
import { migrateAction, migrateMacroStep } from './migrate'
import { dropPointerSlots, fillPointerSlots } from './pointerSlots'
import { functionListProblems, personalityOf } from './positions'
import { FRIENDLY_MOD, toSurfaceObject } from './serialize'
import type { ConfigKeymap, ConfigNode } from './types'

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj =>
    typeof v === 'object' && v !== null && !Array.isArray(v)

const pick = (o: Obj, keys: readonly string[]): Obj => {
    const out: Obj = {}
    for (const k of keys) if (o[k] !== undefined) out[k] = o[k]
    return out
}

const omit = (o: Obj, keys: readonly string[]): Obj => {
    const out: Obj = { ...o }
    for (const k of keys) delete out[k]
    return out
}

const nonEmpty = (o: Obj): Obj | undefined => (Object.keys(o).length > 0 ? o : undefined)

/** True for a device JSON v2 document (`"remappr": 2` at the root). */
export function isDeviceJson(raw: unknown): boolean {
    return isObj(raw) && raw.remappr === 2
}

/** Personalities whose file may be settings only (no board, keys or layers). */
const SETTINGS_PERSONALITIES = new Set(['mouse', 'joystick', 'dongle'])

/** The personality a v2 file's node has: written, or derived from its function
 *  list (undefined for a list that is refused, which the keymap schema names). */
function filePersonality(node: unknown): unknown {
    if (!isObj(node) || node.functions === undefined) return isObj(node) ? node.personality : undefined
    if (!Array.isArray(node.functions) || functionListProblems(node as ConfigNode).length) return undefined
    return personalityOf(node.functions)
}

/** A v2 file that is a `remappr.device` settings document: a mouse, joystick or
 *  dongle with no hardware and no keymap. */
export function isDeviceSettingsJson(raw: unknown): boolean {
    if (!isDeviceJson(raw)) return false
    const r = raw as Obj
    const personality = filePersonality(r.node)
    return (
        typeof personality === 'string' &&
        SETTINGS_PERSONALITIES.has(personality) &&
        r.board === undefined &&
        r.keys === undefined &&
        r.layers === undefined
    )
}

/* ── actions ───────────────────────────────────────────────────────────────── */

/** Mixed-style action names: [short, long, v1 type, main field, fixed fields]. */
const ACTIONS: readonly (readonly [string, string, string, string, Obj?])[] = [
    ['mo', 'momentary', 'layer', 'layer', { mode: 'momentary' }],
    ['tog', 'toggle', 'layer', 'layer', { mode: 'toggle' }],
    ['to', 'toLayer', 'layer', 'layer', { mode: 'to' }],
    ['sl', 'stickyLayer', 'layer', 'layer', { mode: 'sticky' }],
    ['sk', 'stickyKey', 'sticky_key', 'key'],
    ['td', 'tapDance', 'tap_dance', 'ref'],
    ['mm', 'modMorph', 'mod_morph', 'ref'],
    ['macro', 'macro', 'macro', 'ref'],
    ['ht', 'holdTap', 'hold_tap', 'ref'],
    ['mt', 'modTap', 'mod_tap', 'mod'],
    ['lt', 'layerTap', 'layer_tap', 'layer'],
    ['out', 'output', 'output', 'action'],
    ['rgb', 'lighting', 'lighting', 'action'],
    ['mouse', 'mouseButton', 'mouse_key', 'button'],
    ['move', 'mouseMove', 'mouse_move', 'direction'],
    ['scroll', 'mouseScroll', 'mouse_scroll', 'direction'],
    ['kt', 'keyToggle', 'key_toggle', 'key'],
    ['ep', 'extPower', 'ext_power', 'action'],
    ['as', 'autoShift', 'auto_shift', 'key'],
    ['lm', 'layerMod', 'layer_mod', 'layer'],
    ['tt', 'tapToggle', 'tap_toggle', 'layer'],
    ['sb', 'setBase', 'set_base_saved', 'layer'],
    ['al', 'autoLayer', 'auto_layer', 'layer'],
    ['gl', 'guiLock', 'gui_lock', 'action'],
    ['sec', 'secure', 'secure', 'action'],
    ['ac', 'autocorrect', 'autocorrect', 'action'],
    ['tune', 'tuneTapTerm', 'tune_tap_term', 'ms'],
    ['uc', 'unicode', 'unicode', 'codepoint'],
    ['rec', 'recordMacro', 'macro_record', 'slot'],
    ['play', 'playMacro', 'macro_play', 'slot'],
    ['lead', 'leader', 'leader', 'windowMs'],
    ['dev', 'peripheral', 'peripheral', 'kind'],
]

/** Bluetooth output: {bt: 2} = profile 2, {bt: "clear"} = bluetooth_clear. */
const BT = ['bt', 'bluetooth'] as const
const BT_ACTIONS = new Set(['clear', 'next', 'prev', 'disconnect'])

const ACTION_BY_NAME = new Map<string, (typeof ACTIONS)[number]>()
for (const a of ACTIONS) {
    ACTION_BY_NAME.set(a[0], a)
    ACTION_BY_NAME.set(a[1], a)
}

/** No-argument actions: [short, long, v1 type]. Reader also takes v2-sugar spellings. */
const KEYWORDS: readonly (readonly [string, string, string])[] = [
    ['___', 'transparent', 'transparent'],
    ['xxx', 'none', 'none'],
    ['capsword', 'capsWord', 'caps_word'],
    ['repeat', 'keyRepeat', 'key_repeat'],
    ['altrepeat', 'altRepeat', 'alt_repeat'],
    ['bootloader', 'bootloader', 'bootloader'],
    ['reset', 'reset', 'reset'],
    ['softoff', 'softOff', 'soft_off'],
    ['battery', 'batteryShow', 'battery_show'],
    ['peerpair', 'peerPair', 'peer_pair'],
    ['factoryreset', 'factoryReset', 'factory_reset'],
    ['graveescape', 'graveEscape', 'grave_escape'],
    ['layerlock', 'layerLock', 'layer_lock'],
    ['studiounlock', 'studioUnlock', 'studio_unlock'],
]
const KEYWORD_TYPE = new Map<string, string>()
for (const [s, l, t] of KEYWORDS) {
    KEYWORD_TYPE.set(s, t)
    KEYWORD_TYPE.set(l.toLowerCase(), t)
}

/** Hold of a tap-hold: a modifier name, else a layer name ("layer:x" forces a layer). */
function holdFromV2(h: unknown): unknown {
    if (isObj(h) || typeof h !== 'string') return h
    const s = h.trim()
    if (s.toLowerCase().startsWith('layer:')) return { type: 'layer', layer: s.slice(6).trim() }
    const mod = resolveModifier(s)
    return mod ? { type: 'modifier', modifier: mod } : { type: 'layer', layer: s }
}

function holdToV2(h: unknown): unknown {
    if (!isObj(h)) return h
    if (h.type === 'modifier' && typeof h.modifier === 'string') {
        return FRIENDLY_MOD[h.modifier as Modifier] ?? h.modifier
    }
    if (h.type === 'layer' && typeof h.layer === 'string') {
        // A layer whose name reads as a modifier keeps the explicit prefix.
        return resolveModifier(h.layer) ? `layer:${h.layer}` : h.layer
    }
    return h
}

const mods = (m: unknown): unknown =>
    Array.isArray(m) ? m.map((x) => (typeof x === 'string' ? (resolveModifier(x) ?? x) : x)) : m

const friendlyMods = (m: unknown): unknown =>
    Array.isArray(m) ? m.map((x) => FRIENDLY_MOD[x as Modifier] ?? x) : m

const KEY_OVERRIDE_MODS = ['triggerMods', 'negativeMods', 'suppressedMods', 'replacementMods'] as const

const TAP_HOLD_FIELDS = [
    ...['tappingTermMs', 'quickTapMs', 'requirePriorIdleMs', 'retroTap', 'flavor', 'resolve'],
    ...['holdTriggerKeyPositions', 'holdTriggerOnRelease'],
]

/** Lower one mixed-style binding to a v1 surface action. */
export function actionFromV2(a: unknown): unknown {
    if (typeof a === 'string') {
        const t = KEYWORD_TYPE.get(a.trim().toLowerCase())
        return t ? { type: t } : migrateAction(a)
    }
    if (!isObj(a)) return a
    if (a.type !== undefined) return migrateAction(a) // a v1 action object, verbatim
    for (const bt of BT) {
        if (bt in a) {
            const v = a[bt]
            if (typeof v === 'number') return { type: 'output', action: 'bluetooth', profile: v }
            if (typeof v === 'string' && BT_ACTIONS.has(v)) return { type: 'output', action: `bluetooth_${v}` }
            return { type: 'output', action: 'bluetooth', profile: v }
        }
    }
    const names = Object.keys(a).filter((k) => ACTION_BY_NAME.has(k))
    if (names.length === 0 && 'tap' in a && 'hold' in a) {
        const out: Obj = { type: 'tap_hold', tap: a.tap, hold: holdFromV2(a.hold) }
        const term = a.tappingTermMs ?? a.term
        if (term !== undefined) out.tappingTermMs = term
        const quick = a.quickTapMs ?? a.quickTap
        if (quick !== undefined) out.quickTapMs = quick
        Object.assign(out, pick(a, TAP_HOLD_FIELDS))
        return out
    }
    if (names.length !== 1) return a // let validation name the problem
    const [, , type, main, fixed] = ACTION_BY_NAME.get(names[0])!
    const out: Obj = { type, ...(fixed ?? {}), [main]: a[names[0]] }
    for (const [k, v] of Object.entries(a)) {
        if (k !== names[0]) out[k] = v
    }
    if (type === 'hold_tap') {
        out.holdParam = out.hold ?? ''
        out.tapParam = out.tap ?? ''
        delete out.hold
        delete out.tap
    }
    if (type === 'lighting' && out.target === undefined) out.target = 'underglow'
    if (type === 'unicode' && typeof out.codepoint === 'string') {
        out.codepoint = Number.parseInt(out.codepoint.replace(/^u\+/i, ''), 16)
    }
    if (type === 'leader' && out.windowMs === true) delete out.windowMs
    if (out.mods !== undefined) out.mods = mods(out.mods)
    if (type === 'mod_tap' && typeof out.mod === 'string') out.mod = resolveModifier(out.mod) ?? out.mod
    return out
}

const KEYWORD_BY_TYPE = new Map(KEYWORDS.map(([s, l, t]) => [t, [s, l] as const]))
const ACTION_BY_TYPE = new Map<string, (typeof ACTIONS)[number][]>()
for (const a of ACTIONS) ACTION_BY_TYPE.set(a[2], [...(ACTION_BY_TYPE.get(a[2]) ?? []), a])

export interface DeviceJsonStyle {
    /** Action names: short (`mo`) or long (`momentary`). Default short. */
    names?: 'short' | 'long'
    /** Keys as tuples, objects, or left out on a full matrix grid. Default tuple
     *  (grid when the file had no keys and the board is a full grid). */
    keys?: 'tuple' | 'object' | 'grid'
}

/** Lift one v1 surface action to the mixed style. Unknown shapes stay as v1 objects. */
export function actionToV2(a: unknown, style: DeviceJsonStyle = {}): unknown {
    if (!isObj(a)) return a // key token string
    const long = style.names === 'long'
    const type = a.type as string
    const kw = KEYWORD_BY_TYPE.get(type)
    if (kw && Object.keys(a).length === 1) return long ? kw[1] : kw[0]
    if (type === 'tap_hold') return { tap: a.tap, hold: holdToV2(a.hold), ...pick(a, TAP_HOLD_FIELDS) }
    if (type === 'output' && typeof a.action === 'string' && a.action.startsWith('bluetooth')) {
        const name = long ? 'bluetooth' : 'bt'
        if (a.action === 'bluetooth') return a.profile === undefined ? { out: 'bluetooth' } : { [name]: a.profile }
        const rest = a.action.slice('bluetooth_'.length)
        if (BT_ACTIONS.has(rest)) return { [name]: rest }
    }
    const candidates = ACTION_BY_TYPE.get(type)
    const entry = candidates?.find(([, , , , fixed]) =>
        Object.entries(fixed ?? {}).every(([k, v]) => a[k] === v),
    )
    if (!entry) return a
    const [short, longName, , main, fixed] = entry
    let value = a[main]
    if (type === 'mod_tap') value = FRIENDLY_MOD[value as Modifier] ?? value
    if (type === 'unicode' && typeof value === 'number') {
        value = value.toString(16).toUpperCase().padStart(4, '0')
    }
    const out: Obj = { [long ? longName : short]: value }
    for (const [k, v] of Object.entries(a)) {
        if (k === 'type' || k === main || (fixed && k in fixed)) continue
        if (type === 'lighting' && k === 'target' && v === 'underglow') continue
        if (type === 'hold_tap' && k === 'holdParam') out.hold = v
        else if (type === 'hold_tap' && k === 'tapParam') out.tap = v
        else out[k] = k === 'mods' ? friendlyMods(v) : v
    }
    if (type === 'leader' && value === undefined) out[long ? longName : short] = true
    return out
}

/* ── macro steps ───────────────────────────────────────────────────────────── */

const STEP_FIELD: Record<string, string> = {
    press: 'key',
    release: 'key',
    wait: 'ms',
    text: 'text',
    tap_time: 'ms',
    call: 'macro',
}
const STEP_NAME: Record<string, string> = { tapTime: 'tap_time', taptime: 'tap_time' }

export function macroStepFromV2(s: unknown): unknown {
    if (!isObj(s) || s.type !== undefined) return migrateMacroStep(s)
    if ('param' in s) return isObj(s.param) ? { type: 'param', ...s.param } : { type: 'param' }
    const [k] = Object.keys(s)
    const type = STEP_NAME[k] ?? k
    const field = STEP_FIELD[type]
    return field ? { type, [field]: s[k] } : s
}

export function macroStepToV2(s: unknown): unknown {
    if (!isObj(s)) return s
    switch (s.type) {
        case 'tap':
            return s.key
        case 'pause_for_release':
            return 'pause'
        case 'param':
            return s.from === undefined && s.to === undefined ? 'param' : { param: pick(s, ['from', 'to']) }
        case 'tap_time':
            return { tapTime: s.ms }
        default: {
            const field = STEP_FIELD[s.type as string]
            return field && Object.keys(s).length === 2 ? { [s.type as string]: s[field] } : s
        }
    }
}

/* ── keys ──────────────────────────────────────────────────────────────────── */

const KEY_POS = ['x', 'y', 'matrix', 'pin', 'row', 'col'] as const

function keyFromV2(k: unknown): unknown {
    if (Array.isArray(k)) {
        const [x, y, a, b, c] = k as unknown[]
        const key: Obj = { x, y }
        let extra: unknown
        if (typeof a === 'string') {
            key.pin = a
            extra = b
        } else if (typeof a === 'number') {
            key.matrix = [a, b]
            extra = c
        } else {
            extra = a
        }
        return isObj(extra) ? { ...key, ...extra } : key
    }
    if (isObj(k) && k.row !== undefined && k.col !== undefined && k.matrix === undefined) {
        const { row, col, ...rest } = k
        return { ...rest, matrix: [row, col] }
    }
    return k
}

function keyToV2(k: Obj, form: 'tuple' | 'object'): unknown {
    const x = (k.x as number | undefined) ?? 0
    const y = (k.y as number | undefined) ?? 0
    const extra = omit(k, KEY_POS)
    const m = k.matrix as [number, number] | undefined
    if (form === 'object') {
        return { x, y, ...(m ? { row: m[0], col: m[1] } : {}), ...(k.pin ? { pin: k.pin } : {}), ...extra }
    }
    const t: unknown[] = [x, y]
    if (m) t.push(m[0], m[1])
    else if (k.pin) t.push(k.pin)
    if (Object.keys(extra).length > 0) t.push(extra)
    return t
}

function matrixSize(board: unknown): [number, number] | undefined {
    if (!isObj(board) || !isObj(board.matrix)) return undefined
    const { rows, cols } = board.matrix
    return Array.isArray(rows) && Array.isArray(cols) ? [rows.length, cols.length] : undefined
}

/** Keys of a full matrix grid: one per cell, row-major, at x = col, y = row. */
function gridKeys(rows: number, cols: number): Obj[] {
    const keys: Obj[] = []
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) keys.push({ x: c, y: r, matrix: [r, c] })
    return keys
}

function isGrid(keys: Obj[], board: unknown): boolean {
    const size = matrixSize(board)
    if (!size || keys.length !== size[0] * size[1]) return false
    return gridKeys(size[0], size[1]).every((g, i) => {
        const k = keys[i]
        const m = k.matrix as number[] | undefined
        return (
            ((k.x as number | undefined) ?? 0) === g.x &&
            ((k.y as number | undefined) ?? 0) === g.y &&
            m?.[0] === (g.matrix as number[])[0] &&
            m?.[1] === (g.matrix as number[])[1] &&
            Object.keys(omit(k, KEY_POS)).length === 0
        )
    })
}

/* ── encoder keys: {"encoder": i} on the key is the knob slot ─────────────── */

/** Keys with `encoder: i` are knob i's key (element "encoder"); without a
 *  written `layout.encoders`, the slots sit on those keys. */
function encodersFromV2(keyboard: Obj): Obj[] {
    const keys = keyboard.keys as Obj[]
    const slots: Obj[] = []
    const out = keys.map((k, i) => {
        if (!isObj(k) || typeof k.encoder !== 'number') return k
        const { encoder, ...rest } = k
        slots[encoder as number] = { x: rest.x ?? 0, y: rest.y ?? 0, key: i }
        return { ...rest, element: 'encoder' }
    })
    if (keyboard.encoders === undefined && slots.length) keyboard.encoders = slots
    return out
}

/** The keys with each knob slot that only sits on its key folded back into
 *  `encoder: i`; such slots leave `keyboard.encoders` (in place, on a copy). */
function encodersToV2(kb: Obj): Obj[] {
    const keys = ((Array.isArray(kb.keys) ? kb.keys : []) as Obj[]).map((k) => ({ ...k }))
    const slots = Array.isArray(kb.encoders) ? (kb.encoders as Obj[]) : []
    const onKey = (s: Obj): boolean => {
        const k = isObj(s) && typeof s.key === 'number' ? keys[s.key] : undefined
        return !!k && Object.keys(s).length === 3 && k.element === 'encoder' && (k.x ?? 0) === s.x && (k.y ?? 0) === s.y
    }
    const encoderKeys = keys.filter((k) => k.element === 'encoder').length
    if (!slots.length || !slots.every(onKey) || encoderKeys !== slots.length) return keys
    slots.forEach((s, i) => {
        const k = keys[s.key as number]
        delete k.element
        k.encoder = i
    })
    delete kb.encoders
    return keys
}

/* ── behaviors ─────────────────────────────────────────────────────────────── */

const dict = (arr: unknown, lift: (def: Obj) => unknown): Obj | undefined => {
    if (!Array.isArray(arr)) return undefined
    const out: Obj = {}
    for (const def of arr) if (isObj(def) && typeof def.id === 'string') out[def.id] = lift(omit(def, ['id']))
    return out
}

const list = (d: unknown, lower: (id: string, def: unknown) => Obj): unknown =>
    isObj(d) ? Object.entries(d).map(([id, def]) => lower(id, def)) : d

const HOLD_TAP_FIELDS = [
    'description',
    'flavor',
    'tappingTermMs',
    'quickTapMs',
    'requirePriorIdleMs',
    'holdTriggerKeyPositions',
    'holdTriggerOnRelease',
    'holdWhileUndecided',
    'retroTap',
] as const

function holdTapFromV2(id: string, raw: unknown): Obj {
    const d = isObj(raw) ? raw : {}
    return { id, ...pick(d, HOLD_TAP_FIELDS), bindings: Array.isArray(d.bindings) ? d.bindings : ['&kp', '&kp'] }
}

function holdTapToV2(d: Obj): Obj {
    const out = pick(d, HOLD_TAP_FIELDS)
    const b = d.bindings as unknown[] | undefined
    if (b && !(b[0] === '&kp' && b[1] === '&kp')) out.bindings = b
    return out
}

function tapDanceFromV2(id: string, raw: unknown): Obj {
    const d = isObj(raw) ? raw : {}
    const taps: Obj[] = []
    for (const [k, v] of Object.entries(d)) {
        const count = Number(k)
        if (Number.isInteger(count) && count > 0) taps.push({ count, action: actionFromV2(v) })
    }
    const out: Obj = { id, taps, ...pick(d, ['description', 'tappingTermMs']) }
    if (d.hold !== undefined) out.hold = holdFromV2(d.hold)
    return out
}

function tapDanceToV2(d: Obj, style: DeviceJsonStyle): Obj {
    const out: Obj = {}
    for (const t of (d.taps as Obj[] | undefined) ?? []) out[String(t.count)] = actionToV2(t.action, style)
    if (d.hold !== undefined) out.hold = holdToV2(d.hold)
    return { ...out, ...pick(d, ['tappingTermMs', 'description']) }
}

function modMorphFromV2(id: string, raw: unknown): Obj {
    const d = isObj(raw) ? raw : {}
    const b = Array.isArray(d.bindings) ? d.bindings : [d.base, d.morphed]
    const out: Obj = { id, mods: mods(d.mods ?? d.on), bindings: [actionFromV2(b[0]), actionFromV2(b[1])] }
    if (d.keepMods !== undefined) out.keepMods = mods(d.keepMods)
    if (d.description !== undefined) out.description = d.description
    return out
}

function modMorphToV2(d: Obj, style: DeviceJsonStyle): Obj {
    const b = d.bindings as unknown[]
    const out: Obj = { mods: friendlyMods(d.mods), base: actionToV2(b[0], style), morphed: actionToV2(b[1], style) }
    if (d.keepMods !== undefined) out.keepMods = friendlyMods(d.keepMods)
    if (d.description !== undefined) out.description = d.description
    return out
}

function macroFromV2(id: string, raw: unknown): Obj {
    const d = isObj(raw) ? raw : {}
    const steps = Array.isArray(raw) ? raw : Array.isArray(d.steps) ? d.steps : []
    return { id, ...pick(d, ['description', 'params', 'private']), steps: steps.map(macroStepFromV2) }
}

function macroToV2(d: Obj): unknown {
    const steps = ((d.steps as unknown[] | undefined) ?? []).map(macroStepToV2)
    const meta = pick(d, ['description', 'params', 'private'])
    return Object.keys(meta).length > 0 ? { steps, ...meta } : steps
}

/* ── altRepeat: key names <-> HID usages ───────────────────────────────────── */

/** altRepeat pairs are keyboard-page (0x07) usages. */
const HID_PAGE_KEYBOARD = 7

let usageToKey: Map<number, string> | undefined
function keyForUsage(u: number): string | number {
    if (!usageToKey) {
        usageToKey = new Map()
        for (const [id, u] of HID_USAGE_BY_CANONICAL) {
            if (u.page === HID_PAGE_KEYBOARD && !usageToKey.has(u.usage)) usageToKey.set(u.usage, id)
        }
    }
    return usageToKey.get(u) ?? u
}
function usageForKey(k: unknown): unknown {
    if (typeof k !== 'string') return k
    const id = resolveKeycode(k)
    const u = id ? HID_USAGE_BY_CANONICAL.get(id) : undefined
    return u?.page === HID_PAGE_KEYBOARD ? u.usage : k
}

/* ── board / node / communication ──────────────────────────────────────────── */

/* ── buttons and axes: what a v2 file may leave out ───────────────────────── */

/** An nRF SAADC channel read against VDD/4 at 12 bits, on AIN<channel>: what a
 *  joystick's pot axis uses. A v2 axis with `"adc": <channel>` means this.
 *  shortcut: nRF only (by controller name); other SoCs write the channel out. */
function nrfAxisAdc(channel: number): Obj {
    return {
        adc: 'adc',
        channel,
        setup: { gain: 'ADC_GAIN_1_4', reference: 'ADC_REF_VDD_1_4', resolution: 12, inputPositive: `NRF_SAADC_AIN${channel}` },
    }
}

/** Deep equality of two JSON values, key order ignored. */
const sameJson = (a: unknown, b: unknown): boolean => {
    if (isObj(a) && isObj(b)) {
        const ka = Object.keys(a).filter((k) => a[k] !== undefined)
        const kb = Object.keys(b).filter((k) => b[k] !== undefined)
        return ka.length === kb.length && ka.every((k) => sameJson(a[k], b[k]))
    }
    if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]))
    return a === b
}

const fullScale = (adc: unknown): number => {
    const res = isObj(adc) && isObj(adc.setup) ? Number(adc.setup.resolution ?? 12) : 12
    return 2 ** res - 1
}

function axisFromV2(a: unknown, nrf: boolean): unknown {
    if (!isObj(a)) return a
    const adc = typeof a.adc === 'number' && nrf ? nrfAxisAdc(a.adc) : a.adc
    return { ...a, adc, inMin: a.inMin ?? 0, inMax: a.inMax ?? fullScale(adc) }
}

function axisToV2(a: unknown, nrf: boolean): unknown {
    if (!isObj(a)) return a
    const out: Obj = { ...a }
    const adc = a.adc as Obj
    if (out.inMin === 0) delete out.inMin
    if (out.inMax === fullScale(adc)) delete out.inMax
    if (nrf && isObj(adc) && sameJson(adc, nrfAxisAdc(adc.channel as number))) out.adc = adc.channel
    return out
}

/** A button's code without the INPUT_BTN_ prefix (`"SOUTH"`) is a button code. */
const codeFromV2 = (c: unknown): unknown => (typeof c === 'string' && /^[A-Z][A-Z0-9_]*$/.test(c) && !c.startsWith('INPUT_') ? `INPUT_BTN_${c}` : c)
const codeToV2 = (c: unknown): unknown => (typeof c === 'string' && c.startsWith('INPUT_BTN_') ? c.slice('INPUT_BTN_'.length) : c)

/** Buttons on a board with no matrix are the keys in order: button i is key i. */
function buttonsFromV2(buttons: unknown, matrix: boolean): unknown {
    if (!Array.isArray(buttons)) return buttons
    return buttons.map((btn, i) => {
        if (!isObj(btn)) return btn
        const out: Obj = { ...btn }
        if (out.key === undefined && !matrix) out.key = i
        if (out.code !== undefined) out.code = codeFromV2(out.code)
        return out
    })
}

function buttonsToV2(buttons: unknown, matrix: boolean): unknown {
    if (!Array.isArray(buttons)) return buttons
    return buttons.map((btn, i) => {
        if (!isObj(btn)) return btn
        const out: Obj = { ...btn }
        if (out.key === i && !matrix) delete out.key
        if (out.code !== undefined) out.code = codeToV2(out.code)
        return out
    })
}

function boardFromV2(b: Obj, km: Obj): Obj {
    const board = omit(b, ['ws2812', 'wireless', 'coproc', 'axes', 'form', 'controls'])
    const nrf = socOf(b.controller as string | undefined) === 'nrf'
    if (b.buttons !== undefined) board.buttons = buttonsFromV2(b.buttons, b.matrix !== undefined)
    const axes = Array.isArray(b.axes) ? { axes: b.axes } : b.axes
    if (isObj(axes)) board.analogAxes = { ...axes, ...(Array.isArray(axes.axes) ? { axes: axes.axes.map((a) => axisFromV2(a, nrf)) } : {}) }
    else if (axes !== undefined) board.analogAxes = axes
    if (b.form !== undefined || b.controls !== undefined) {
        board.inputLayout = { ...(b.form !== undefined ? { form: b.form } : {}), controls: b.controls ?? [] }
    }
    if (b.ws2812 !== undefined) {
        const kb = km.keyboard as Obj
        const ws = isObj(b.ws2812) && b.ws2812.chainLength === undefined ? { ...b.ws2812, chainLength: zonesLength(b) } : b.ws2812
        kb.hardware = { ...(isObj(kb.hardware) ? kb.hardware : {}), ws2812: ws }
    }
    const comm = (km.communication ?? {}) as Obj
    if (b.wireless !== undefined || b.coproc !== undefined) {
        const w = isObj(comm.wireless) ? { ...comm.wireless } : {}
        if (b.wireless !== undefined) w.protocols = b.wireless
        if (b.coproc !== undefined) w.coproc = b.coproc
        comm.wireless = w
        km.communication = comm
    }
    return board
}

function boardToV2(board: Obj | undefined, km: Obj): Obj | undefined {
    const out: Obj = board ? omit(board, ['analogAxes', 'inputLayout']) : {}
    const nrf = socOf(board?.controller as string | undefined) === 'nrf'
    if (board?.buttons !== undefined) out.buttons = buttonsToV2(board.buttons, board.matrix !== undefined)
    if (board?.analogAxes !== undefined) {
        const a = board.analogAxes as Obj
        const lifted = Array.isArray(a.axes) ? { ...a, axes: a.axes.map((x) => axisToV2(x, nrf)) } : a
        out.axes = Object.keys(lifted).length === 1 && Array.isArray(lifted.axes) ? lifted.axes : lifted
    }
    if (isObj(board?.inputLayout)) {
        const il = board.inputLayout
        if (il.form !== undefined) out.form = il.form
        if (Array.isArray(il.controls) && il.controls.length > 0) out.controls = il.controls
    }
    const hw = isObj(km.keyboard) && isObj((km.keyboard as Obj).hardware) ? ((km.keyboard as Obj).hardware as Obj) : undefined
    if (hw?.ws2812 !== undefined) {
        const ws = hw.ws2812 as Obj
        out.ws2812 = ws.chainLength === zonesLength(out) ? omit(ws, ['chainLength']) : ws
    }
    const w = isObj(km.communication) && isObj((km.communication as Obj).wireless) ? ((km.communication as Obj).wireless as Obj) : undefined
    if (w?.protocols !== undefined) out.wireless = w.protocols
    if (w?.coproc !== undefined) out.coproc = w.coproc
    return nonEmpty(out)
}

/** The LEDs the board's zones cover: a ws2812 chain length the file need not
 *  write (plan rule 11). Undefined without zones. */
function zonesLength(board: Obj): number | undefined {
    const zones = Array.isArray(board.ledZones) ? (board.ledZones as Obj[]) : []
    if (!zones.length) return undefined
    return Math.max(...zones.map((z) => Number(z.offset ?? 0) + Number(z.length ?? 0)))
}

/* ── node.link: a profile name, or the profile with knobs by name ───────────── */

const KNOB_NAMES = Object.keys(LinkProfileKnob) as (keyof typeof LinkProfileKnob)[]

/** `"gaming"` or `{"profile": "gaming", "usartBaud": 1000000, "powerTier": "wired"}`
 *  -> v1 linkProfile {profile, overrides[{knob, value}]}. A v1 `overrides` list
 *  is read too. */
function linkFromV2(link: unknown): unknown {
    if (typeof link === 'string') return { profile: link }
    if (!isObj(link)) return link
    const overrides: unknown[] = Array.isArray(link.overrides) ? [...link.overrides] : []
    for (const name of KNOB_NAMES) {
        const v = link[name]
        if (v === undefined) continue
        const word = typeof v === 'string' ? LINK_KNOB_WORDS[name]?.indexOf(v) : undefined
        overrides.push({ knob: LinkProfileKnob[name], value: word !== undefined && word >= 0 ? word : v })
    }
    return { profile: link.profile ?? 'balanced', ...(overrides.length ? { overrides } : {}) }
}

function linkToV2(lp: Obj): unknown {
    const overrides = Array.isArray(lp.overrides) ? (lp.overrides as Obj[]) : []
    if (!overrides.length) return lp.profile
    const out: Obj = lp.profile !== 'balanced' ? { profile: lp.profile } : {}
    const unnamed: Obj[] = []
    for (const o of overrides) {
        const name = KNOB_NAMES.find((k) => LinkProfileKnob[k] === o.knob)
        if (!name || name in out) unnamed.push(o)
        else out[name] = LINK_KNOB_WORDS[name]?.[o.value as number] ?? o.value
    }
    if (unnamed.length) out.overrides = unnamed
    return out
}

/* ── buttonActions: by button index, an action alone as its name ─────────── */

/** A mouse lists all 8 buttons; a joystick up to its last one. */
const BUTTON_SLOTS: Record<string, number | undefined> = { mouse: 8, joystick: undefined }

/** `{"4": "dpiCycle"}` -> the v1 list `[null, null, null, null, {action: "dpiCycle"}, ...]`. */
function buttonActionsFromV2(section: unknown, kind: string): unknown {
    if (!isObj(section) || !isObj(section.buttonActions)) return section
    const entries = Object.entries(section.buttonActions).map(([k, v]) => [Number(k), typeof v === 'string' ? { action: v } : v] as const)
    const n = BUTTON_SLOTS[kind] ?? Math.max(0, ...entries.map(([i]) => i + 1))
    const list: unknown[] = Array.from({ length: n }, () => null)
    for (const [i, v] of entries) list[i] = v
    return { ...section, buttonActions: list }
}

function buttonActionsToV2(section: unknown): unknown {
    if (!isObj(section) || !Array.isArray(section.buttonActions)) return section
    const out: Obj = {}
    section.buttonActions.forEach((v, i) => {
        if (v === null || v === undefined) return
        out[String(i)] = isObj(v) && Object.keys(v).length === 1 && typeof v.action === 'string' ? v.action : v
    })
    return { ...section, buttonActions: out }
}

/** v1 `node` keys that become top-level v2 sections. */
const NODE_SECTIONS = ['mouse', 'radio', 'power', 'displays', 'joystick', 'dongle'] as const

/** Shield-style id of a name (board-gen's shieldSlug): `Pad 15` -> `pad_15`. */
const slug = (s: unknown): string =>
    String(s ?? '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')

/* ── what a v2 file may say that nothing reads yet ─────────────────────────── */

const TOP_KEYS = new Set([
    ...['remappr', '$schema', 'name', 'id', 'author', 'version', 'description', 'node', 'board', 'keys', 'layout'],
    ...['defaults', 'layers', 'holdTaps', 'tapDances', 'modMorphs', 'macros', 'combos', 'conditionalLayers'],
    ...['keyOverrides', 'leaderSequences', 'autocorrect', 'altRepeat', 'actionBindings', 'lighting'],
    ...['mouse', 'radio', 'power', 'displays', 'joystick', 'dongle', 'parts', 'export', 'communication', 'host'],
])
const EXPORT_KEYS = new Set([
    ...['target', 'vendorId', 'productId', 'features', 'firmwareConfig', 'vial', 'layouts', 'controller'],
    ...['firmwareList', 'firmware'],
])

/** Fields of the v2 format the firmware cannot take yet (plan F1-F7), and
 *  where they wait. Refused rather than dropped, so nothing is faked. */
const NOT_YET: readonly [(v: Obj) => boolean, string][] = [
    [(v) => isObj(v.host) && Object.keys(v.host).some((k) => k !== 'unicode'), 'host fields other than "unicode"'],
    [(v) => isObj(v.parts) && Object.keys(v.parts).some((k) => k !== 'sensor'), 'parts other than "sensor" (the firmware numbers parts by build order; part addressing by kind is not built)'],
    [(v) => isObj(v.export) && Object.keys(v.export).some((k) => !EXPORT_KEYS.has(k)), 'export.zmk / export.qmk (not read yet)'],
]

/** Throws on what a v2 file says that would otherwise be dropped. */
function refuseUnread(v: Obj): void {
    const unknown = Object.keys(v).filter((k) => !TOP_KEYS.has(k))
    const notYet = NOT_YET.filter(([has]) => has(v)).map(([, what]) => what)
    if (!unknown.length && !notYet.length) return
    throw new Error(
        [
            ...(unknown.length ? [`device JSON v2: unknown section${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}`] : []),
            ...notYet.map((w) => `device JSON v2: not supported yet: ${w}`),
        ].join('; '),
    )
}

/* ── down: v2 -> v1 surface ────────────────────────────────────────────────── */

/** Lower a device JSON v2 document to the v1 keymap surface (before validation). */
export function fromDeviceJson(raw: unknown): unknown {
    if (!isDeviceJson(raw)) return raw
    const v = raw as Obj
    refuseUnread(v)
    const name = String(v.name ?? '')
    const exp = isObj(v.export) ? v.export : {}
    const layout = isObj(v.layout) ? v.layout : {}

    const km: Obj = {
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: {
            name,
            ...pick(v, ['author', 'version', 'description']),
            target: exp.target ?? null,
            ...pick(exp, ['vendorId', 'productId']),
        },
    }
    const keyboard: Obj = {
        id: v.id ?? (slug(name) || name),
        name,
        ...omit(layout, ['options']),
        ...(layout.options !== undefined ? { layoutOptions: layout.options } : {}),
        ...pick(exp, ['features', 'firmwareConfig', 'vial', 'layouts', 'controller']),
        ...(exp.firmwareList !== undefined ? { firmware: exp.firmwareList } : {}),
        ...(v.lighting !== undefined ? { lighting: v.lighting } : {}),
    }
    km.keyboard = keyboard
    if (v.communication !== undefined) km.communication = v.communication
    if (isObj(v.board)) {
        const board = boardFromV2(v.board, km)
        if (Object.keys(board).length > 0) km.board = board
    }

    // keys: listed, or the full matrix grid, or one placeholder per binding.
    if (Array.isArray(v.keys)) keyboard.keys = v.keys.map(keyFromV2)
    else {
        const size = matrixSize(v.board)
        if (size) keyboard.keys = gridKeys(size[0], size[1])
    }

    if (v.defaults !== undefined) km.defaults = v.defaults
    if (v.host !== undefined) km.host = v.host

    // layers: {name: keys | {keys, encoders, sliders, rgb, description}} or a list.
    const layerEntries: [string, unknown][] = Array.isArray(v.layers)
        ? v.layers.map((l) => [String(isObj(l) ? l.name : ''), l])
        : isObj(v.layers)
          ? Object.entries(v.layers)
          : []
    km.layers = layerEntries.map(([lname, l]) => {
        const body = Array.isArray(l) ? { keys: l } : isObj(l) ? l : {}
        const cells = (body.keys ?? body.bindings ?? []) as unknown[]
        const layer: Obj = { name: lname, bindings: cells.map(actionFromV2) }
        if (body.description !== undefined) layer.description = body.description
        if (Array.isArray(body.encoders)) {
            layer.encoders = body.encoders.map((e) =>
                Array.isArray(e)
                    ? { cw: actionFromV2(e[0]), ccw: actionFromV2(e[1]), ...(e[2] !== undefined ? { press: actionFromV2(e[2]) } : {}) }
                    : e,
            )
        }
        if (body.sliders !== undefined) layer.sliders = body.sliders
        if (body.rgb !== undefined) layer.rgb = body.rgb
        return layer
    })
    if ((km.layers as unknown[]).length === 0) km.layers = [{ name: 'base', bindings: [] }]

    if (Array.isArray(keyboard.keys)) keyboard.keys = encodersFromV2(keyboard)
    if (!Array.isArray(keyboard.keys)) {
        // A board of buttons only has one key per button.
        const buttons = isObj(v.board) && Array.isArray(v.board.buttons) && v.board.matrix === undefined ? v.board.buttons.length : 0
        const n = Math.max(1, buttons, ...(km.layers as Obj[]).map((l) => (l.bindings as unknown[]).length))
        keyboard.keys = Array.from({ length: n }, (_, i) => ({ x: i, y: 0 }))
    }

    if (v.holdTaps !== undefined) km.holdTaps = list(v.holdTaps, holdTapFromV2)
    if (v.tapDances !== undefined) km.tapDances = list(v.tapDances, tapDanceFromV2)
    if (v.modMorphs !== undefined) km.modMorphs = list(v.modMorphs, modMorphFromV2)
    if (v.macros !== undefined) km.macros = list(v.macros, macroFromV2)
    if (Array.isArray(v.combos)) {
        km.combos = v.combos.map((c, i) => {
            if (!isObj(c)) return c
            const { do: action, ...rest } = c
            return { name: `combo_${i}`, ...rest, action: actionFromV2(action ?? c.action) }
        })
    }
    if (Array.isArray(v.conditionalLayers)) {
        km.conditionalLayers = v.conditionalLayers.map((cl) =>
            isObj(cl) && cl.ifLayers === undefined ? { ifLayers: cl.if, thenLayer: cl.then } : cl,
        )
    }
    if (Array.isArray(v.keyOverrides)) {
        km.keyOverrides = v.keyOverrides.map((ko) => {
            if (!isObj(ko)) return ko
            const out: Obj = { ...ko }
            for (const f of KEY_OVERRIDE_MODS) if (out[f] !== undefined) out[f] = mods(out[f])
            return out
        })
    }
    if (Array.isArray(v.leaderSequences)) {
        km.leaderSequences = v.leaderSequences.map((ls) => {
            if (!isObj(ls)) return ls
            const { do: action, ...rest } = ls
            return { ...rest, action: actionFromV2(action ?? ls.action) }
        })
    }
    if (isObj(v.autocorrect)) {
        km.autocorrect = Array.isArray(v.autocorrect.entries)
            ? v.autocorrect
            : { entries: Object.entries(v.autocorrect).map(([typo, correction]) => ({ typo, correction })) }
    }
    if (Array.isArray(v.altRepeat)) {
        km.altRepeat = v.altRepeat.map((p) => (Array.isArray(p) ? { a: usageForKey(p[0]), b: usageForKey(p[1]) } : p))
    }
    if (v.actionBindings !== undefined) km.actionBindings = v.actionBindings
    if (exp.firmware !== undefined) km.firmware = exp.firmware

    // node: identity + cluster in `node`, settings as top-level sections.
    const n = isObj(v.node) ? v.node : {}
    const node: Obj = omit(n, ['link', 'sides', 'bus'])
    if (n.link !== undefined) node.linkProfile = linkFromV2(n.link)
    if (n.sides !== undefined) node.clusterSides = n.sides
    if (n.bus !== undefined) {
        km.communication = { ...((km.communication as Obj | undefined) ?? {}), nodeBus: n.bus }
    }
    for (const s of NODE_SECTIONS) if (v[s] !== undefined) node[s] = s in BUTTON_SLOTS ? buttonActionsFromV2(v[s], s) : v[s]
    if (isObj(v.parts) && isObj(v.parts.sensor)) {
        const { part, ...defaults } = v.parts.sensor
        node.sensor = { ...(part !== undefined ? { part } : {}), ...(Object.keys(defaults).length ? { defaults } : {}) }
    }
    if (Object.keys(node).length > 0) km.node = node
    return fillPointerSlots(km)
}

/* ── up: v1 surface -> v2 ──────────────────────────────────────────────────── */

const KEYBOARD_EXPORT = ['features', 'firmwareConfig', 'vial', 'layouts', 'controller'] as const
const KEYBOARD_OWN = ['id', 'name', 'keys', 'lighting', 'firmware', 'layoutOptions', 'hardware', ...KEYBOARD_EXPORT] as const

/** Is this a layer list that must stay a list (a name that JS would reorder)? */
const needsLayerList = (names: string[]): boolean =>
    names.some((n) => /^(0|[1-9]\d*)$/.test(n)) || new Set(names).size !== names.length

/** Lift a v1 surface object (serialize's toSurfaceObject output) to device JSON v2. */
export function toDeviceJson(surface: Obj, style: DeviceJsonStyle = {}): Obj {
    const s = dropPointerSlots(surface)
    const meta = (s.meta ?? {}) as Obj
    const kb = { ...((s.keyboard ?? {}) as Obj) }
    const out: Obj = { remappr: 2, name: meta.name }
    if (kb.id !== undefined && kb.id !== (slug(meta.name) || meta.name)) out.id = kb.id
    Object.assign(out, pick(meta, ['author', 'version', 'description']))

    // node
    const n = isObj(s.node) ? s.node : {}
    const node: Obj = omit(n, ['linkProfile', 'clusterSides', 'sensor', ...NODE_SECTIONS])
    if (isObj(n.linkProfile)) node.link = linkToV2(n.linkProfile)
    if (n.clusterSides !== undefined) node.sides = n.clusterSides
    const comm = isObj(s.communication) ? s.communication : undefined
    if (comm?.nodeBus !== undefined) node.bus = comm.nodeBus
    if (Object.keys(node).length > 0) out.node = node

    const board = boardToV2(isObj(s.board) ? s.board : undefined, s)
    if (board) out.board = board
    const restComm = comm ? omit(comm, ['nodeBus', 'wireless']) : {}
    if (comm && isObj(comm.wireless)) {
        const w = omit(comm.wireless, ['protocols', 'coproc'])
        if (Object.keys(w).length > 0) restComm.wireless = w
    }
    if (Object.keys(restComm).length > 0) out.communication = restComm

    // keys
    const keys = encodersToV2(kb)
    const form = style.keys ?? 'tuple'
    if (!(form === 'grid' && isGrid(keys, s.board))) {
        out.keys = keys.map((k) => keyToV2(k, form === 'object' ? 'object' : 'tuple'))
    }
    const hw = isObj(kb.hardware) ? omit(kb.hardware, ['ws2812']) : {}
    const layout: Obj = omit(kb, KEYBOARD_OWN)
    if (Object.keys(hw).length > 0) layout.hardware = hw
    if (kb.layoutOptions !== undefined) layout.options = kb.layoutOptions
    if (Object.keys(layout).length > 0) out.layout = layout

    if (s.defaults !== undefined) out.defaults = s.defaults
    if (s.host !== undefined) out.host = s.host

    // layers
    const layers = (Array.isArray(s.layers) ? s.layers : []) as Obj[]
    const lifted = layers.map((l) => {
        const cells = ((l.bindings as unknown[] | undefined) ?? []).map((a) => actionToV2(a, style))
        const extra: Obj = {}
        if (l.description !== undefined) extra.description = l.description
        if (Array.isArray(l.encoders)) {
            extra.encoders = l.encoders.map((e) => {
                if (!isObj(e)) return e
                const t = [actionToV2(e.cw, style), actionToV2(e.ccw, style)]
                if (e.press !== undefined) t.push(actionToV2(e.press, style))
                return t
            })
        }
        if (l.sliders !== undefined) extra.sliders = l.sliders
        if (l.rgb !== undefined) extra.rgb = l.rgb
        return [String(l.name), Object.keys(extra).length > 0 ? { keys: cells, ...extra } : cells] as const
    })
    if (needsLayerList(lifted.map(([nm]) => nm))) {
        out.layers = lifted.map(([nm, body]) => (Array.isArray(body) ? { name: nm, keys: body } : { name: nm, ...body }))
    } else {
        out.layers = Object.fromEntries(lifted)
    }

    const ht = dict(s.holdTaps, holdTapToV2)
    if (ht) out.holdTaps = ht
    const td = dict(s.tapDances, (d) => tapDanceToV2(d, style))
    if (td) out.tapDances = td
    const mm = dict(s.modMorphs, (d) => modMorphToV2(d, style))
    if (mm) out.modMorphs = mm
    const mc = dict(s.macros, macroToV2)
    if (mc) out.macros = mc
    if (Array.isArray(s.combos)) {
        out.combos = s.combos.map((c, i) => {
            const { action, name, ...rest } = c as Obj
            return { ...(name !== `combo_${i}` ? { name } : {}), ...rest, do: actionToV2(action, style) }
        })
    }
    if (Array.isArray(s.conditionalLayers)) {
        out.conditionalLayers = s.conditionalLayers.map((cl) => ({ if: (cl as Obj).ifLayers, then: (cl as Obj).thenLayer }))
    }
    if (Array.isArray(s.keyOverrides)) {
        out.keyOverrides = (s.keyOverrides as Obj[]).map((ko) => {
            const o: Obj = { ...ko }
            for (const f of KEY_OVERRIDE_MODS) if (o[f] !== undefined) o[f] = friendlyMods(o[f])
            return o
        })
    }
    if (Array.isArray(s.leaderSequences)) {
        out.leaderSequences = s.leaderSequences.map((ls) => {
            const { action, ...rest } = ls as Obj
            return { ...rest, do: actionToV2(action, style) }
        })
    }
    if (isObj(s.autocorrect) && Array.isArray(s.autocorrect.entries)) {
        out.autocorrect = Object.fromEntries((s.autocorrect.entries as Obj[]).map((e) => [e.typo, e.correction]))
    }
    if (Array.isArray(s.altRepeat)) {
        out.altRepeat = (s.altRepeat as Obj[]).map((p) => [keyForUsage(p.a as number), keyForUsage(p.b as number)])
    }
    if (s.actionBindings !== undefined) out.actionBindings = s.actionBindings
    if (kb.lighting !== undefined) out.lighting = kb.lighting

    for (const sec of NODE_SECTIONS) if (n[sec] !== undefined) out[sec] = sec in BUTTON_SLOTS ? buttonActionsToV2(n[sec]) : n[sec]
    if (isObj(n.sensor)) {
        const sensor = n.sensor
        out.parts = { sensor: { ...(isObj(sensor.defaults) ? sensor.defaults : {}), ...pick(sensor, ['part']) } }
    }

    const exp: Obj = {
        ...(meta.target !== null && meta.target !== undefined ? { target: meta.target } : {}),
        ...pick(meta, ['vendorId', 'productId']),
        ...pick(kb, KEYBOARD_EXPORT),
        ...(kb.firmware !== undefined ? { firmwareList: kb.firmware } : {}),
        ...(s.firmware !== undefined ? { firmware: s.firmware } : {}),
    }
    if (Object.keys(exp).length > 0) out.export = exp
    return out
}

/* ── remappr.device documents (settings only) ──────────────────────────────── */

/** Lower a v2 settings-only file (mouse / joystick / dongle) to `remappr.device`. */
export function deviceSettingsFromDeviceJson(raw: unknown): unknown {
    if (!isDeviceSettingsJson(raw)) return raw
    const v = raw as Obj
    refuseUnread(v)
    const node = v.node as Obj
    const doc: Obj = {
        schemaVersion: 1,
        kind: 'remappr.device',
        meta: { name: String(v.name ?? ''), ...pick(v, ['author', 'version', 'description']) },
        personality: filePersonality(node),
        ...pick(v, ['actionBindings', 'dongle', 'radio', 'power', 'displays']),
        ...(isObj(node) && node.update !== undefined ? { update: node.update } : {}),
        ...(v.mouse !== undefined ? { mouse: buttonActionsFromV2(v.mouse, 'mouse') } : {}),
        ...(v.joystick !== undefined ? { joystick: buttonActionsFromV2(v.joystick, 'joystick') } : {}),
    }
    if (isObj(v.parts) && isObj(v.parts.sensor)) {
        const { part, ...settings } = v.parts.sensor
        doc.sensor = { ...(part !== undefined ? { index: part } : {}), ...(Object.keys(settings).length ? { settings } : {}) }
    }
    return doc
}

/** Lift a `remappr.device` document to a v2 settings-only file. */
export function deviceSettingsToDeviceJson(d: Obj): Obj {
    const meta = (d.meta ?? {}) as Obj
    const out: Obj = { remappr: 2, name: meta.name, ...pick(meta, ['author', 'version', 'description']) }
    out.node = { personality: d.personality, ...(d.update !== undefined ? { update: d.update } : {}) }
    Object.assign(out, pick(d, ['actionBindings', 'dongle', 'radio', 'power', 'displays']))
    if (d.mouse !== undefined) out.mouse = buttonActionsToV2(d.mouse)
    if (d.joystick !== undefined) out.joystick = buttonActionsToV2(d.joystick)
    if (isObj(d.sensor)) {
        out.parts = { sensor: { ...(isObj(d.sensor.settings) ? d.sensor.settings : {}), ...(d.sensor.index !== undefined ? { part: d.sensor.index } : {}) } }
    }
    return out
}

/* ── style detection + formatter ───────────────────────────────────────────── */

/** The forms a v2 file already uses, so a re-save keeps them (plan Q3, Q4, R9). */
export function detectDeviceJsonStyle(raw: unknown): DeviceJsonStyle {
    if (!isDeviceJson(raw)) return {}
    const v = raw as Obj
    const style: DeviceJsonStyle = {}
    if (v.keys === undefined && matrixSize(v.board)) style.keys = 'grid'
    else if (Array.isArray(v.keys) && v.keys.some(isObj)) style.keys = 'object'
    let long = 0
    let short = 0
    const visit = (a: unknown): void => {
        if (Array.isArray(a)) return a.forEach(visit)
        if (!isObj(a)) return
        for (const [k, val] of Object.entries(a)) {
            visit(val)
            const e = ACTION_BY_NAME.get(k)
            if (e && e[0] !== e[1]) (k === e[1] ? long++ : short++)
            if (k === 'bluetooth') long++
            if (k === 'bt') short++
        }
    }
    visit(v.layers)
    if (long > short) style.names = 'long'
    return style
}

const HEADER = ['remappr', 'name', 'id', 'author', 'version', 'description', 'node', 'board', 'keys', 'layout']

/** Arrays with one entry per key, laid out one physical row per line (plan R1). */
const PER_KEY_PARENTS = new Set(['layers', 'keys', 'bindings'])

/**
 * Format a v2 document (plan R1): header first, anything that fits in `width`
 * on one line, per-key arrays one keyboard row per line (rows from the keys'
 * `y`), keys one per line, other long arrays packed to the width.
 */
export function formatDeviceJson(doc: Obj, width = 100): string {
    const keys = Array.isArray(doc.keys) ? (doc.keys as unknown[]) : []
    const ys = keys.map((k) => (Array.isArray(k) ? k[1] : isObj(k) ? k.y : 0))
    const rows: number[] = []
    let prev: unknown = Symbol()
    for (const y of ys) {
        if (y === prev) rows[rows.length - 1]++
        else rows.push(1)
        prev = y
    }
    const perKey = keys.length > 0 && rows.length > 1 ? rows : undefined

    const inline = (v: unknown): string =>
        JSON.stringify(v, null, 1)
            .replace(/\n\s*/g, ' ')
            .replace(/\[ /g, '[')
            .replace(/ \]/g, ']')
            .replace(/\{ /g, '{')
            .replace(/ \}/g, '}')

    const fmt = (v: unknown, ind: number, path: string[]): string => {
        const pad = '  '.repeat(ind)
        const inner = '  '.repeat(ind + 1)
        const s = inline(v)
        const parent = path[path.length - 1]
        const isKeys = path.length === 1 && parent === 'keys'
        const rowLaid =
            Array.isArray(v) && perKey && v.length > 0 && v.length <= keys.length && !isKeys && path.some((p) => PER_KEY_PARENTS.has(p))
        if (!isObj(v) && !Array.isArray(v)) return s
        if ((Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0)) return s
        if (pad.length + s.length <= width && !rowLaid && !isKeys) return s
        if (isObj(v)) {
            const order = path.length === 0 ? [...HEADER.filter((k) => k in v), ...Object.keys(v).filter((k) => !HEADER.includes(k))] : Object.keys(v)
            return `{\n${order.map((k) => `${inner}${JSON.stringify(k)}: ${fmt(v[k], ind + 1, [...path, k])}`).join(',\n')}\n${pad}}`
        }
        const items = v.map((x, i) => {
            const t = inline(x)
            return inner.length + t.length <= width ? t : fmt(x, ind + 1, [...path, String(i)])
        })
        let lines: string[]
        if (isKeys || items.some((t) => t.includes('\n'))) lines = items
        else if (rowLaid) {
            lines = []
            let i = 0
            for (const n of perKey!) {
                if (i >= items.length) break
                lines.push(items.slice(i, i + n).join(', '))
                i += n
            }
        } else {
            lines = []
            let cur: string[] = []
            for (const t of items) {
                if (cur.length > 0 && inner.length + [...cur, t].join(', ').length > width) {
                    lines.push(cur.join(', '))
                    cur = []
                }
                cur.push(t)
            }
            lines.push(cur.join(', '))
        }
        return `[\n${lines.map((l) => inner + l).join(',\n')}\n${pad}]`
    }
    return fmt(doc, 0, []) + '\n'
}

/** Serialize a keymap as a formatted device JSON v2 file. Pass the style of the
 *  file it was loaded from (detectDeviceJsonStyle) to keep its forms. */
export function serializeDeviceJson(km: ConfigKeymap, style: DeviceJsonStyle = {}): string {
    return formatDeviceJson(toDeviceJson(toSurfaceObject(withoutDerived(km)), style))
}

/** What a v2 file never writes because the build derives it (plan rules 10, 11):
 *  a transform the keys' cells spell (R4), the default diode direction, a USB
 *  product equal to the name. */
export function withoutDerived(km: ConfigKeymap): ConfigKeymap {
    const lifted = liftTransform(km)
    return { ...lifted, board: withoutNameProduct(boardWithoutDefaults(lifted), km) }
}
