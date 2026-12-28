// Pattern check: no GoF pattern (-) — rejected — a ByteReader utility + a
// switch-based behavior-record reversal that mirrors blobWriter's ByteWriter and
// index.ts's lowerAction switch; a plain table walk, no GoF abstraction warranted.
//
// The inverse of the `remappr` compiler: RMBC blob → canonical ConfigKeymap. It
// MUST mirror firmware lib/config_blob/keymap_decode.c byte-for-byte — the same
// header validation, the same table layouts, the same 16-byte behavior records.
// `getKeymap()` reads the live config off the wire (READ_CONFIG_CHUNK) and runs
// it through here. Little-endian throughout.
//
// What the blob does NOT carry (and this decoder therefore synthesizes): layer
// names ("Layer N"), keyboard identity, and physical geometry. Real geometry is
// fetched live via GET_KEY_LAYOUT (proto-v2) and merged by the service; here the
// keyboard gets a synthetic single-row grid sized to num_positions.

import { HID_USAGE_DECODE } from '../../../catalog/entries'
import type { CanonicalKeyId } from '../../../catalog/types'
import type { AxesLayout } from '../../../clients/remappr/axesLayout'
import { DiagnosticBag, type Diagnostic } from '../../diagnostics'
import {
    DEF_DIR_VERSION,
    DEF_REF_SUBS,
    DefKind,
    decodeDefDir,
    defDirFingerprint,
    parseHoldTapDef,
    parseHoldTapUse,
    type DefDirEntry,
} from './defDir'
import { MODIFIERS, type Modifier } from '../../keycodes'
import type {
    ConfigHost,
    CanonAction,
    CanonAltRepeatPair,
    CanonHoldTapDef,
    CanonAutocorrectEntry,
    CanonSemanticAction,
    CanonCombo,
    CanonConditionalLayer,
    CanonEncoderBinding,
    CanonGeometry,
    CanonKeyPress,
    CanonKeyOverride,
    CanonLayer,
    CanonLeaderSequence,
    CanonMacro,
    CanonMacroStep,
    CanonModMorph,
    CanonTapDance,
    CanonTapDanceStep,
    ConfigClusterNode,
    ConfigClusterSide,
    ConfigKeymap,
    ConfigLinkProfile,
    ConfigLinkProfileOverride,
    ConfigPowerSettings,
    ConfigUpdateSettings,
    ConfigDisplay,
    ConfigRadioSettings,
    ConfigJoystick,
    ConfigMouse,
    ConfigNode,
    Direction,
    HoldTapFlavor,
    LightingAction,
    LightingTarget,
    LockAction as CanonLockAction,
    MouseButton,
    NodeFunction,
    OutputAction,
    PeripheralKind as CanonPeripheralKind,
} from '../../types'
import type { NodeBlocks } from '../../positions'
import {
    ACT_GAMEPAD_AXIS,
    ACT_GAMEPAD_BUTTON,
    ACT_GAMEPAD_HAT,
    type ActionBindingRecord,
    BehaviorType,
    BehaviorFlags,
    BLOB_HEADER_LEN,
    BLOB_MAGIC,
    BLOB_READER_VERSION,
    crc32,
    Flavor,
    LightingActionCode,
    LightingTargetCode,
    LockAction,
    CLUSTER_PSK_LEN,
    MACRO_FLAG_PRIVATE,
    MacroOp,
    MouseButtonCode,
    MouseDirCode,
    MouseOp,
    NameKind,
    OUTPUT_NO_PROFILE,
    OutputActionCode,
    PeripheralKind,
    Personality,
    SystemAction,
    TableId,
    CFG_ROLE_VALID,
    CFG_ROLE_COORD,
    FWD_MODE_PHYSICAL,
    CLUSTER_MODE_ALONE,
    CLUSTER_POWER_FOLLOW,
    CLUSTER_POWER_OWN,
    CLUSTER_TBL_HDR_LEN,
    CLUSTER_UID_MAX,
    CLUSTER_NODE_WIRE,
    CLUSTER_SIDE_WIRE,
    CLUSTER_TBL_V2_HDR_LEN,
    LINK_PROFILE_TBL_HDR_LEN,
    LINK_PROFILE_OVR_WIRE,
    LinkProfileId,
    POWER_TBL_LEN,
    UPDATE_TBL_LEN,
    RADIO_TBL_LEN_V1,
    bytesToHex,
    type BehaviorRecord,
} from './blobWriter'
import { readPower } from './power'
import { readUpdate } from './update'
import { needsWire, recordToWire } from './wire'
import { readRadio } from './radio'
import { JOYSTICK_ACTION_POSITIONS, joystickActionOf, readJoystickTable, withAxisParts } from './joystick'
import { MOUSE_ACTION_POSITIONS, mouseActionOf, readMouseTable } from './mouse'
import { readLighting } from './lighting'
import { UNICODE_MODE_NAMES } from '../../../clients/remappr/protocol'
import { matrixDefaultsFromParts } from './matrix'
import { readPartEntries } from './sensor'
import { readDisplayTable, withDisplaySettings } from './display'
import { readSliders } from './slider'

const HID_PAGE_KEYBOARD = 7
const HID_PAGE_CONSUMER = 12
const HID_PAGE_SYSTEM = 1

/** Decode result codes — mirror enum remappr_config_result (config_blob.h). */
export const DecodeCode = {
    OK: 0,
    TRUNCATED: -1,
    MAGIC: -2,
    READER_VER: -3,
    CRC: -4,
    TABLE_FRAME: -5,
    MISSING: -6,
    TABLE_VER: -7,
    BOUNDS: -8,
    REFERENCE: -9,
    CAPABILITY: -10,
    BUDGET: -11,
    DEVICE: -12,
} as const

export type DecodeCodeValue = (typeof DecodeCode)[keyof typeof DecodeCode]

const DECODE_CODE_NAME: Record<number, string> = {
    0: 'OK',
    [-1]: 'TRUNCATED',
    [-2]: 'MAGIC',
    [-3]: 'READER_VER',
    [-4]: 'CRC',
    [-5]: 'TABLE_FRAME',
    [-6]: 'MISSING',
    [-7]: 'TABLE_VER',
    [-8]: 'BOUNDS',
    [-9]: 'REFERENCE',
    [-10]: 'CAPABILITY',
    [-11]: 'BUDGET',
    [-12]: 'DEVICE',
}

/** Human label for a decode result code, e.g. "CRC mismatch (-4)". */
export function decodeCodeLabel(code: number): string {
    return `${DECODE_CODE_NAME[code] ?? 'UNKNOWN'} (${code})`
}

export interface DecodeResult {
    code: DecodeCodeValue
    /** The decoded keymap, present iff `code === OK`. */
    config?: ConfigKeymap
    /** The blob's monotonic config_version (header offset 8), present on OK. */
    configVersion?: number
    diagnostics: readonly Diagnostic[]
}

/* ── little-endian reader ───────────────────────────────────────────────── */

// pattern-check: skip — bounds check added to the existing reader (bug fix)
/** A read ran past the end of its table frame (or of the buffer). Decoders turn
 *  it into TABLE_FRAME, as the firmware does for a short table. */
export class FrameOverrun extends Error {
    constructor(pos: number, end: number) {
        super(`read past the end of the table (offset ${pos}, end ${end})`)
        this.name = 'FrameOverrun'
    }
}

export class ByteReader {
    pos = 0
    private readonly end: number
    /** `end` bounds every read (exclusive); a read past it throws FrameOverrun
     *  instead of running into the next table or reading `undefined` as 0. */
    constructor(
        private readonly b: Uint8Array,
        end: number = b.length,
    ) {
        this.end = Math.min(end, b.length)
    }
    /** A reader over one table frame's payload, positioned at its start. */
    static frame(b: Uint8Array, t: { start: number; end: number }): ByteReader {
        const r = new ByteReader(b, t.end)
        r.seek(t.start)
        return r
    }
    get length(): number {
        return this.end
    }
    remaining(): number {
        return this.end - this.pos
    }
    private need(n: number): void {
        if (this.pos + n > this.end) throw new FrameOverrun(this.pos, this.end)
    }
    u8(): number {
        this.need(1)
        return this.b[this.pos++]
    }
    u16(): number {
        this.need(2)
        const v = this.b[this.pos] | (this.b[this.pos + 1] << 8)
        this.pos += 2
        return v
    }
    u32(): number {
        this.need(4)
        const v =
            (this.b[this.pos] |
                (this.b[this.pos + 1] << 8) |
                (this.b[this.pos + 2] << 16) |
                (this.b[this.pos + 3] << 24)) >>>
            0
        this.pos += 4
        return v
    }
    seek(p: number): void {
        this.pos = p
    }
}

/* ── reverse enum lookups ───────────────────────────────────────────────── */

// pattern-check: skip pure {name:number}→Map<number,name> inversion helper
function invert<T extends Record<string, number>>(o: T): Map<number, keyof T> {
    const m = new Map<number, keyof T>()
    for (const k in o) m.set(o[k], k)
    return m
}

const SYSTEM_BY_CODE = invert(SystemAction)
const MOUSE_BTN_BY_CODE = invert(MouseButtonCode)
const MOUSE_DIR_BY_CODE = invert(MouseDirCode)
const OUTPUT_BY_CODE = invert(OutputActionCode)
const LIGHT_ACTION_BY_CODE = invert(LightingActionCode)

// remappr_th_flavor → ZMK flavor string (the canonical model's vocabulary).
const FLAVOR_BY_CODE: Record<number, HoldTapFlavor> = {
    [Flavor.HoldPreferred]: 'hold-preferred',
    [Flavor.Balanced]: 'balanced',
    [Flavor.TapPreferred]: 'tap-preferred',
    [Flavor.TapUnlessInterrupted]: 'tap-unless-interrupted',
}

/** Keyboard-page HID usage → canonical key id, or null if not in the catalog. */
function usageToKey(usage: number): CanonicalKeyId | null {
    return HID_USAGE_DECODE.get((HID_PAGE_KEYBOARD << 16) | usage) ?? null
}

/** Consumer-page HID usage → canonical key id, or null if not in the catalog. */
function consumerUsageToKey(usage: number): CanonicalKeyId | null {
    return HID_USAGE_DECODE.get((HID_PAGE_CONSUMER << 16) | usage) ?? null
}

/** GD System-Control HID usage → canonical key id, or null if not in catalog. */
function systemUsageToKey(usage: number): CanonicalKeyId | null {
    return HID_USAGE_DECODE.get((HID_PAGE_SYSTEM << 16) | usage) ?? null
}

/** Single modifier-mask bit → Modifier (lowest set bit wins). */
// Exactly one modifier: a multi-mod mask has no single-modifier canonical form,
// so its cell decodes as unmodeled and is carried as read (wire.ts) instead of
// keeping only the lowest modifier.
function maskToMod(mask: number): Modifier | null {
    const i = MODIFIERS.findIndex((_, bit) => mask === 1 << bit)
    return i < 0 ? null : MODIFIERS[i]
}

/** Modifier mask → Modifier[] (for KEY_MODS hold). */
function maskToMods(mask: number): Modifier[] {
    const out: Modifier[] = []
    for (let i = 0; i < 8; i++) if (mask & (1 << i)) out.push(MODIFIERS[i])
    return out
}

/* ── behavior record → CanonAction ──────────────────────────────────────── */

