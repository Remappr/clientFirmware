import type { LegendPart } from './paramLabel'
import type { ControlShape } from './devices/types'

export interface KeyAction {
    kind: string
    params: number[]
    label: KeyLabel
    /** Resolved canonical catalog id when codec.decode recognized the keycode.
     *  Picker uses this to re-highlight the originating entry without rerunning
     *  decode every render. Optional — adapters populate when known. */
    canonicalId?: string
}

export interface HoldTapLabelData {
    actionTypeName: string
    actionLabel: string
    tapParam: number
    tapDesc: string
    holdNodeKind: 'layer' | 'usage'
    holdParam: number
    holdLayerLabel?: string
    holdLayerMomentary?: string
    holdLayerName?: string
    holdUsageDesc?: string
    tooltip: string
}

// pattern-check: skip — additive optional field on existing plain data interface
export interface KeyLabel {
    primary: string
    primaryUsage?: number
    secondary?: string
    modifiers?: string
    description?: string
    bindingPrefix?: string
    holdTap?: HoldTapLabelData
    /** Short cap-legend text for a non-HID primary param (e.g. "FN1", "BT 0",
     *  "Hue+"). Rendered as the main glyph when {@link primaryUsage} is absent.
     *  Produced firmware-agnostically by buildParamLabel from the neutral slots. */
    paramText?: string
    /** Composite icon+text legend parts (behavior icon [+ command / value]).
     *  When present and at least one part resolves to an icon, the renderer
     *  prefers it over {@link paramText}; `paramText` stays the text join for
     *  tooltips and non-icon renderers. See LegendPart in paramLabel.ts. */
    paramParts?: LegendPart[]
    /** Full, untruncated value name for the tooltip (e.g. "Select Profile 1",
     *  "Toggle On/Off") when {@link paramText} is an abbreviated cap glyph
     *  ("Sel 1", "Tog"). Unprefixed by the behavior name (that is {@link primary}). */
    valueLong?: string
}

// Pattern check: no GoF pattern (-) — rejected — additive optional fields on plain data interfaces; no abstraction.
export interface EncoderAction {
    cw: KeyAction
    ccw: KeyAction
}

/** A slider's binding on one layer: a level (`map` volume / backlight / …,
 *  between `min` and `max` in `steps`), or `keys` sent once per step. Map ids
 *  are the config's SliderMap (see config/sliders.ts). */
export interface SliderAction {
    map: string
    min?: number
    max?: number
    steps?: number
    up?: KeyAction
    down?: KeyAction
}

export interface Layer {
    id: number
    name: string
    keys: KeyAction[]
    encoders?: EncoderAction[]
    /** Slider bindings, index-aligned to the layout's `sliders`; null = as on
     *  the base layer (on the base layer: nothing set). */
    sliders?: (SliderAction | null)[]
}

export interface PhysicalLayoutKey {
    x: number
    y: number
    w: number
    h: number
    r?: number
    rx?: number
    ry?: number
    /** Not a keycap: a knob, slider or round button at this position. */
    element?: 'encoder' | 'slider' | 'button'
    /** A slider with a motor: what moves it. */
    motor?: { follow: 'level' | 'layer' | 'app' | 'off' }
    /** A position the board has nothing at (a mouse button a trackball does
     *  not have): keep its place in the list, do not draw it. */
    hidden?: boolean
}

/** A part on the board that is not a key (a screen, a stick…), in
 *  centi-units / centi-degrees like the keys. `key` = the keymap position its
 *  press is (a stick's click); absent = drawn only. */
export interface PhysicalLayoutPart {
    id: string
    name: string
    shape: ControlShape
    x: number
    y: number
    w: number
    h: number
    r?: number
    /** Short text on it (a screen's size). */
    glyph?: string
    key?: number
}

/** A knob's position, in centi-units (1u = 100) like PhysicalLayoutKey.
 *  `key` = the keymap position the knob sits on, whose binding is its press;
 *  absent = a knob with no position of its own. */
export interface EncoderSlot {
    x: number
    y: number
    key?: number
}

/** A slider's place, in centi-units / centi-degrees like PhysicalLayoutKey.
 *  `key` = the keymap position that is the slider (drawn as that key's cap);
 *  absent = a slider with no position of its own (a device's fader), drawn at
 *  x / y, `w` × `h` (default 1 × 1 u). The index is the slider's slot. */