interface DecodeCtx {
    layerName: (i: number) => string
    macroRef: (i: number) => string
    diag: DiagnosticBag
    path: (string | number)[]
    /** The decoded SUBS pool a composite record's sub_index/sub_count slices. */
    subs: BehaviorRecord[]
    /** Composite definitions reconstructed while walking the BEHAVIOR table; a
     *  TAP_DANCE / MOD_MORPH cell decodes to a `ref` into these and pushes the
     *  reconstructed def here (keyed unique by sub_index). */
    tapDances: CanonTapDance[]
    modMorphs: CanonModMorph[]
    /** Real DT names from TBL_NAMES, keyed by sub_index (§24). Return the name
     *  when present so the def id (and every binding ref) is the real label
     *  instead of the synthetic td_N / mm_N. */
    tdName: (subIndex: number) => string | undefined
    mmName: (subIndex: number) => string | undefined
    /** The hold_tap use TBL_DEF_DIR records for a SUBS index, if any. */
    subUse?: (subIndex: number) => CanonAction | undefined
}

// Build a key_press, threading the original mods through (KEY_MODS).
function keyPress(usage: number, mods: Modifier[]): CanonKeyPress {
    const key = usageToKey(usage)
    const kp: CanonKeyPress = { type: 'key_press', key: key ?? '' }
    if (mods.length) kp.mods = mods
    return kp
}

/** A sticky record's release-after (its tapping_term_ms), when set. */
const releaseAfter = (rec: BehaviorRecord): { releaseAfterMs?: number } =>
    rec.tappingTermMs ? { releaseAfterMs: rec.tappingTermMs } : {}

// One behavior record → a CanonAction. When the canonical form cannot hold the
// record in full, the action carries the record as `_wire` (wire.ts), and the
// compiler writes it back, so a save keeps what the binding really does.
function behaviorToAction(rec: BehaviorRecord, ctx: DecodeCtx): CanonAction {
    const action = behaviorToCanon(rec, ctx)
    return needsWire(rec, action.type)
        ? { ...action, _wire: recordToWire(rec) }
        : action
}

// The inverse of lowerAction: one 16-byte behavior record → a CanonAction. Types
// the canonical model can't yet express (extended system / mouse / lighting
// sub-codes, multi-mod sticky and mod-tap) decode to `none` + a diagnostic.
function behaviorToCanon(rec: BehaviorRecord, ctx: DecodeCtx): CanonAction {
    const { diag, path } = ctx
    const unmodeled = (what: string): CanonAction => {
        diag.warn(
            `behavior ${what} has no canonical form yet — shown as none, kept as read`,
            path,
        )
        return { type: 'none' }
    }
    const keyOf = (usage: number): CanonicalKeyId | null => {
        const k = usageToKey(usage)
        if (k === null)
            diag.warn(`unknown keyboard usage 0x${usage.toString(16)}`, path)
        return k
    }

    switch (rec.type) {
        case BehaviorType.None:
            return { type: 'none' }
        case BehaviorType.Trans:
            return { type: 'transparent' }
        case BehaviorType.Key: {
            const k = keyOf(rec.tap)
            return k ? { type: 'key_press', key: k } : { type: 'none' }
        }
        case BehaviorType.KeyMods: {
            const k = keyOf(rec.tap)
            return k ? keyPress(rec.tap, maskToMods(rec.hold)) : { type: 'none' }
        }
        case BehaviorType.Consumer: {
            const k = consumerUsageToKey(rec.tap)
            if (k === null) {
                diag.warn(`unknown consumer usage 0x${rec.tap.toString(16)}`, path)
                return { type: 'none' }
            }
            return { type: 'key_press', key: k }
        }
        case BehaviorType.SysCtrl: {
            const k = systemUsageToKey(rec.tap)
            if (k === null) {
                diag.warn(
                    `unknown system-control usage 0x${rec.tap.toString(16)}`,
                    path,
                )
                return { type: 'none' }
            }
            return { type: 'key_press', key: k }
        }
        case BehaviorType.ModTap: {
            const k = keyOf(rec.tap)
            const mod = maskToMod(rec.hold)
            if (!k || !mod) return unmodeled('mod_tap')
            return tapHold(k, { type: 'modifier', modifier: mod }, rec)
        }
        case BehaviorType.LayerTap: {
            const k = keyOf(rec.tap)
            if (!k) return { type: 'none' }
            return tapHold(
                k,
                { type: 'layer', layer: ctx.layerName(rec.hold) },
                rec,
            )
        }
        case BehaviorType.Momentary:
            return { type: 'layer', mode: 'momentary', layer: ctx.layerName(rec.hold) }
        case BehaviorType.To:
            return { type: 'layer', mode: 'to', layer: ctx.layerName(rec.hold) }
        case BehaviorType.ToggleLayer:
            return { type: 'layer', mode: 'toggle', layer: ctx.layerName(rec.hold) }
        case BehaviorType.StickyLayer:
            return {
                type: 'layer',
                mode: 'sticky',
                layer: ctx.layerName(rec.hold),
                ...releaseAfter(rec),
            }
        case BehaviorType.StickyMod: {
            const mod = maskToMod(rec.hold)
            if (!mod) return unmodeled('sticky_mod')
            // The sticky_key canonical form names the modifier *key* (e.g.
            // key.keyboard_left_shift), whose usage is 0xE0 + bit index.
            const usage = 0xe0 + MODIFIERS.indexOf(mod)
            const k = usageToKey(usage)
            return k
                ? { type: 'sticky_key', key: k, ...releaseAfter(rec) }
                : unmodeled('sticky_mod')
        }
        case BehaviorType.StickyKey: {
            // One-shot non-mod key (BH_STICKY_KEY); the modifier form decodes
            // from StickyMod above — both round-trip to canonical sticky_key.
            const k = keyOf(rec.tap)
            return k
                ? { type: 'sticky_key', key: k, ...releaseAfter(rec) }
                : unmodeled('sticky_key')
        }
        case BehaviorType.KeyToggle: {
            const k = keyOf(rec.tap)
            return k ? { type: 'key_toggle', key: k } : { type: 'none' }
        }
        case BehaviorType.KeyRepeat:
            return { type: 'key_repeat' }
        case BehaviorType.CapsWord:
            return { type: 'caps_word' }
        case BehaviorType.Macro:
            return { type: 'macro', ref: ctx.macroRef(rec.tap) }
        case BehaviorType.System: {
            const name = SYSTEM_BY_CODE.get(rec.tap)
            if (name === 'reset') return { type: 'reset' }
            if (name === 'bootloader') return { type: 'bootloader' }
            if (name === 'soft_off') return { type: 'soft_off' }
            if (name === 'battery_show') return { type: 'battery_show' }
            if (name === 'peer_pair') return { type: 'peer_pair' }
            if (name === 'factory_reset') return { type: 'factory_reset' }
            if (name === 'ext_power_toggle')
                return { type: 'ext_power', action: 'toggle' }
            if (name === 'ext_power_on')
                return { type: 'ext_power', action: 'on' }
            if (name === 'ext_power_off')
                return { type: 'ext_power', action: 'off' }
            return unmodeled(`system(${name ?? rec.tap})`)
        }
        case BehaviorType.Mouse: {
            if (rec.tap === MouseOp.key) {
                const btn = MOUSE_BTN_BY_CODE.get(rec.hold)
                return btn
                    ? { type: 'mouse_key', button: btn as MouseButton }
                    : unmodeled('mouse_key')
            }
            if (rec.tap === MouseOp.move) {
                const dir = MOUSE_DIR_BY_CODE.get(rec.hold)
                return dir
                    ? { type: 'mouse_move', direction: dir as Direction }
                    : unmodeled('mouse_move')
            }
            if (rec.tap === MouseOp.scroll) {
                const dir = MOUSE_DIR_BY_CODE.get(rec.hold)
                return dir
                    ? { type: 'mouse_scroll', direction: dir as Direction }
                    : unmodeled('mouse_scroll')
            }
            return unmodeled('mouse_dragscroll')
        }
        case BehaviorType.Output: {
            const action = OUTPUT_BY_CODE.get(rec.tap)
            if (!action) return unmodeled('output')
            const out: CanonAction = {
                type: 'output',
                action: action as OutputAction,
            }
            if (rec.hold !== OUTPUT_NO_PROFILE) out.profile = rec.hold
            return out
        }
        case BehaviorType.Lighting: {
            const action = LIGHT_ACTION_BY_CODE.get(rec.tap) as
                | LightingAction
                | undefined
            const target = LIGHTING_TARGET_BY_CODE.get(rec.hold) as
                | LightingTarget
                | undefined
            if (!action || !target) return unmodeled('lighting')
            const lit: Extract<CanonAction, { type: 'lighting' }> = {
                type: 'lighting',
                target,
                action,
            }
            if (rec.tap === LightingActionCode.color) {
                lit.hue = rec.tappingTermMs
                lit.saturation = rec.quickTapMs
                lit.brightness = rec.requirePriorIdleMs
            } else if (rec.tap === LightingActionCode.set) {
                lit.level = rec.requirePriorIdleMs
            }
            return lit
        }
        // pattern-check: skip — §5.2 behavior_type 20..36 → CanonAction reversal
        case BehaviorType.AutoShift: {
            const k = keyOf(rec.tap)
            return k
                ? {
                      type: 'auto_shift',
                      key: k,
                      mods: maskToMods(rec.hold),
                      ...(rec.tappingTermMs ? { timeoutMs: rec.tappingTermMs } : {}),
                      ...(rec.quickTapMs ? { quickTapMs: rec.quickTapMs } : {}),
                      ...(rec.requirePriorIdleMs
                          ? { requirePriorIdleMs: rec.requirePriorIdleMs }
                          : {}),
                  }
                : { type: 'none' }
        }
        case BehaviorType.AltRepeat:
            return { type: 'alt_repeat' }
        case BehaviorType.LayerLock:
            return { type: 'layer_lock' }
        case BehaviorType.LayerMod:
            return {
                type: 'layer_mod',
                layer: ctx.layerName(rec.hold),
                mods: maskToMods(rec.tap),
            }
        case BehaviorType.LayerTapToggle:
            return {
                type: 'tap_toggle',
                layer: ctx.layerName(rec.hold),
                ...(rec.tappingTermMs ? { tappingTermMs: rec.tappingTermMs } : {}),
            }
        case BehaviorType.ToSaved:
            return { type: 'set_base_saved', layer: ctx.layerName(rec.hold) }
        case BehaviorType.AutoLayer:
            return { type: 'auto_layer', layer: ctx.layerName(rec.hold) }
        case BehaviorType.GuiLock: {
            const a = LOCK_BY_CODE.get(rec.tap)
            return a ? { type: 'gui_lock', action: a } : unmodeled('gui_lock')
        }
        case BehaviorType.Secure: {
            const a = LOCK_BY_CODE.get(rec.tap)
            return a ? { type: 'secure', action: a } : unmodeled('secure')
        }
        case BehaviorType.Autocorrect: {
            const a = LOCK_BY_CODE.get(rec.tap)
            return a
                ? { type: 'autocorrect', action: a }
                : unmodeled('autocorrect')
        }
        case BehaviorType.TuneTerm:
            return { type: 'tune_tap_term', ms: rec.tap }
        case BehaviorType.Unicode:
            return { type: 'unicode', codepoint: rec.tap }
        case BehaviorType.MacroRecord:
            return { type: 'macro_record', slot: rec.tap }
        case BehaviorType.MacroPlay:
            return { type: 'macro_play', slot: rec.tap }
        case BehaviorType.Leader:
            return rec.tap
                ? { type: 'leader', windowMs: rec.tap }
                : { type: 'leader' }
        case BehaviorType.Peripheral: {
            const kind = PERIPHERAL_BY_CODE.get(rec.tap)
            return kind
                ? { type: 'peripheral', kind, code: rec.hold }
                : unmodeled('peripheral')
        }
        case BehaviorType.TapDance:
            return decodeTapDance(rec, ctx)
        case BehaviorType.ModMorph:
            return decodeModMorph(rec, ctx)
        default:
            // Any extended sub-code with no standalone canonical form decodes to
            // none so the keymap still forms.
            return unmodeled(`type ${rec.type}`)
    }
}

// MOD_MORPH (9) / TAP_DANCE (10) → a `ref` into a reconstructed definition. The
// firmware carries no name, so the ref is synthesized from the sub_index (unique
// per composite — distinct composites own distinct, non-overlapping sub slices).
function decodeTapDance(rec: BehaviorRecord, ctx: DecodeCtx): CanonAction {
    const ref = ctx.tdName(rec.subIndex) ?? `td_${rec.subIndex}`
    const taps: CanonTapDanceStep[] = []
    for (let i = 0; i < rec.subCount; i++) {
        const sub = ctx.subs[rec.subIndex + i]
        if (!sub) {
            ctx.diag.error(
                `tap_dance sub ${rec.subIndex + i} out of range`,
                ctx.path,
            )
            break
        }
        taps.push({
            count: i + 1,
            action:
                ctx.subUse?.(rec.subIndex + i) ??
                behaviorToAction(sub, {
                    ...ctx,
                    path: [...ctx.path, 'taps', i + 1],
                }),
        })
    }
    const def: CanonTapDance = { id: ref, taps }
    if (rec.tappingTermMs) def.tappingTermMs = rec.tappingTermMs
    ctx.tapDances.push(def)
    return { type: 'tap_dance', ref }
}

// pattern-check: skip — decoder branch mirroring the encoder's morph shapes
function decodeModMorph(rec: BehaviorRecord, ctx: DecodeCtx): CanonAction {
    const ref = ctx.mmName(rec.subIndex) ?? `mm_${rec.subIndex}`
    const sub0 = ctx.subs[rec.subIndex]
    const sub1 = ctx.subs[rec.subIndex + 1]
    if (rec.subCount < 2 || !sub0 || !sub1) {
        ctx.diag.error(`mod_morph "${ref}" needs two sub-behaviors`, ctx.path)
        return { type: 'none' }
    }
    // The exact shape the encoder emits for grave_escape (ANY-mod morph over
    // Shift|GUI, Esc → grave, no suppression) round-trips to the canonical
    // grave_escape token instead of a synthetic mod_morph def.
    if (
        (rec.flags & BehaviorFlags.MORPH_ANY_MOD) !== 0 &&
        rec.hold === 0xaa &&
        !(rec.flags & BehaviorFlags.MORPH_SUPPRESS_MODS) &&
        sub0.type === BehaviorType.Key &&
        sub0.tap === 0x29 &&
        sub1.type === BehaviorType.Key &&
        sub1.tap === 0x35
    )
        return { type: 'grave_escape' }
    if (rec.flags & BehaviorFlags.MORPH_ANY_MOD)
        ctx.diag.warn(
            `mod_morph "${ref}" uses ANY-mod matching — the canonical schema ` +
                `models only ALL-mod morphs; decoding as ALL`,
            ctx.path,
        )
    const mods = maskToMods(rec.hold)
    const def: CanonModMorph = {
        id: ref,
        mods,
        bindings: [
            ctx.subUse?.(rec.subIndex) ??
                behaviorToAction(sub0, { ...ctx, path: [...ctx.path, 'bindings', 0] }),
            ctx.subUse?.(rec.subIndex + 1) ??
                behaviorToAction(sub1, { ...ctx, path: [...ctx.path, 'bindings', 1] }),
        ],
    }
    // No SUPPRESS flag ⇒ the trigger mods passed through (ZMK keep-mods = all).
    // An explicit suppress mask in `tap` keeps the mods OUTSIDE that mask.
    if (!(rec.flags & BehaviorFlags.MORPH_SUPPRESS_MODS)) def.keepMods = mods
    else if (rec.tap !== 0 && (rec.hold & ~rec.tap) !== 0)
        def.keepMods = maskToMods(rec.hold & ~rec.tap)
    ctx.modMorphs.push(def)
    return { type: 'mod_morph', ref }
}

// LIGHTING target inversion can't use the shared `invert` helper directly
// because the canonical union only models underglow/backlight/per_key (no
// INDICATOR). Drop indicator here so a stray one decodes to `unmodeled`.
const LIGHTING_TARGET_BY_CODE = new Map<number, string>([
    [LightingTargetCode.underglow, 'underglow'],
    [LightingTargetCode.backlight, 'backlight'],
    [LightingTargetCode.per_key, 'per_key'],
])

// pattern-check: skip — inverse code→name maps mirroring the encoder enums
const LOCK_BY_CODE = new Map<number, CanonLockAction>(
    (Object.entries(LockAction) as [CanonLockAction, number][]).map(
        ([name, code]) => [code, name],
    ),
)
const PERIPHERAL_BY_CODE = new Map<number, CanonPeripheralKind>(
    (Object.entries(PeripheralKind) as [CanonPeripheralKind, number][]).map(
        ([name, code]) => [code, name],
    ),
)

function tapHold(
    tapKey: CanonicalKeyId,
    hold: Extract<CanonAction, { type: 'tap_hold' }>['hold'],
    rec: BehaviorRecord,
): CanonAction {
    const th: Extract<CanonAction, { type: 'tap_hold' }> = {
        type: 'tap_hold',
        tap: { type: 'key_press', key: tapKey },
        hold,
        flavor: FLAVOR_BY_CODE[rec.flavor] ?? 'balanced',
    }
    if (rec.tappingTermMs) th.tappingTermMs = rec.tappingTermMs
    if (rec.quickTapMs) th.quickTapMs = rec.quickTapMs
    if (rec.requirePriorIdleMs) th.requirePriorIdleMs = rec.requirePriorIdleMs
    if (rec.flags & BehaviorFlags.RETRO_TAP) th.retroTap = true
    if (rec.flags & BehaviorFlags.HOLD_TRIGGER_ON_RELEASE)
        th.holdTriggerOnRelease = true
    return th
}

/* ── table walk ─────────────────────────────────────────────────────────── */

export interface TableFrame {
    id: number
    version: number
    start: number // payload start
    end: number // payload end (exclusive)
}

function parseBehaviorRecord(r: ByteReader): BehaviorRecord {
    const type = r.u8()
    const flavor = r.u8()
    const flags = r.u8()
    const subCount = r.u8()
    const tap = r.u16()
    const hold = r.u16()
    const tappingTermMs = r.u16()
    const quickTapMs = r.u16()
    const requirePriorIdleMs = r.u16()
    const subIndex = r.u16()
    return {
        type,
        flavor,
        flags,
        subCount,
        tap,
        hold,
        tappingTermMs,
        quickTapMs,
        requirePriorIdleMs,
        subIndex,
    }
}

/**
 * Decode an RMBC blob into a canonical ConfigKeymap. Validates the 20-byte
 * header (magic / min_reader / CRC32-over-body) exactly like the firmware, then
 * walks the table frames. Header-level failures return a `code` and no config;
 * intra-table reference issues surface as diagnostics with a best-effort config.
 */
/** A blob's validated header and its table frames (payloads not yet read). */
export interface BlobFrames {
    code: DecodeCodeValue
    /** Header config_version; meaningful when `code === OK`. */
    configVersion: number
    frames: TableFrame[]
    /** The CRC did not match because the device blanked a secret on read-back
     *  (a private macro's steps, the cluster key), not because the bytes are
     *  damaged. Present on OK only. */
    redacted?: boolean
}

/**
 * Validate the 20-byte header (magic / min_reader / CRC32-over-body) exactly
 * like the firmware, then split the body into table frames. Shared by the
 * keymap decoder and the device decoder (device.ts).
 */
export function readBlobFrames(bytes: Uint8Array): BlobFrames {
    const fail = (code: DecodeCodeValue): BlobFrames => ({
        code,
        configVersion: 0,
        frames: [],
    })

    // ── header ──
    if (bytes.length < BLOB_HEADER_LEN) return fail(DecodeCode.TRUNCATED)
    const h = new ByteReader(bytes)
    const magic = h.u32()
    if (magic !== BLOB_MAGIC) return fail(DecodeCode.MAGIC)
    h.u16() // schema version — consumed to advance the reader; not otherwise used
    const minReader = h.u16()
    if (minReader > BLOB_READER_VERSION) return fail(DecodeCode.READER_VER)
    const configVersion = h.u32()
    const bodyLen = h.u32()
    const crcStored = h.u32()
    if (bodyLen > bytes.length - BLOB_HEADER_LEN) return fail(DecodeCode.TRUNCATED)
    const body = bytes.subarray(BLOB_HEADER_LEN, BLOB_HEADER_LEN + bodyLen)
    const crcOk = crc32(body) === crcStored

    // ── table frames ──
    const frames: TableFrame[] = []
    let off = BLOB_HEADER_LEN
    const bodyEnd = BLOB_HEADER_LEN + bodyLen
    while (off + 8 <= bodyEnd) {
        const fr = new ByteReader(bytes)
        fr.seek(off)
        const id = fr.u16()
        const version = fr.u16()
        const len = fr.u32()
        const start = off + 8
        if (start + len > bodyEnd) return fail(DecodeCode.TABLE_FRAME)
        frames.push({ id, version, start, end: start + len })
        off = start + len
    }
    // A 1..7-byte remainder cannot hold a table header; the firmware validator
    // refuses it (config_blob.c), so a blob the device would reject never
    // decodes here as if it were fine.
    if (off !== bodyEnd) return fail(DecodeCode.TABLE_FRAME)
    if (crcOk) return { code: DecodeCode.OK, configVersion, frames }
    // READ_CONFIG_CHUNK blanks the secrets (§17, §6 N5b) under a CRC the
    // device computed over the real bytes, so a blob read off a device that
    // holds one never matches its CRC.
    if (!holdsBlankedSecret(bytes, frames)) return fail(DecodeCode.CRC)
    return { code: DecodeCode.OK, configVersion, frames, redacted: true }
}

const allZero = (b: Uint8Array): boolean => b.every((v) => v === 0)

/** Whether a blanked secret sits in `bytes`: a TBL_MACRO v2 private macro with
 *  all-zero steps, or a TBL_CLUSTER_SEC with an all-zero key. */
function holdsBlankedSecret(bytes: Uint8Array, frames: TableFrame[]): boolean {
    return frames.some((t) => {
        if (t.id === TableId.ClusterSec) {
            const key = bytes.subarray(t.start, t.start + CLUSTER_PSK_LEN)
            return t.end - t.start >= CLUSTER_PSK_LEN && allZero(key)
        }
        return t.id === TableId.Macro && t.version >= 2 && hasBlankedPrivateMacro(bytes, t)
    })
}

// Walk a TBL_MACRO v2 like the firmware redactor (decode_macros.c) does.
function hasBlankedPrivateMacro(bytes: Uint8Array, t: TableFrame): boolean {
    if (t.end - t.start < 2) return false
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const count = dv.getUint16(t.start, true)
    let p = t.start + 2
    for (let i = 0; i < count && p + 4 <= t.end; i++) {
        const steps = dv.getUint16(p, true) * 4
        const flags = bytes[p + 2]
        p += 4
        if (p + steps > t.end) return false
        const blanked = steps > 0 && allZero(bytes.subarray(p, p + steps))
        if ((flags & MACRO_FLAG_PRIVATE) !== 0 && blanked) return true
        p += steps
    }
    return false
}

/** What decoding a keymap may know about the device beside the blob. */
export interface KeymapDecodeOpts {
    /** What the node does, by its function bits: the blob does not say. */
    functions?: readonly NodeFunction[]
    /** Where its pointer and gamepad buttons start. Without it their actions
     *  stay in `actionBindings`, at their positions. */
    blocks?: NodeBlocks
    /** Where the device keeps its analog inputs (its AXES parts). */
    axes?: AxesLayout
}