export interface SliderSlot {
    x: number
    y: number
    w?: number
    h?: number
    r?: number
    key?: number
}

export interface PhysicalLayout {
    id: number
    name: string
    keys: PhysicalLayoutKey[]
    encoders?: EncoderSlot[]
    sliders?: SliderSlot[]
    parts?: PhysicalLayoutPart[]
}

export interface Keymap {
    layers: Layer[]
    availableLayers: number
    activeLayoutId: number
    layouts: PhysicalLayout[]
}

/** Picker grouping for an {@link ActionType}: a user-defined macro, a combo, or
 *  an ordinary system behavior. */
export type BehaviorClass = 'macro' | 'combo' | 'other'

export interface ActionType {
    id: string
    displayName: string
    description?: string
    /** Neutral icon id for the behavior itself (e.g. "bluetooth"), shown next to
     *  the name in the action dropdown. Resolved by the renderer's registry. */
    icon?: string
    slots: ActionSlot[]
    /** Behavior ids this composite type replaces — hidden from the action
     *  dropdown so each behavior keeps one pick path. Covers behaviors folded in
     *  as commands (also reachable via a slot value's {@link BehaviorRef}) AND
     *  ones suppressed without a command because this firmware can't set them
     *  (e.g. ZMK &mmv / &msc expose no param metadata). */
    subsumes?: string[]
    /** How the editor should group this behavior in the key picker. Only the
     *  adapter knows its own naming conventions (which display names mean a user
     *  macro, which mean a combo), so it classifies and the app just reads the
     *  answer — the app must never re-derive this from a firmware's naming.
     *  Absent means `'other'`: an ordinary system behavior. */
    behaviorClass?: BehaviorClass
    /** False when the firmware cannot bind this behavior over its protocol —
     *  e.g. a ZMK parameterized macro (macro-one/two-param) whose device-side
     *  metadata derivation yields zero sets: the device then rejects EVERY
     *  setLayerBinding for it (INVALID_PARAMETERS). Undefined = settable. */
    settable?: boolean
    /** Pressing a key bound to it wipes the device (a factory reset): the
     *  editor asks before binding it. Undefined = harmless. */
    destructive?: boolean
}

// Pattern check: no GoF pattern (-) — rejected — plain data ref {kind, params}
// shared by CatalogEntry and composite slot values; no abstraction.
/** A pointer to a firmware behavior to emit directly — its id (`kind`) and raw
 *  params — bypassing the normal keycode/slot flow. Used by catalog tiles and by
 *  composite ActionType slot values (see {@link ActionSlot}). */
export interface BehaviorRef {
    kind: string
    params?: number[]
}

export type ActionSlotKind =
    'hid' | 'modifier' | 'layer' | 'number' | 'enum' | 'action'

export interface ActionSlot {
    // pattern-check: skip additive optional field on existing interface
    label: string
    kind: ActionSlotKind
    /** Enum options; each may carry a neutral icon id for its dropdown row and
     *  composite cap legend (e.g. BT_NXT → "next"). A value may also carry a
     *  {@link BehaviorRef}: picking it emits that behavior directly instead of
     *  `{ ActionType.id, [value] }` — lets one composite ActionType dispatch to
     *  several real behaviors (unified Mouse → &mkp / &mmv / &msc). */
    values?: {
        value: number
        label: string
        icon?: string
        behaviorRef?: BehaviorRef
    }[]
    range?: { min: number; max: number }
    innerKinds?: string[]
    /**
     * enum param1 values that enable this (trailing) slot. Undefined = always
     * shown. Set when a behavior's later param is conditional on the command —
     * e.g. `&bt`'s profile index applies only to BT_SEL / BT_DISC.
     */
    enabledFor?: number[]
    /**
     * Display the (0-based) numeric value one-based in the UI while storing and
     * sending the raw index unchanged — e.g. `&bt`'s profile 0..4 shows as
     * "Profile 1..5". Firmware-neutral: any adapter sets it on a slot whose
     * users count from 1; the picker and cap legend honour it automatically.
     */
    oneBased?: boolean
}

export interface DeviceInfo {
    name: string
    firmware: string
    firmwareVersion?: string
    serialNumber?: string
    // pattern-check: skip — additive optional scalar fields for VIA registry cache key
    vid?: number
    pid?: number
    /** The physical device's identity uid (hex), when the firmware tells it
     *  after connecting; the same value a listed link's uid carries. */
    uid?: string
}