/** A TBL_JOYSTICK that sits next to a keyboard's keymap: version 2 in a blob
 *  that is not a joystick's or another device's. */
export function isKeyboardJoystick(frames: readonly TableFrame[], t: TableFrame, bytes: Uint8Array): boolean {
    const p = frames.find((f) => f.id === TableId.Personality)
    return t.version === 2 && (!p || p.end <= p.start || bytes[p.start] <= Personality.keyboard)
}

export function decodeRemapprBlob(bytes: Uint8Array, opts: KeymapDecodeOpts = {}): DecodeResult {
    try {
        return decodeBlobTables(bytes, opts)
    } catch (e) {
        if (!(e instanceof FrameOverrun)) throw e
        const diag = new DiagnosticBag()
        diag.error(e.message)
        return { code: DecodeCode.TABLE_FRAME, diagnostics: diag.all }
    }
}

// The decode proper. Every table reader is bounded to its frame, so a short
// table throws FrameOverrun, which decodeRemapprBlob reports as TABLE_FRAME.
function decodeBlobTables(bytes: Uint8Array, opts: KeymapDecodeOpts): DecodeResult {
    const diag = new DiagnosticBag()
    const fail = (code: DecodeCodeValue): DecodeResult => ({
        code,
        diagnostics: diag.all,
    })

    const parsed = readBlobFrames(bytes)
    if (parsed.code !== DecodeCode.OK) return fail(parsed.code)
    const { configVersion, frames } = parsed
    const table = (id: number): TableFrame | undefined =>
        frames.find((f) => f.id === id)

    // ── LAYER (required) ──
    const layerT = table(TableId.Layer)
    if (!layerT) return fail(DecodeCode.MISSING)
    if (layerT.version !== 1) return fail(DecodeCode.TABLE_VER)
    if (layerT.end - layerT.start < 8) return fail(DecodeCode.TABLE_FRAME)
    const lr = ByteReader.frame(bytes, layerT)
    const numLayers = lr.u16()
    const numPositions = lr.u16()
    const defaultTermMs = lr.u16()
    const releaseDebounceMs = lr.u16()
    // Optional §20 timing tail (dlen >= 14): engine eager-press debounce + the
    // matrix-scan debounce pair. 0 = keep the devicetree value.
    let pressDebounceMs = 0
    let matrixPressDebounceMs = 0
    let matrixReleaseDebounceMs = 0
    if (layerT.end - layerT.start >= 14) {
        pressDebounceMs = lr.u16()
        matrixPressDebounceMs = lr.u16()
        matrixReleaseDebounceMs = lr.u16()
    }
    // v3 engine timing tail (dlen >= 24): caps-word idle, sticky release-after
    // default, macro default wait/tap, matrix poll period. Read sequentially
    // after the v2 tail (cursor sits at byte 14). 0 = firmware default.
    let capsWordIdleMs = 0
    let stickyReleaseDefaultMs = 0
    let macroDefaultWaitMs = 0
    let macroDefaultTapMs = 0
    let matrixPollPeriodMs = 0
    if (layerT.end - layerT.start >= 24) {
        capsWordIdleMs = lr.u16()
        stickyReleaseDefaultMs = lr.u16()
        macroDefaultWaitMs = lr.u16()
        macroDefaultTapMs = lr.u16()
        matrixPollPeriodMs = lr.u16()
    }
    // v4 tail (dlen >= 30): mouse-key steps, unicode mode, reserved.
    let mouseKeyStep = 0
    let scrollStep = 0
    let unicodeMode: ConfigHost['unicode']
    if (layerT.end - layerT.start >= 30) {
        mouseKeyStep = lr.u16()
        scrollStep = lr.u16()
        const mode = lr.u8()
        if (mode) unicodeMode = UNICODE_MODE_NAMES[mode]
    }
    if (numLayers === 0 || numPositions === 0) return fail(DecodeCode.BOUNDS)
    // Matrix timing a MATRIX part holds (TBL_PART) wins over the tail, as on
    // the device (compilers/remappr/matrix.ts).
    const partT = table(TableId.Sensor)
    const partEntries = partT
        ? readPartEntries(bytes, partT.start, partT.end)
        : []
    if (typeof partEntries === 'string') diag.warn(`part table: ${partEntries}`)
    const matrix =
        typeof partEntries === 'string'
            ? {}
            : matrixDefaultsFromParts(partEntries)
    matrixPressDebounceMs = matrix.matrixPressDebounceMs ?? matrixPressDebounceMs
    matrixReleaseDebounceMs =
        matrix.matrixReleaseDebounceMs ?? matrixReleaseDebounceMs
    matrixPollPeriodMs = matrix.matrixPollPeriodMs ?? matrixPollPeriodMs

    // ── BEHAVIOR (required) ──
    const behT = table(TableId.Behavior)
    if (!behT) return fail(DecodeCode.MISSING)
    if (behT.version !== 1) return fail(DecodeCode.TABLE_VER)
    const behaviors = readRecordTable(bytes, behT)
    if (behaviors === null) return fail(DecodeCode.TABLE_FRAME)

    // ── SUBS (optional) — composite sub-behaviors (mod-morph / tap-dance) ──
    let subs: BehaviorRecord[] = []
    const subsT = table(TableId.Subs)
    if (subsT) {
        if (subsT.version !== 1) return fail(DecodeCode.TABLE_VER)
        const s = readRecordTable(bytes, subsT)
        if (s === null) return fail(DecodeCode.TABLE_FRAME)
        subs = s
    }

    // ── BINDING (required, exact length, layer-major) ──
    const bindT = table(TableId.Binding)
    if (!bindT) return fail(DecodeCode.MISSING)
    if (bindT.version !== 1) return fail(DecodeCode.TABLE_VER)
    const numCells = numLayers * numPositions
    if (bindT.end - bindT.start !== numCells * 2) return fail(DecodeCode.TABLE_FRAME)
    const cells: number[] = []
    const br = ByteReader.frame(bytes, bindT)
    for (let i = 0; i < numCells; i++) {
        const idx = br.u16()
        if (idx >= behaviors.length) {
            diag.error(`binding cell ${i} references behavior ${idx} (only ${behaviors.length})`)
            cells.push(0)
        } else {
            cells.push(idx)
        }
    }

    // ── NAMES (optional, §24) → real DT labels for macros + composites ──
    const namesT = table(TableId.Names)
    const names = namesT
        ? readNames(bytes, namesT, diag)
        : {
              macros: new Map<number, string>(),
              tapDances: new Map<number, string>(),
              modMorphs: new Map<number, string>(),
          }
    // ── DEF_DIR (optional, client-only) → definition ids, order, unbound
    //    defs and hold-tap uses. Its TD/MM ids name the composite records
    //    before they decode, so every reference carries the real id. ──
    const dir = readDefDir(bytes, frames, table(TableId.DefDir), diag)
    const useAt = (flags: number): Map<number, CanonAction> =>
        new Map(
            dir.uses
                .filter((u) => (u.flags & DEF_REF_SUBS) === flags)
                .map((u) => [u.ref, u.action]),
        )
    const behaviorUses = useAt(0)
    const subUses = useAt(DEF_REF_SUBS)
    for (const e of dir.entries) {
        const r = behaviors[e.ref]
        if (e.kind === DefKind.TapDance && r?.type === BehaviorType.TapDance)
            names.tapDances.set(r.subIndex, e.id)
        else if (e.kind === DefKind.ModMorph && r?.type === BehaviorType.ModMorph)
            names.modMorphs.set(r.subIndex, e.id)
    }

    // ── MACRO (optional) → CanonMacro[], named so macroRef (every macro
    // binding) and call steps carry the real name; tap-dance / mod-morph names
    // resolve per-cell via ctx below.
    const macroT = table(TableId.Macro)
    const macroId = (i: number): string => names.macros.get(i) || `macro_${i}`
    const macros = macroT ? readMacros(bytes, macroT, diag, macroId) : []

    const layerName = (i: number): string =>
        i >= 0 && i < numLayers ? `Layer ${i}` : `Layer ${i}`
    const macroRef = (i: number): string =>
        i >= 0 && i < macros.length ? macros[i].id : `macro_${i}`

    // ── behaviors → CanonAction per cell, sliced into layers ──
    // Composite cells (mod-morph / tap-dance) reconstruct their definitions into
    // these accumulators as a side effect of decoding each behavior record.
    const tapDances: CanonTapDance[] = []
    const modMorphs: CanonModMorph[] = []
    const ctx: DecodeCtx = {
        layerName,
        macroRef,
        diag,
        path: [],
        subs,
        tapDances,
        modMorphs,
        tdName: (sub) => names.tapDances.get(sub),
        mmName: (sub) => names.modMorphs.get(sub),
        subUse: (sub) => holdTapUse(subUses.get(sub), subs[sub], dir.holdTaps),
    }
    const decoded = behaviors.map(
        (rec, i) =>
            holdTapUse(behaviorUses.get(i), rec, dir.holdTaps) ??
            behaviorToAction(rec, { ...ctx, path: ['behaviors', i] }),
    )
    // A composite reached from several records decodes once per record; the
    // definition is one. The directory's order wins, unlisted ones follow.
    const ordered = <T extends { id: string }>(defs: T[], kind: number): T[] => {
        const byId = new Map<string, T>()
        for (const d of defs) if (!byId.has(d.id)) byId.set(d.id, d)
        const out: T[] = []
        for (const e of dir.entries)
            if (e.kind === kind && byId.has(e.id)) {
                out.push(byId.get(e.id)!)
                byId.delete(e.id)
            }
        return [...out, ...byId.values()]
    }
    tapDances.splice(0, tapDances.length, ...ordered(tapDances, DefKind.TapDance))
    modMorphs.splice(0, modMorphs.length, ...ordered(modMorphs, DefKind.ModMorph))
    const layers: CanonLayer[] = []
    for (let li = 0; li < numLayers; li++) {
        const bindings: CanonAction[] = []
        for (let pos = 0; pos < numPositions; pos++) {
            bindings.push(decoded[cells[li * numPositions + pos]])
        }
        layers.push({ name: `Layer ${li}`, bindings })
    }

    // ── COMBO (optional) ──
    const comboT = table(TableId.Combo)
    const combos = comboT
        ? readCombos(bytes, comboT, decoded, layerName, diag)
        : []

    // ── CONDITIONAL (optional) ──
    const condT = table(TableId.Conditional)
    const conditionalLayers = condT ? readConditionals(bytes, condT, layerName) : []

    // ── KEY_OVERRIDE (optional) ──
    const koT = table(TableId.KeyOverride)
    const keyOverrides = koT ? readKeyOverrides(bytes, koT, layerName, diag) : []

    // ── LEADER (optional) — output references the BEHAVIOR table (like combos) ──
    const leaderT = table(TableId.Leader)
    const leaderSequences = leaderT
        ? readLeaders(bytes, leaderT, decoded, diag)
        : []

    // ── POSHOLD (optional, §28) → restore holdTriggerKeyPositions on tap-holds ──
    const posholdT = table(TableId.Poshold)
    if (posholdT) readPosholds(bytes, posholdT, decoded, diag)

    // ── ENCODER (optional, §4a) → slot-array layer.encoders[] in place ──
    const encoderT = table(TableId.Encoder)
    if (encoderT) readEncoders(bytes, encoderT, decoded, layers, diag)

    // ── SLIDER (optional, slider part design §4b) → layer.sliders[] in place ──
    const sliderT = table(TableId.Slider)
    if (sliderT) readSliders(bytes, sliderT, decoded, layers, diag)

    // ── RGB (optional, id 7) → per-key colors (decode-only; preps Phase 4c emit) ──
    const rgbT = table(TableId.Rgb)
    const rgb = rgbT ? readRgb(bytes, rgbT, numLayers, numPositions, diag) : undefined
    const perKey = rgb?.[0] && Object.keys(rgb[0]).length ? rgb[0] : undefined
    const lightT = table(TableId.Lighting)
    const lit = lightT ? readLighting(bytes, lightT, diag) : {}
    const boot = Object.keys(lit).length ? lit : undefined
    // A per-layer map: layer 0's colors are the flat map, each layer's own
    // `rgb` what differs from it (the writer lays it back over the flat map).
    if (rgb && rgb.length > 1)
        rgb.forEach((map, i) => {
            const own: Record<number, string> = {}
            for (let pos = 0; pos < numPositions; pos++) {
                const c = map[pos] ?? '#000000'
                if (c !== (rgb[0][pos] ?? '#000000')) own[pos] = c
            }
            if (i > 0 && layers[i] && Object.keys(own).length) layers[i].rgb = own
        })

    // ── MOUSE (optional, id 8, §4b) → v2 node.mouse pointer settings ──
    const mouseT = table(TableId.Mouse)
    const mouse = mouseT ? readMouse(bytes, mouseT, diag) : undefined

    // ── PERSONALITY (optional, id 16) → node identity (§4c) + node-bus role
    //    (§N4b) + cluster forward-mode (§N4c) ──
    const personalityT = table(TableId.Personality)
    const pers = personalityT ? readPersonality(bytes, personalityT) : {}

    // ── CLUSTER (optional, id 21, §N4c mode-A) → node.cluster UID→address map ──
    const clusterT = table(TableId.Cluster)
    const cluster = clusterT ? readCluster(bytes, clusterT, diag) : undefined

    // ── LINK_PROFILE (optional, id 23, §8 N6) → node.linkProfile ──
    const linkProfileT = table(TableId.LinkProfile)
    const linkProfile = linkProfileT
        ? readLinkProfile(bytes, linkProfileT, diag)
        : undefined

    // ── RADIO (optional, id 26, device-config plan) → node.radio ──
    const radioT = table(TableId.Radio)
    const radio = radioT ? readRadioTable(bytes, radioT, diag) : undefined

    // ── DISPLAY (optional, id 31, display part design §3) → node.displays. A
    //    table this client cannot show in full stays out of the config, and a
    //    save carries it as read (carry.ts). ──
    const displayT = table(TableId.Display)
    const shown = displayT ? readDisplays(bytes, displayT, diag) : undefined
    // Their parts' own settings ride in TBL_PART.
    const displays =
        shown && typeof partEntries !== 'string'
            ? withDisplaySettings(shown, partEntries)
            : shown

    // ── POWER (optional, id 30, sleep-wake design) → node.power ──
    const powerT = table(TableId.Power)
    const power = powerT ? readPowerTable(bytes, powerT, diag) : undefined
    // ── UPDATE (optional, id 27, firmware update plan) → node.update ──
    const updateT = table(TableId.Update)
    const update = updateT ? readUpdateTable(bytes, updateT, diag) : undefined

    // ── ACTION_BINDING (optional, id 17, §F) → top-level actionBindings[] ──
    const actionT = table(TableId.ActionBinding)
    const actions = actionT ? readActionRecords(bytes, actionT) : []
    const { mouseActions, padActions, rest } = splitBlockActions(actions, opts.blocks ?? {})
    const actionBindings = rest.map((r) => ({
        position: r.position,
        action: raiseSemanticAction(r.kind, r.code, r.arg0, r.arg1),
    }))

    // ── JOYSTICK (optional, id 28) next to a keymap → node.joystick, with its
    //    inputs' shaping from TBL_PART. Any other is carried as read. ──
    const joyT = table(TableId.Joystick)
    const joyTable =
        joyT && isKeyboardJoystick(frames, joyT, bytes)
            ? readJoystickTable(bytes, joyT.start, joyT.end, joyT.version)
            : undefined
    if (typeof joyTable === 'string') diag.error(joyTable)
    const axesRead =
        typeof joyTable === 'object' && typeof partEntries !== 'string'
            ? withAxisParts(joyTable, partEntries, opts.axes)
            : undefined
    const joystick =
        axesRead || padActions ? { ...axesRead, ...(padActions ? { buttonActions: padActions } : {}) } : undefined
    const pointer = mouse || mouseActions ? { ...mouse, ...(mouseActions ? { buttonActions: mouseActions } : {}) } : undefined
    // Only a gamepad reads TBL_JOYSTICK; a pointer shows in the function bits alone.
    const functions = opts.functions ?? (axesRead ? (['keyboard', 'gamepad'] as const) : [])

    // ── AUTOCORRECT (optional, id 24, §5.2-E) → top-level autocorrect.entries ──
    // Present-but-empty is meaningful (a cleared dictionary), so the section is
    // kept whenever the TABLE exists, even with no entries in it.
    const acT = table(TableId.Autocorrect)
    const autocorrect = acT
        ? { entries: readAutocorrect(bytes, acT, diag) }
        : undefined

    // ── ALT_REPEAT (optional, id 33): absent = built-in pairs; present and
    //    empty = no pairs, which `altRepeat: []` keeps. ──
    const altT = table(TableId.AltRepeat)
    const altRepeat = altT ? readAltRepeat(bytes, altT, diag) : undefined

    // Reassemble the v2 node section from its decoded parts (§4b mouse, §4c
    // personality, §N4b role, §N4c forward-mode + cluster). An unknown personality
    // code, an unset role, and mode-B forwarding each leave their field undefined.
    const node: ConfigNode | undefined =
        pointer ||
        joystick ||
        functions.length > 1 ||
        pers.personality ||
        pers.role ||
        pers.forwardMode ||
        pers.clusterMode ||
        pers.clusterPower ||
        cluster?.nodes ||
        cluster?.sides ||
        linkProfile ||
        radio ||
        power ||
        update ||
        displays
            ? {
                  ...(functions.length > 1 ? { functions: [...functions] } : {}),
                  ...(pers.personality ? { personality: pers.personality } : {}),
                  ...(pers.role ? { role: pers.role } : {}),
                  ...(pers.forwardMode ? { forwardMode: pers.forwardMode } : {}),
                  ...(pers.clusterMode ? { clusterMode: pers.clusterMode } : {}),
                  ...(pers.clusterPower ? { clusterPower: pers.clusterPower } : {}),
                  ...(pointer ? { mouse: pointer } : {}),
                  ...(joystick ? { joystick } : {}),
                  ...(cluster?.nodes ? { cluster: cluster.nodes } : {}),
                  ...(cluster?.sides ? { clusterSides: cluster.sides } : {}),
                  ...(linkProfile ? { linkProfile } : {}),
                  ...(radio ? { radio } : {}),
                  ...(power ? { power } : {}),
                  ...(update ? { update } : {}),
                  ...(displays ? { displays } : {}),
              }
            : undefined

    // ── synthesize keyboard geometry (real layout comes from GET_KEY_LAYOUT) ──
    const keys: CanonGeometry[] = Array.from({ length: numPositions }, (_, i) => ({
        x: i,
        y: 0,
        w: 1,
        h: 1,
        r: 0,
    }))

    const config: ConfigKeymap = {
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Decoded keymap', target: 'remappr', version: String(configVersion) },
        defaults: {
            tappingTermMs: defaultTermMs,
            ...(releaseDebounceMs ? { releaseDebounceMs } : {}),
            ...(pressDebounceMs ? { pressDebounceMs } : {}),
            ...(matrixPressDebounceMs ? { matrixPressDebounceMs } : {}),
            ...(matrixReleaseDebounceMs ? { matrixReleaseDebounceMs } : {}),
            ...(capsWordIdleMs ? { capsWordIdleMs } : {}),
            ...(stickyReleaseDefaultMs ? { stickyReleaseDefaultMs } : {}),
            ...(macroDefaultWaitMs ? { macroDefaultWaitMs } : {}),
            ...(macroDefaultTapMs ? { macroDefaultTapMs } : {}),
            ...(matrixPollPeriodMs ? { matrixPollPeriodMs } : {}),
            ...(mouseKeyStep ? { mouseKeyStep } : {}),
            ...(scrollStep ? { scrollStep } : {}),
        },
        ...(unicodeMode ? { host: { unicode: unicodeMode } } : {}),
        keyboard: {
            id: 'decoded',
            name: 'Decoded',
            keys,
            ...(perKey || boot ? { lighting: { ...boot, ...(perKey ? { perKey } : {}) } } : {}),
        },
        layers,
        ...(combos.length ? { combos } : {}),
        ...(tapDances.length ? { tapDances } : {}),
        ...(macros.length ? { macros } : {}),
        ...(modMorphs.length ? { modMorphs } : {}),
        ...(conditionalLayers.length ? { conditionalLayers } : {}),
        ...(keyOverrides.length ? { keyOverrides } : {}),
        ...(leaderSequences.length ? { leaderSequences } : {}),
        ...(actionBindings.length ? { actionBindings } : {}),
        ...(autocorrect ? { autocorrect } : {}),
        ...(dir.holdTaps.length ? { holdTaps: dir.holdTaps } : {}),
        ...(altRepeat ? { altRepeat } : {}),
        ...(node ? { node } : {}),
    }

    return { code: DecodeCode.OK, config, configVersion, diagnostics: diag.all }
}

/* ── per-table readers ──────────────────────────────────────────────────── */

/**
 * The hold_tap action a directory use names, when its def still lowers to
 * `rec` exactly. Otherwise (a timing a config default supplied, say) undefined,
 * and the record decodes as an inline tap_hold that keeps every field.
 */
function holdTapUse(
    use: CanonAction | undefined,
    rec: BehaviorRecord | undefined,
    defs: readonly CanonHoldTapDef[],
): CanonAction | undefined {
    if (use?.type !== 'hold_tap' || !rec) return undefined
    const def = defs.find((d) => d.id === use.ref)
    if (!def) return undefined
    const hold = def.bindings[0].replace(/^&/, '')
    const typeOk =
        rec.type === BehaviorType.LayerTap
            ? hold === 'mo'
            : rec.type === BehaviorType.ModTap && (hold === 'kp' || hold === 'sk')
    const flags =
        (def.retroTap ? BehaviorFlags.RETRO_TAP : 0) |
        (def.holdTriggerOnRelease ? BehaviorFlags.HOLD_TRIGGER_ON_RELEASE : 0) |
        (def.holdWhileUndecided ? BehaviorFlags.HOLD_WHILE_UNDECIDED : 0)
    const flavor = FLAVOR_BY_CODE[rec.flavor] ?? 'balanced'
    if (
        !typeOk ||
        flavor !== (def.flavor ?? 'balanced') ||
        rec.tappingTermMs !== (def.tappingTermMs ?? 0) ||
        rec.quickTapMs !== (def.quickTapMs ?? 0) ||
        rec.requirePriorIdleMs !== (def.requirePriorIdleMs ?? 0) ||
        rec.flags !== flags
    )
        return undefined
    // A layer hold was stored by index; decoded layers are "Layer N".
    return rec.type === BehaviorType.LayerTap
        ? { ...use, holdParam: `Layer ${rec.hold}` }
        : { ...use }
}

interface DecodedDefDir {
    entries: DefDirEntry[]
    holdTaps: CanonHoldTapDef[]
    uses: { ref: number; flags: number; action: CanonAction }[]
}

/** TBL_DEF_DIR (34, defDir.ts). Ignored, with a warning, when it is stale (its
 *  fingerprint no longer matches the keymap) or this client cannot read it. */