export type LockState = 'locked' | 'unlocking' | 'unlocked' | 'not-applicable'

// Treats 'not-applicable' (firmware without lock semantics, e.g. VIA) as unlocked.
export const isUnlocked = (s: LockState): boolean =>
    s === 'unlocked' || s === 'not-applicable'

// pattern-check: skip additive neutral lock-scope type + unlock progress DTOs next to LockState
/**
 * What a firmware's lock protects, declared per client:
 * - 'none'    — no lock (QMK/VIA, Keychron, Remappr).
 * - 'editor'  — the whole editing session is locked until the user unlocks on
 *               the device itself (ZMK's studio-unlock key); the app waits.
 * - 'actions' — editing works; only certain operations are refused while
 *               locked (Vial: macros, QK_BOOT, matrix tester, bootloader). They
 *               throw LockedError, and the app runs unlock() then retries.
 */
export type LockKind = 'none' | 'editor' | 'actions'

export interface UnlockProgress {
    /** Physical-layout key indexes the user must hold. Empty when the unlock
     *  happens on the device without a combo the client can name. */
    keys: number[]
    /** 0 → 1 as the hold completes; drops back if the keys are released. */
    progress: number
}

export interface UnlockOptions {
    signal?: AbortSignal
    onProgress?: (p: UnlockProgress) => void
}

export interface AdapterNotification {
    topic: string
    payload: unknown
}

export interface KeyUpdate {
    layerId: number
    position: number
    action: KeyAction
}

export interface ExportedFile {
    filename: string
    mime: string
    content: string | Uint8Array
}

export type TransportKind = 'serial' | 'ble' | 'hid'

// pattern-check: skip plain data shapes for Vial dynamic entries; no abstraction
export interface TapDanceEntry {
    onTap: number
    onHold: number
    onDoubleTap: number
    onTapHold: number
    tappingTerm: number
}

export interface ComboEntry {
    keys: [number, number, number, number]
    output: number
}

export interface KeyOverrideOptions {
    activationTriggerDown: boolean
    activationRequiredModDown: boolean
    activationNegativeModUp: boolean
    oneMod: boolean
    noReregisterTrigger: boolean
    noUnregisterOnOtherKeyDown: boolean
    enabled: boolean
}

export interface KeyOverrideEntry {
    trigger: number
    replacement: number
    layers: number
    triggerMods: number
    negativeModMask: number
    suppressedMods: number
    options: KeyOverrideOptions
}

export interface AltRepeatKeyOptions {
    defaultToThisAltKey: boolean
    bidirectional: boolean
    ignoreModHandedness: boolean
    enabled: boolean
}

export interface AltRepeatKeyEntry {
    keycode: number
    altKeycode: number
    allowedMods: number
    options: AltRepeatKeyOptions
}

export interface DynamicEntryCounts {
    tapDance: number
    combo: number
    keyOverride: number
}

// pattern-check: skip — a neutral string union beside MacroAction, no behaviour.
/** How a macro plays from its trigger: once per press, repeating while the
 *  trigger is held, repeating until the trigger is pressed again, or
 *  repeating until any key is pressed. */
export type MacroPlayMode = 'once' | 'whileHeld' | 'toggle' | 'untilAnyKey'

// pattern-check: skip discriminated-union data shape for macro actions
export type MacroAction =
    | { kind: 'tap'; keycode: number }
    | { kind: 'down'; keycode: number }
    | { kind: 'up'; keycode: number }
    | { kind: 'delay'; ms: number }
    | { kind: 'text'; text: string }
    /** Wait until the triggering key is released. Only on firmwares whose
     *  {@link MacroApi.actionKinds} lists it. */
    | { kind: 'pause' }
    /** Run another macro inline, named by its id (a `listNames()` entry). Only
     *  on firmwares whose {@link MacroApi.actionKinds} lists it. */
    | { kind: 'call'; macro: string }
    /** A step the editor shows but can't change (e.g. a custom press time).
     *  `label` heads the row, `value` is its setting, `phrase` reads in a
     *  sentence ("sets the press time to 120 ms"). Never offered for editing;
     *  a macro holding one is view only (see {@link MacroApi.editBlockedReason}). */
    | { kind: 'locked'; label: string; value: string; phrase: string }