function readDefDir(
    bytes: Uint8Array,
    frames: TableFrame[],
    t: TableFrame | undefined,
    diag: DiagnosticBag,
): DecodedDefDir {
    const empty: DecodedDefDir = { entries: [], holdTaps: [], uses: [] }
    if (!t) return empty
    if (t.version !== DEF_DIR_VERSION) {
        diag.warn(
            `the definition directory is version ${t.version}, newer than this app reads; ` +
                'update the app to keep definition names and unbound definitions',
        )
        return empty
    }
    const dir = decodeDefDir(bytes.subarray(t.start, t.end))
    if (typeof dir === 'string') {
        diag.warn(`the definition directory ${dir}, so it was ignored`)
        return empty
    }
    if (dir.fingerprint !== defDirFingerprint(bytes, frames)) {
        diag.warn(
            'the definition directory does not match the keymap (an older app saved ' +
                'over it), so definition names and unbound definitions may be missing',
        )
        return empty
    }
    const out: DecodedDefDir = { entries: dir.entries, holdTaps: [], uses: [] }
    for (const e of dir.entries) {
        if (e.kind === DefKind.HoldTap) {
            const def = parseHoldTapDef(e.id, e.data)
            if (def) out.holdTaps.push(def)
            else diag.warn(`hold-tap "${e.id}" in the definition directory cannot be read`)
        } else if (e.kind === DefKind.HoldTapUse) {
            const use = parseHoldTapUse(e.data)
            if (use)
                out.uses.push({
                    ref: e.ref,
                    flags: e.flags & DEF_REF_SUBS,
                    action: { type: 'hold_tap', ref: e.id, ...use },
                })
        }
    }
    return out
}

// TBL_ALT_REPEAT (33) v1: u16 count, then count × { u8 a, u8 b }.
function readAltRepeat(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): CanonAltRepeatPair[] | undefined {
    if (t.version !== 1) {
        diag.warn(`alternate-repeat table version ${t.version} is newer than this app reads`)
        return undefined
    }
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    if (t.end - t.start !== 2 + count * 2) {
        diag.error('alternate-repeat table length does not match its count')
        return undefined
    }
    return Array.from({ length: count }, () => ({ a: r.u8(), b: r.u8() }))
}

// u16 count + count × 16-byte records (BEHAVIOR / SUBS framing). null on overrun.
export function readRecordTable(bytes: Uint8Array, t: TableFrame): BehaviorRecord[] | null {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    if (t.start + 2 + count * 16 > t.end) return null
    const out: BehaviorRecord[] = []
    for (let i = 0; i < count; i++) out.push(parseBehaviorRecord(r))
    return out
}

// TBL_POSHOLD (§28): u16 count + per entry { u16 behavior_index, u8 num_positions,
// u8 pad, num_positions × u16 position }. Restores the position list onto the
// referenced decoded tap-hold (the inverse of blobWriter.posholdTable). Bounds-
// checked so a malformed/foreign blob can't throw: an overrun stops with a
// diagnostic; a dangling or non-tap-hold reference is reported and skipped.
function readPosholds(
    bytes: Uint8Array,
    t: TableFrame,
    decoded: CanonAction[],
    diag: DiagnosticBag,
): void {
    if (t.end - t.start < 2) return
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    for (let i = 0; i < count; i++) {
        if (r.pos + 4 > t.end) {
            diag.error('poshold table truncated')
            return
        }
        const behaviorIndex = r.u16()
        const num = r.u8()
        r.u8() // reserved
        if (r.pos + num * 2 > t.end) {
            diag.error(`poshold entry ${i} positions truncated`)
            return
        }
        const positions: number[] = []
        for (let p = 0; p < num; p++) positions.push(r.u16())
        const act = decoded[behaviorIndex]
        if (!act) {
            diag.error(
                `poshold entry references behavior ${behaviorIndex} ` +
                    `(only ${decoded.length})`,
            )
        } else if (act.type === 'tap_hold' && positions.length) {
            act.holdTriggerKeyPositions = positions
        }
    }
}

// pattern-check: skip — pure byte-triple → "#rrggbb" formatter
const rgbHex = (r: number, g: number, b: number): string =>
    '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')

// TBL_RGB (id 7): 8-byte header { u8 mode, u8 flags(bit0=perLayer), u8 num_layers,
// u8 pad, u16 num_positions, u16 pad } + RGB888 colors row-major [layer][pos].
// Returns a sparse position→"#rrggbb" map (black/off omitted), or undefined for
// an effects-only (mode 0) / empty / truncated / per-layer table.
function readRgb(
    bytes: Uint8Array,
    t: TableFrame,
    numLayers: number,
    numPositions: number,
    diag: DiagnosticBag,
): Record<number, string>[] | undefined {
    if (t.end - t.start < 8) {
        diag.error('rgb table header truncated')
        return undefined
    }
    const r = ByteReader.frame(bytes, t)
    const mode = r.u8()
    const perLayer = (r.u8() & 1) !== 0
    const hdrLayers = r.u8()
    r.u8() // pad
    const hdrPositions = r.u16()
    r.u16() // pad
    if (mode === 0) return undefined // effects-only: no per-key colors
    const layers = hdrLayers || numLayers
    const positions = hdrPositions || numPositions
    if (t.start + 8 + layers * positions * 3 > t.end) {
        diag.error('rgb color data truncated')
        return undefined
    }
    // One map, or one per layer (flags bit 0): unlit positions left out.
    return Array.from({ length: perLayer ? layers : 1 }, () => {
        const out: Record<number, string> = {}
        for (let pos = 0; pos < positions; pos++) {
            const rr = r.u8()
            const gg = r.u8()
            const bb = r.u8()
            if (rr || gg || bb) out[pos] = rgbHex(rr, gg, bb)
        }
        return out
    })
}

// TBL_MOUSE (id 8, §4b; version 2 adds inverts / swap / scroll divisor / button
// map): the shared reader in compilers/remappr/mouse.ts. Bounds-checked so a
// foreign or truncated blob can't throw; returns undefined when the table
// carries no pointer settings.
function readMouse(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigMouse | undefined {
    if (t.version < 1 || t.version > 4) {
        diag.error(`mouse table version ${t.version} not supported`)
        return undefined
    }
    const m = readMouseTable(bytes, t.start, t.end, t.version)
    if (typeof m === 'string') {
        diag.error(m)
        return undefined
    }
    return Object.keys(m).length ? m : undefined
}

// pattern-check: skip pure wire-decode fn mirroring the TBL_PERSONALITY layout
// TBL_PERSONALITY (id 16): u8 personality (§4c), u8 role_flags (byte 1, §N4b),
// u8 fwd_mode (byte 2, §N4c), u8 reserved. Only keyboard/mouse map to a firmware
// personality; role_flags/fwd_mode are append-only bytes an older producer omits
// (a shorter table). Mode-B (resolved) forwarding is the default, so it decodes
// to undefined and round-trips clean. Inverse of blobWriter.personalityTable.
function readPersonality(
    bytes: Uint8Array,
    t: TableFrame,
): Pick<ConfigNode, 'personality' | 'role' | 'forwardMode' | 'clusterMode' | 'clusterPower'> {
    const len = t.end - t.start
    if (len < 1) return {}
    const r = ByteReader.frame(bytes, t)
    const out: Pick<ConfigNode, 'personality' | 'role' | 'forwardMode' | 'clusterMode' | 'clusterPower'> = {}
    const p = ({ 1: 'keyboard', 2: 'mouse', 4: 'dongle', 5: 'joystick' } as Record<
        number,
        ConfigNode['personality']
    >)[r.u8()]
    if (p) out.personality = p
    if (len > 1) {
        const roleFlags = r.u8()
        if (roleFlags & CFG_ROLE_VALID)
            out.role = roleFlags & CFG_ROLE_COORD ? 'coordinator' : 'follower'
    }
    if (len > 2 && r.u8() === FWD_MODE_PHYSICAL) out.forwardMode = 'physical'
    if (len > 3 && r.u8() === CLUSTER_MODE_ALONE) out.clusterMode = 'alone'
    if (len > 4) {
        const cp = ({ [CLUSTER_POWER_FOLLOW]: 'follow', [CLUSTER_POWER_OWN]: 'own' } as Record<
            number,
            ConfigNode['clusterPower']
        >)[r.u8()]
        if (cp) out.clusterPower = cp
    }
    return out
}

// pattern-check: skip pure wire-decode fn mirroring the TBL_CLUSTER layout
// TBL_CLUSTER (id 21, §N4c mode-A): u8 node_count, u8 flags, then count × 25-byte
// entries { u8 uid_len, u8 uid[16], u16 position_base, u8 rows, u8 cols, u16
// encoder_base, u16 pointer_base }. Bounds-checked so a foreign/truncated blob
// can't throw. Inverse of blobWriter.clusterTable / index.ts node.cluster.
function readCluster(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): { nodes?: ConfigClusterNode[]; sides?: ConfigClusterSide[] } | undefined {
    if (t.version !== 1 && t.version !== 2) {
        diag.error(`cluster table version ${t.version} is not supported`)
        return undefined
    }
    // v2 (§5.3) adds u8 side_count + a reserved byte, and the side map after the nodes.
    const hdr = t.version === 2 ? CLUSTER_TBL_V2_HDR_LEN : CLUSTER_TBL_HDR_LEN
    if (t.end - t.start < hdr) {
        diag.error('cluster table header truncated')
        return undefined
    }
    const r = ByteReader.frame(bytes, t)
    const count = r.u8()
    r.u8() // flags (reserved)
    const sideCount = t.version === 2 ? r.u8() : 0
    if (t.version === 2) r.u8() // reserved
    if (
        t.start + hdr + count * CLUSTER_NODE_WIRE + sideCount * CLUSTER_SIDE_WIRE >
        t.end
    ) {
        diag.error('cluster table truncated')
        return undefined
    }
    const nodes: ConfigClusterNode[] = []
    for (let i = 0; i < count; i++) {
        const uidLen = r.u8()
        const uidBytes: number[] = []
        for (let j = 0; j < CLUSTER_UID_MAX; j++) uidBytes.push(r.u8())
        const positionBase = r.u16()
        const rows = r.u8()
        const cols = r.u8()
        const encoderBase = r.u16()
        const pointerBase = r.u16()
        if (uidLen > CLUSTER_UID_MAX) {
            diag.error(
                `cluster node ${i} uid_len ${uidLen} exceeds ${CLUSTER_UID_MAX}`,
            )
            return undefined
        }
        nodes.push({
            uid: bytesToHex(uidBytes.slice(0, uidLen)),
            positionBase,
            rows,
            cols,
            ...(encoderBase ? { encoderBase } : {}),
            ...(pointerBase ? { pointerBase } : {}),
        })
    }
    const sides: ConfigClusterSide[] = []
    for (let i = 0; i < sideCount; i++) {
        const side = r.u8()
        const rows = r.u8()
        const cols = r.u8()
        const encoders = r.u8()
        const sliders = r.u8()
        sides.push({
            side,
            rows,
            cols,
            ...(encoders ? { encoders } : {}),
            ...(sliders ? { sliders } : {}),
        })
    }
    return {
        ...(nodes.length ? { nodes } : {}),
        ...(sides.length ? { sides } : {}),
    }
}

// pattern-check: skip pure wire-decode fn mirroring the TBL_LINK_PROFILE layout
// TBL_LINK_PROFILE (id 23, §8 N6): u8 profile_id, u8 override_count, then count ×
// { u8 knob, u32 value (LE) }. Bounds-checked so a foreign/truncated blob can't
// throw. Inverse of blobWriter.linkProfileTable / index.ts node.linkProfile.
function readLinkProfile(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigLinkProfile | undefined {
    if (t.end - t.start < LINK_PROFILE_TBL_HDR_LEN) {
        diag.error('link-profile table header truncated')
        return undefined
    }
    const r = ByteReader.frame(bytes, t)
    const profileId = r.u8()
    const count = r.u8()
    if (
        t.start + LINK_PROFILE_TBL_HDR_LEN + count * LINK_PROFILE_OVR_WIRE >
        t.end
    ) {
        diag.error('link-profile table truncated')
        return undefined
    }
    const profile = (
        {
            [LinkProfileId.balanced]: 'balanced',
            [LinkProfileId.gaming]: 'gaming',
            [LinkProfileId.powerSave]: 'powerSave',
        } as Record<number, ConfigLinkProfile['profile']>
    )[profileId]
    if (!profile) {
        diag.error(`link-profile unknown base profile id ${profileId}`)
        return undefined
    }
    const overrides: ConfigLinkProfileOverride[] = []
    for (let i = 0; i < count; i++) {
        const knob = r.u8()
        const value = r.u32()
        overrides.push({ knob, value })
    }
    return overrides.length ? { profile, overrides } : { profile }
}

// pattern-check: skip frame checks around the shared radio reader
// TBL_RADIO (id 26): the 8-byte radio settings (compilers/remappr/radio.ts).
// A wrong version or a short frame is reported, not thrown.
function readRadioTable(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigRadioSettings | undefined {
    if (t.version !== 1) {
        diag.error(`radio table version ${t.version} not supported`)
        return undefined
    }
    if (t.end - t.start < RADIO_TBL_LEN_V1) {
        diag.error('radio table truncated')
        return undefined
    }
    return readRadio(bytes, t.start, t.end)
}

// pattern-check: skip frame checks around the shared display reader
// TBL_DISPLAY (id 31): the pages per display (compilers/remappr/display.ts).
function readDisplays(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigDisplay[] | undefined {
    if (t.version !== 1) {
        diag.warn(`display table version ${t.version} not supported — kept as read`)
        return undefined
    }
    const displays = readDisplayTable(bytes, t.start, t.end)
    if (typeof displays === 'string') {
        diag.warn(`${displays} — kept as read`)
        return undefined
    }
    return displays
}

// pattern-check: skip frame checks around the shared power reader
// TBL_POWER (id 30): the 16-byte timeouts (compilers/remappr/power.ts). A
// longer frame is a later version's; a wrong version or a short frame is
// reported, not thrown.
function readPowerTable(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigPowerSettings | undefined {
    if (t.version !== 1) {
        diag.error(`power table version ${t.version} not supported`)
        return undefined
    }
    if (t.end - t.start < POWER_TBL_LEN) {
        diag.error('power table truncated')
        return undefined
    }
    return readPower(bytes, t.start)
}

// pattern-check: skip frame checks around the shared update reader
// TBL_UPDATE (id 27): the 5-byte settings (compilers/remappr/update.ts); a
// longer frame is a later version's.
function readUpdateTable(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): ConfigUpdateSettings | undefined {
    if (t.version !== 1) {
        diag.error(`update table version ${t.version} not supported`)
        return undefined
    }
    if (t.end - t.start < UPDATE_TBL_LEN) {
        diag.error('update table truncated')
        return undefined
    }
    return readUpdate(bytes, t.start)
}

interface DecodedNames {
    macros: Map<number, string>
    tapDances: Map<number, string>
    modMorphs: Map<number, string>
}

// TBL_NAMES (§24): u16 count + per entry { u8 kind, u8 reserved, u16 ref,
// u8 name_len, name_len × u8 UTF-8 }. Advisory display labels — bounds-checked
// so a malformed or foreign blob can't throw; unknown kinds + overruns skip.
function readNames(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): DecodedNames {
    const out: DecodedNames = {
        macros: new Map(),
        tapDances: new Map(),
        modMorphs: new Map(),
    }
    if (t.end - t.start < 2) return out
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const dec = new TextDecoder()
    for (let i = 0; i < count; i++) {
        if (r.pos + 5 > t.end) {
            diag.warn('names table truncated')
            break
        }
        const kind = r.u8()
        r.u8() // reserved
        const ref = r.u16()
        const len = r.u8()
        if (r.pos + len > t.end) {
            diag.warn('name string overruns table')
            break
        }
        const name = dec.decode(bytes.subarray(r.pos, r.pos + len))
        r.seek(r.pos + len)
        if (!name) continue
        if (kind === NameKind.Macro) out.macros.set(ref, name)
        else if (kind === NameKind.TapDance) out.tapDances.set(ref, name)
        else if (kind === NameKind.ModMorph) out.modMorphs.set(ref, name)
        else diag.warn(`unknown name kind ${kind}`)
    }
    return out
}

// TBL_MACRO: u16 count + per macro { u16 num_steps, [v2: u8 flags, u8 pad],
// num_steps × {u8 op, u8 pad, u16 arg} }.
function readMacros(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
    macroId: (i: number) => string,
): CanonMacro[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const v2 = t.version >= 2
    const out: CanonMacro[] = []
    for (let mi = 0; mi < count; mi++) {
        const numSteps = r.u16()
        let flags = 0
        if (v2) {
            flags = r.u8()
            r.u8() // reserved
        }
        const isPrivate = (flags & MACRO_FLAG_PRIVATE) !== 0
        const start = r.pos
        const raw: [number, number][] = []
        for (let si = 0; si < numSteps; si++) {
            const op = r.u8()
            r.u8() // pad
            raw.push([op, r.u16()])
        }
        // The device blanks a private macro's step bytes on read-back (§17).
        if (isPrivate && numSteps > 0 && allZero(bytes.subarray(start, r.pos))) {
            out.push({
                id: macroId(mi),
                params: 0,
                steps: [],
                private: true,
                _redacted: true,
                _redactedSteps: numSteps,
            })
            continue
        }
        const steps: CanonMacroStep[] = []
        for (const [op, arg] of raw) {
            if (op === MacroOp.Call && arg >= count)
                diag.warn(`macro ${mi} calls macro ${arg}, past the end of the table (${count})`)
            const step = macroStep(op, arg, diag, macroId)
            if (step) steps.push(step)
        }
        out.push({
            id: macroId(mi),
            params: 0,
            steps,
            ...(isPrivate ? { private: true } : {}),
        })
    }
    return out
}

// The wire ops whose arg is a keyboard usage.
const KEY_STEP: Readonly<Record<number, 'tap' | 'press' | 'release'>> = {
    [MacroOp.Tap]: 'tap',
    [MacroOp.Press]: 'press',
    [MacroOp.Release]: 'release',
}

function macroStep(
    op: number,
    arg: number,
    diag: DiagnosticBag,
    macroId: (i: number) => string,
): CanonMacroStep | null {
    if (op === MacroOp.Wait) return { type: 'wait', ms: arg }
    if (op === MacroOp.PauseForRelease) return { type: 'pause_for_release' }
    if (op === MacroOp.Call) return { type: 'call', macro: macroId(arg) }
    const type = KEY_STEP[op]
    if (type === undefined) {
        diag.warn(`macro step op ${op} unknown — step dropped`)
        return null
    }
    const key = usageToKey(arg)
    if (key === null) {
        diag.warn(`macro step usage 0x${arg.toString(16)} not in catalog`)
        return null
    }
    return { type, key }
}

// TBL_COMBO: u16 count + per combo { u16 num_positions, u16 timeout, u8 layer,
// u8 pad, u16 output_index, num_positions × u16 position }.
function readCombos(
    bytes: Uint8Array,
    t: TableFrame,
    decoded: CanonAction[],
    layerName: (i: number) => string,
    diag: DiagnosticBag,
): CanonCombo[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const out: CanonCombo[] = []
    // The compiler writes a combo on several layers as consecutive records that
    // differ only in their layer; they read back as that one combo.
    let prev: { sig: string; combo: CanonCombo } | undefined
    for (let ci = 0; ci < count; ci++) {
        const np = r.u16()
        const timeoutMs = r.u16()
        const layer = r.u8()
        r.u8() // pad
        const outIdx = r.u16()
        const keys: number[] = []
        for (let i = 0; i < np; i++) keys.push(r.u16())
        const sig = `${keys.join(',')}|${timeoutMs}|${outIdx}`
        if (layer !== 0xff && prev?.combo.layers && prev.sig === sig) {
            prev.combo.layers.push(layerName(layer))
            continue
        }
        const action =
            outIdx < decoded.length ? decoded[outIdx] : ({ type: 'none' } as CanonAction)
        if (outIdx >= decoded.length)
            diag.error(`combo ${ci} output references behavior ${outIdx}`)
        const combo: CanonCombo = { name: `combo_${ci}`, keys, action, timeoutMs }
        if (layer !== 0xff) combo.layers = [layerName(layer)]
        out.push(combo)
        prev = { sig, combo }
    }
    return out
}

// TBL_ENCODER (§4a): u16 count + per { u8 encoder_index, u8 layer, u16 cw, u16
// ccw, u16 press } — behavior indices into the decoded table, 0xFFFF = unbound.
// Reattaches to the slot-array layer.encoders[] form in place (mirrors how the
// lowering reads it), so the round-trip is byte-stable.
function readEncoders(
    bytes: Uint8Array,
    t: TableFrame,
    decoded: CanonAction[],
    layers: CanonLayer[],
    diag: DiagnosticBag,
): void {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const resolve = (
        idx: number,
        layer: number,
        dir: string,
    ): CanonAction | undefined => {
        if (idx === 0xffff) return undefined
        if (idx >= decoded.length) {
            diag.error(`encoder layer ${layer} ${dir} references behavior ${idx}`)
            return { type: 'none' } as CanonAction
        }
        return decoded[idx]
    }
    for (let i = 0; i < count; i++) {
        const encoderIndex = r.u8()
        const layer = r.u8()
        const cwIdx = r.u16()
        const ccwIdx = r.u16()
        const pressIdx = r.u16()
        const cw =
            resolve(cwIdx, layer, 'cw') ?? ({ type: 'none' } as CanonAction)
        const ccw =
            resolve(ccwIdx, layer, 'ccw') ?? ({ type: 'none' } as CanonAction)
        const press = resolve(pressIdx, layer, 'press')
        const binding: CanonEncoderBinding = press
            ? { cw, ccw, press }
            : { cw, ccw }
        if (layer >= layers.length) {
            diag.error(`encoder references layer ${layer} out of range`)
            continue
        }
        const lay = layers[layer]
        if (!lay.encoders) lay.encoders = []
        lay.encoders[encoderIndex] = binding
    }
}

// TBL_CONDITIONAL: u16 count + per { u8 num_if, u8 then_layer, num_if × u8 }.
function readConditionals(
    bytes: Uint8Array,
    t: TableFrame,
    layerName: (i: number) => string,
): CanonConditionalLayer[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const out: CanonConditionalLayer[] = []
    for (let i = 0; i < count; i++) {
        const numIf = r.u8()
        const thenLayer = r.u8()
        const ifLayers: string[] = []
        for (let j = 0; j < numIf; j++) ifLayers.push(layerName(r.u8()))
        out.push({ ifLayers, thenLayer: layerName(thenLayer) })
    }
    return out
}

// TBL_ACTION_BINDING (id 17, §F): u16 count + u16 num_positions, then count ×
// 10-byte records { u16 position, u8 kind, u8 reserved, u16 code, u16 arg0,
// u16 arg1 }. num_positions is implied by the keymap and not surfaced.
// pattern-check: skip pure per-record blob reader mirroring readConditionals, no abstraction
export function readActionRecords(
    bytes: Uint8Array,
    t: TableFrame,
): ActionBindingRecord[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    r.u16() // num_positions — implied by the keymap geometry
    const out: ActionBindingRecord[] = []
    for (let i = 0; i < count; i++) {
        const position = r.u16()
        const kind = r.u8()
        r.u8() // reserved
        const code = r.u16()
        const arg0 = r.u16()
        const arg1 = r.u16()
        out.push({ position, kind, code, arg0, arg1 })
    }
    return out
}

/** The records of a pointer's and a gamepad's buttons as their `buttonActions`;
 *  one its section cannot say in full stays with the rest. */
function splitBlockActions(
    records: readonly ActionBindingRecord[],
    blocks: NodeBlocks,
): {
    mouseActions?: ConfigMouse['buttonActions']
    padActions?: ConfigJoystick['buttonActions']
    rest: ActionBindingRecord[]
} {
    const mouse: NonNullable<ConfigMouse['buttonActions']> = Array(MOUSE_ACTION_POSITIONS).fill(null)
    const pad: NonNullable<ConfigJoystick['buttonActions']> = []
    const rest = records.filter((r) => {
        const m = r.position - (blocks.pointer ?? Infinity)
        if (m >= 0 && m < mouse.length && !mouse[m]) mouse[m] = mouseActionOf(r)
        if (m >= 0 && m < mouse.length) return !mouse[m]
        const g = r.position - (blocks.gamepad ?? Infinity)
        const action = g >= 0 && g < JOYSTICK_ACTION_POSITIONS && !pad[g] ? joystickActionOf(r) : null
        if (!action) return true
        while (pad.length < g) pad.push(null)
        pad[g] = action
        return false
    })
    return {
        ...(mouse.some(Boolean) ? { mouseActions: mouse } : {}),
        ...(pad.length ? { padActions: pad } : {}),
        rest,
    }
}

// TBL_AUTOCORRECT (§5.2-E): walk the serialized trie back into {typo, correction}
// pairs — the inverse of encodeAutocorrectDictionary. Node layout is documented
// in the firmware's include/remappr/autocorrect.h and in autocorrect.ts.
//
// The dictionary comes off a device, so it is untrusted: every read is bounds-
// checked, and a node is refused unless it sits strictly AFTER the branch that
// pointed at it. That is the same acyclicity rule the firmware's validator
// enforces, and here it is also what bounds the recursion — a hostile blob can
// waste a walk, but cannot loop forever.
//
// Path characters accumulate newest-first (the trie stores typos reversed), so a
// match node's typo is the accumulated path read backwards.
function readAutocorrect(
    bytes: Uint8Array,
    t: TableFrame,
    diag: DiagnosticBag,
): CanonAutocorrectEntry[] {
    const out: CanonAutocorrectEntry[] = []
    // An empty table is legal — it is how a device is told to drop its
    // dictionary — and decodes to an empty entry list, not to "no section".
    if (t.end <= t.start) return out

    const chr = (codes: number[]): string =>
        codes.map((c) => String.fromCharCode(c)).join('')
    let truncated = false

    const walk = (off: number, path: number[]): void => {
        if (truncated) return
        if (off < 0 || t.start + off >= t.end) {
            diag.error('autocorrect dictionary truncated')
            truncated = true
            return
        }
        const r = new ByteReader(bytes, t.end)
        r.seek(t.start + off)

        const need = (n: number): boolean => {
            if (r.pos + n <= t.end) return true
            diag.error('autocorrect dictionary truncated')
            truncated = true
            return false
        }

        if (!need(1)) return
        const header = r.u8()

        if ((header & 0x80) !== 0) {
            if (!need(2)) return
            r.u8() // backspaces — always the typo length, which the path gives us
            const replLen = r.u8()
            if (!need(replLen)) return
            const repl: number[] = []
            for (let i = 0; i < replLen; i++) repl.push(r.u8())
            out.push({
                typo: chr([...path].reverse()),
                correction: chr(repl),
            })
        }

        if ((header & 0x01) === 0) {
            // CHAIN: a run of single-child links, then the next node inline.
            const chars: number[] = []
            for (;;) {
                if (!need(1)) return
                const ch = r.u8()
                if (ch === 0) break
                chars.push(ch)
            }
            walk(r.pos - t.start, [...path, ...chars])
            return
        }

        // BRANCH: sorted {char, u16 offset} pairs, terminated by a NUL char.
        for (;;) {
            if (!need(1)) return
            const ch = r.u8()
            if (ch === 0) break
            if (!need(2)) return
            const child = r.u16()
            if (child <= off) {
                diag.error(
                    `autocorrect dictionary branch at ${off} points backwards to ${child}`,
                )
                return
            }
            walk(child, [...path, ch])
            if (truncated) return
        }
    }

    walk(0, [])
    return truncated ? [] : out
}

// §F: pack a CanonSemanticAction into the 8-byte {kind, code, arg0, arg1} wire
// record — mirrors the inline constructors in the firmware's action.h so the two
// sides pack identically. The numeric fields are already raw wire values.
// pattern-check: skip tiny pure semantic-action→wire-record packer, mirrors action.h
export function lowerSemanticAction(a: CanonSemanticAction): {
    kind: number
    code: number
    arg0: number
    arg1: number
} {
    switch (a.kind) {
        case 'none':
            return { kind: 0, code: 0, arg0: 0, arg1: 0 }
        case 'keyboard':
            return { kind: 1, code: a.usage, arg0: a.mods ?? 0, arg1: 0 }
        case 'consumer':
            return { kind: 2, code: a.usage, arg0: 0, arg1: 0 }
        case 'pointer':
            return {
                kind: 3,
                code: a.op,
                arg0: a.code ?? 0,
                arg1: a.magnitude ?? 0,
            }
        case 'system':
            return { kind: 4, code: a.action, arg0: 0, arg1: 0 }
        case 'output':
            return {
                kind: 5,
                code: a.action,
                arg0: a.profile ?? OUTPUT_NO_PROFILE,
                arg1: 0,
            }
        case 'lighting':
            return {
                kind: 6,
                code: a.action | (a.target << 8),
                arg0: a.hue ?? 0,
                arg1: (a.sat ?? 0) | ((a.val ?? 0) << 8),
            }
        case 'device':
            return { kind: 7, code: a.action, arg0: a.value ?? 0, arg1: 0 }
        case 'gamepadButton':
            return { kind: ACT_GAMEPAD_BUTTON, code: a.button, arg0: 0, arg1: 0 }
        case 'gamepadHat':
            return { kind: ACT_GAMEPAD_HAT, code: a.dir, arg0: 0, arg1: 0 }
        case 'gamepadAxis':
            return { kind: ACT_GAMEPAD_AXIS, code: a.axis, arg0: a.value & 0xffff, arg1: 0 }
    }
}

// Inverse of lowerSemanticAction: the {kind, code, arg0, arg1} wire
// record → the discriminated CanonSemanticAction. Optional fields decode only
// when non-zero so a re-encode (which emits 0 for an absent field) stays
// byte-stable; an unknown kind decodes to `none` (an old reader skips a future
// kind rather than corrupting).
// pattern-check: skip pure wire-record→semantic-action unpacker, mirrors action.h
export function raiseSemanticAction(
    kind: number,
    code: number,
    arg0: number,
    arg1: number,
): CanonSemanticAction {
    switch (kind) {
        case 1:
            return arg0 !== 0
                ? { kind: 'keyboard', usage: code, mods: arg0 }
                : { kind: 'keyboard', usage: code }
        case 2:
            return { kind: 'consumer', usage: code }
        case 3: {
            const a: Extract<CanonSemanticAction, { kind: 'pointer' }> = {
                kind: 'pointer',
                op: code,
            }
            if (arg0 !== 0) a.code = arg0
            if (arg1 !== 0) a.magnitude = arg1
            return a
        }
        case 4:
            return { kind: 'system', action: code }
        case 5:
            return arg0 !== 0xff /* REMAPPR_OUTPUT_NO_PROFILE */
                ? { kind: 'output', action: code, profile: arg0 }
                : { kind: 'output', action: code }
        case 6: {
            const a: Extract<CanonSemanticAction, { kind: 'lighting' }> = {
                kind: 'lighting',
                action: code & 0xff,
                target: (code >> 8) & 0xff,
            }
            const sat = arg1 & 0xff
            const val = (arg1 >> 8) & 0xff
            if (arg0 !== 0) a.hue = arg0
            if (sat !== 0) a.sat = sat
            if (val !== 0) a.val = val
            return a
        }
        case 7:
            return arg0 !== 0
                ? { kind: 'device', action: code, value: arg0 }
                : { kind: 'device', action: code }
        case ACT_GAMEPAD_BUTTON:
            return { kind: 'gamepadButton', button: code }
        case ACT_GAMEPAD_HAT:
            return { kind: 'gamepadHat', dir: code }
        case ACT_GAMEPAD_AXIS:
            return { kind: 'gamepadAxis', axis: code, value: arg0 >= 0x8000 ? arg0 - 0x10000 : arg0 }
        default:
            return { kind: 'none' }
    }
}

// TBL_KEY_OVERRIDE: u16 count + count × 8-byte { u8 trigger, u8 trigger_mods,
// u8 negative_mods, u8 suppressed_mods, u8 replacement, u8 replacement_mods,
// u16 layers }. Optional masks/keys decode only when non-zero so re-encode (which
// emits 0 for an absent field) stays byte-stable.
function readKeyOverrides(
    bytes: Uint8Array,
    t: TableFrame,
    layerName: (i: number) => string,
    diag: DiagnosticBag,
): CanonKeyOverride[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const out: CanonKeyOverride[] = []
    for (let i = 0; i < count; i++) {
        const trigger = r.u8()
        const triggerMods = r.u8()
        const negativeMods = r.u8()
        const suppressedMods = r.u8()
        const replacement = r.u8()
        const replacementMods = r.u8()
        const layersMask = r.u16()
        const triggerKey = usageToKey(trigger)
        if (triggerKey === null) {
            diag.warn(
                `key override ${i} trigger usage 0x${trigger.toString(16)} not in catalog`,
            )
            continue
        }
        const ko: CanonKeyOverride = {
            trigger: triggerKey,
            triggerMods: maskToMods(triggerMods),
        }
        if (negativeMods) ko.negativeMods = maskToMods(negativeMods)
        if (suppressedMods) ko.suppressedMods = maskToMods(suppressedMods)
        if (replacement) {
            const rk = usageToKey(replacement)
            if (rk) ko.replacement = rk
            else
                diag.warn(
                    `key override ${i} replacement usage 0x${replacement.toString(16)} not in catalog`,
                )
        }
        if (replacementMods) ko.replacementMods = maskToMods(replacementMods)
        if (layersMask) {
            const names: string[] = []
            for (let b = 0; b < 16; b++)
                if (layersMask & (1 << b)) names.push(layerName(b))
            ko.layers = names
        }
        out.push(ko)
    }
    return out
}

// TBL_LEADER: u16 count + per sequence { u8 num_usages, u8 pad, u16 output_idx,
// num_usages × u8 usage }. output_idx references the BEHAVIOR table (like combos).
function readLeaders(
    bytes: Uint8Array,
    t: TableFrame,
    decoded: CanonAction[],
    diag: DiagnosticBag,
): CanonLeaderSequence[] {
    const r = ByteReader.frame(bytes, t)
    const count = r.u16()
    const out: CanonLeaderSequence[] = []
    for (let i = 0; i < count; i++) {
        const numUsages = r.u8()
        r.u8() // pad
        const outIdx = r.u16()
        const sequence: CanonicalKeyId[] = []
        for (let k = 0; k < numUsages; k++) {
            const key = usageToKey(r.u8())
            if (key) sequence.push(key)
            else diag.warn(`leader sequence ${i} usage not in catalog`)
        }
        const action =
            outIdx < decoded.length
                ? decoded[outIdx]
                : ({ type: 'none' } as CanonAction)
        if (outIdx >= decoded.length)
            diag.error(
                `leader sequence ${i} output references behavior ${outIdx}`,
            )
        out.push({ sequence, action })
    }
    return out
}
