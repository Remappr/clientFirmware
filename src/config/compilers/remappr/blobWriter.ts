// Pattern check: Builder (Tier 1) — extended — byte-exact RMBC blob assembler
// ported from the firmware repo's tools/config_compiler/src/blob.ts BlobBuilder;
// reserves a header, appends length-prefixed tables, then finalize() backpatches
// body length + CRC32. The deferred-backpatch step is the Builder's whole point.
//
// This is the *canonical-pipeline* encoder (the §44 `remappr` target). It MUST
// stay byte-for-byte in lockstep with include/remappr/config_blob.h and
// lib/config_blob/keymap_decode.c — the firmware re-validates every blob (§21),
// so a layout drift surfaces as a decode failure in the golden cross-check test.
// Little-endian throughout.

export const BLOB_MAGIC = 0x43424d52 // "RMBC"
export const BLOB_READER_VERSION = 1
export const BLOB_HEADER_LEN = 20

// TBL_CLUSTER_SEC key length (§6 election/roster MAC, N5b). Mirrors
// REMAPPR_CLUSTER_PSK_LEN in include/remappr/config_blob.h.
export const CLUSTER_PSK_LEN = 16

// enum remappr_table_id (config_blob.h). Ids 2(LAYOUT), 9(PROFILE), 10(ALIAS)
// and 11(SECURITY) are reserved — the firmware does not decode them.
export const TableId = {
    Layer: 1,
    Layout: 2,
    Binding: 3,
    Behavior: 4,
    Combo: 5,
    Macro: 6,
    Rgb: 7,
    Mouse: 8,
    Profile: 9,
    Alias: 10,
    Security: 11,
    Subs: 12,
    Conditional: 13,
    KeyOverride: 14,
    Leader: 15,
    Personality: 16,
    ActionBinding: 17,
    Poshold: 18,
    Names: 19,
    Encoder: 20,
    Cluster: 21,
    ClusterSec: 22, // cluster PSK for §6 election/roster MAC (N5b)
    LinkProfile: 23, // latency/link profile + knob overrides (§8, N6)
    Autocorrect: 24, // on-device autocorrect dictionary (§5.2-E)
    Dongle: 25, // 2.4 GHz dongle settings (device-config plan)
    Radio: 26, // a node's own 2.4 GHz link settings (device-config plan)
    Update: 27, // firmware update settings (firmware update plan, phase 2)
    Joystick: 28, // joystick axes + hat (input-layout plan §4)
    Sensor: 29, // sensor settings (sensor-settings plan §4)
    Power: 30, // idle / sleep / off timeouts (sleep-wake design)
    // Written from `node.displays` / `layers[].sliders`; a save carries a
    // device's own table the config could not read (carry.ts).
    Display: 31, // what each display shows (display part design §3)
    Slider: 32, // what each slider does, per layer (slider part design §4b)
    AltRepeat: 33, // &altrepeat pairs; absent = built-in pairs, empty = none
    DefDir: 34, // client-only definition directory (defDir.ts); firmware ignores it
    Lighting: 35, // boot lighting state per target (device JSON v2 F6)
} as const

/** enum remappr_personality (firmware include/remappr/role.h). */
export const Personality = {
    unknown: 0,
    keyboard: 1,
    mouse: 2,
    recovery: 3,
    dongle: 4,
    joystick: 5,
} as const

/** TBL_DONGLE `set` bits (config_blob.h REMAPPR_DONGLE_SET_*): which fields the
 *  config sets; a clear bit keeps the dongle's image default. */
export const DongleSet = {
    nkro: 1 << 0,
    pairWindow: 1 << 1,
    pairDoneReplay: 1 << 2,
    failsafe: 1 << 3,
    rosterLive: 1 << 4,
    hidSubmit: 1 << 5,
} as const
export const DONGLE_FLAG_NKRO = 0x01
export const DONGLE_TBL_LEN = 16

/** One TBL_DONGLE payload. A field is only meaningful when its DongleSet bit
 *  is in `set`; the builder writes 0 for the others. */
export interface DongleTableRecord {
    set: number
    nkro: boolean
    hidSubmitTimeoutMs: number
    pairWindowMs: number
    pairDoneReplayMs: number
    failsafeMs: number
    rosterLiveMs: number
}

/** TBL_RADIO `set` bits (radio_settings.h REMAPPR_RADIO_SET_*): which fields
 *  the config sets; a clear bit keeps the node's build default. */
export const RadioSet = {
    autoPair: 1 << 0,
    keepalive: 1 << 1,
    inputRepeats: 1 << 2,
    beaconLoss: 1 << 3,
    poll: 1 << 4,
    pollLinger: 1 << 5,
} as const
export const RADIO_FLAG_AUTO_PAIR = 0x01
/** TBL_RADIO length written; a reader also takes the original 8-byte form
 *  (RADIO_TBL_LEN_V1), whose poll fields read as unset. */
export const RADIO_TBL_LEN = 12
export const RADIO_TBL_LEN_V1 = 8

/** One TBL_RADIO payload. A field is only meaningful when its RadioSet bit is
 *  in `set`; the builder writes 0 for the others. */
export interface RadioTableRecord {
    set: number
    autoPair: boolean
    inputRepeats: number
    keepaliveMs: number
    beaconLossMs: number
    pollMs: number
    pollLingerMs: number
}

/** TBL_POWER `set` bits (power.h REMAPPR_POWER_SET_*): which timeouts the
 *  config sets; a clear bit keeps the device's build default. */
export const PowerSet = {
    idle: 1 << 0,
    sleep: 1 << 1,
    off: 1 << 2,
} as const
export const POWER_TBL_LEN = 16

/** TBL_UPDATE `set` bits (config_blob.h REMAPPR_UPDATE_SET_*) and its check
 *  bits (REMAPPR_UPDATE_CHECK_*). */
export const UpdateSet = { confirmS: 1 << 0, checks: 1 << 1, route: 1 << 2 } as const
export const UpdateCheck = { usb: 1 << 0, app: 1 << 1 } as const
export const UPDATE_TBL_LEN = 5
export const UPDATE_ROUTE_DEFAULT = 0xff

/** One TBL_UPDATE payload; a field counts only when its UpdateSet bit is set. */
export interface UpdateTableRecord {
    set: number
    confirmS: number
    checks: number
    route: number
}

/** One TBL_POWER payload. A timeout is only meaningful when its PowerSet bit
 *  is in `set`; 0 = never. */
export interface PowerTableRecord {
    set: number
    idleMs: number
    sleepMs: number
    offMs: number
}

/** TBL_PERSONALITY byte 1 role_flags (config_blob.h REMAPPR_CFG_ROLE_*). */
export const CFG_ROLE_VALID = 0x01
export const CFG_ROLE_COORD = 0x02
/** TBL_PERSONALITY byte 2 fwd_mode (config_blob.h REMAPPR_FWD_MODE_*): mode B
 *  (resolved HID, the default) vs mode A (raw matrix positions). */
export const FWD_MODE_RESOLVED = 0
export const FWD_MODE_PHYSICAL = 1
/** TBL_PERSONALITY byte 3 cluster_mode (firmware cluster_id.h
 *  REMAPPR_CLUSTER_MODE_*, universal device model §5.4): coordinated with
 *  automatic fallback (the default; every older blob's 0) vs always alone.
 *  Honoured only where GET_LIMITS sets Feature.CLUSTER_MODE. */
export const CLUSTER_MODE_AUTO = 0
export const CLUSTER_MODE_ALONE = 1
/** TBL_PERSONALITY byte 4 cluster_power (firmware cluster_id.h
 *  REMAPPR_CLUSTER_POWER_*, §5.8). Honoured only where GET_LIMITS sets
 *  Feature.CLUSTER_POWER. */
export const CLUSTER_POWER_AUTO = 0
export const CLUSTER_POWER_FOLLOW = 1
export const CLUSTER_POWER_OWN = 2
/** TBL_CLUSTER framing (config_blob.h): 2-byte header, 16-byte UID field,
 *  25-byte per-node stride. */
export const CLUSTER_TBL_HDR_LEN = 2
export const CLUSTER_UID_MAX = 16
export const CLUSTER_NODE_WIRE = 25
/** TBL_CLUSTER v2 (§5.3): the header adds u8 side_count + a reserved byte, and
 *  5-byte side entries follow the node entries. */
export const CLUSTER_TBL_V2_HDR_LEN = 4
export const CLUSTER_SIDE_WIRE = 5

/** TBL_LINK_PROFILE framing (config_blob.h, §8 N6): 2-byte header
 *  { u8 profile_id, u8 override_count } then override_count × 5-byte records
 *  { u8 knob, u32 value }. Mirrors REMAPPR_LINK_PROFILE_TBL_HDR_LEN / _OVR_WIRE. */
export const LINK_PROFILE_TBL_HDR_LEN = 2
export const LINK_PROFILE_OVR_WIRE = 5
/** enum remappr_link_profile_id — the TBL_LINK_PROFILE base-profile byte. */
export const LinkProfileId = {
    balanced: 0,
    gaming: 1,
    powerSave: 2,
} as const

// pattern-check: skip pure hex<->bytes codec helpers, no abstraction
/** Parse a hex string ("00ff1a…") to bytes; a stray odd nibble is dropped. */
export function hexToBytes(hex: string): Uint8Array {
    const clean = hex.replace(/[^0-9a-fA-F]/g, '')
    const n = clean.length >> 1
    const out = new Uint8Array(n)
    for (let i = 0; i < n; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    return out
}

/** Format bytes as a lower-case hex string (inverse of hexToBytes). */
export function bytesToHex(bytes: Uint8Array | number[]): string {
    let s = ''
    for (const b of bytes) s += (b & 0xff).toString(16).padStart(2, '0')
    return s
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_CLUSTER entry
/** One TBL_CLUSTER entry (§N4c mode-A): a node's UID→address-base assignment.
 *  `uid` is the raw hardware UID bytes (≤16, zero-padded to 16 on the wire). */
export interface ClusterNodeRecord {
    uid: Uint8Array
    positionBase: number
    rows: number
    cols: number
    encoderBase: number
    pointerBase: number
}

// pattern-check: skip plain wire-DTO interface mirroring one TBL_CLUSTER v2 side entry
/** One side of a TBL_CLUSTER v2 side map (§5.3). Bases are implicit: each side
 *  starts where the sides before it (ascending) end. */
export interface ClusterSideRecord {
    side: number
    rows: number
    cols: number
    encoders: number
    sliders: number
}

// pattern-check: skip plain wire-DTO for one TBL_LINK_PROFILE override record
/** One TBL_LINK_PROFILE override (§8 N6): replaces base-profile knob `knob` with
 *  `value` (u32, LE on the wire). `knob` is an enum remappr_link_profile_knob id. */
export interface LinkProfileOverrideRecord {
    knob: number
    value: number
}

/** Wire sentinel for an unbound encoder direction/press (config_blob.h
 *  REMAPPR_ENCODER_BH_NONE): the firmware decodes it to a NONE no-op. */
export const ENCODER_BH_NONE = 0xffff

/** TBL_NAMES entry kind (config_blob.h REMAPPR_NAME_KIND_*). */
export const NameKind = {
    Macro: 0,
    TapDance: 1,
    ModMorph: 2,
} as const

// enum remappr_behavior_type (behavior_table.h) — 40 types, 0..39 (dense). The
// 16-byte record layout is identical across all types; only `type` and the
// interpretation of tap/hold/term/quick/prior differ.
export const BehaviorType = {
    None: 0,
    Trans: 1,
    Key: 2,
    ModTap: 3,
    LayerTap: 4,
    Momentary: 5,
    To: 6,
    StickyMod: 7,
    StickyLayer: 8,
    ModMorph: 9,
    TapDance: 10,
    Macro: 11,
    ToggleLayer: 12,
    KeyToggle: 13,
    KeyRepeat: 14,
    CapsWord: 15,
    System: 16,
    Mouse: 17,
    Output: 18,
    Lighting: 19,
    AutoShift: 20,
    Leader: 21,
    // KEY_MODS (22): modded key_press (e.g. Ctrl+C) — tap = HID usage, hold = mod
    // mask. Emits mods+usage as one chord, both retracted on release.
    KeyMods: 22,
    AltRepeat: 23,
    LayerMod: 24,
    LayerTapToggle: 25,
    LayerLock: 26,
    ToSaved: 27,
    GuiLock: 28,
    Secure: 29,
    TuneTerm: 30,
    Unicode: 31, // tap = BMP codepoint (≤ 0xFFFF)
    Autocorrect: 32, // tap = lock_action
    AutoLayer: 33,
    MacroRecord: 34, // tap = dynamic-macro slot
    MacroPlay: 35, // tap = dynamic-macro slot
    Peripheral: 36, // tap = peripheral_kind, hold = code
    Consumer: 37, // tap = Consumer-page usage (media keys); press + release edges
    SysCtrl: 38, // tap = GD System Control usage (power/sleep/wake)
    StickyKey: 39, // tap = one-shot key usage, held until the next key releases
} as const

// enum remappr_system_action (behavior_table.h) — carried in BH_SYSTEM `tap`.
export const SystemAction = {
    reset: 0,
    bootloader: 1,
    soft_off: 2,
    ext_power_toggle: 3,
    clear_storage: 4,
    debug_toggle: 5,
    nkro_toggle: 6,
    swap_keys: 7,
    // &unpair: forget the bonded dongle and pair afresh. Not a keymap behavior
    // (the keymap compiler does not emit it); a mouse or joystick button may
    // bind it (TBL_ACTION_BINDING SYSTEM).
    unpair: 8,
    ext_power_on: 9,
    ext_power_off: 10,
    battery_show: 11, // &battery: show the charge on the device's LEDs / display
    factory_reset: 13, // &factoryreset: wipe config, bonds, cluster settings; reboot
    peer_pair: 12, // &peerpair: pair the halves of an ESB peer link (§8.4)
} as const

// enum remappr_mouse_op (behavior_table.h) — carried in BH_MOUSE `tap`.
export const MouseOp = {
    key: 0,
    move: 1,
    scroll: 2,
    dragscroll: 3,
} as const

// enum remappr_lock_action (behavior_table.h) — carried in `tap` for
// GUI_LOCK / SECURE / AUTOCORRECT.
export const LockAction = {
    off: 0,
    on: 1,
    toggle: 2,
} as const

// enum remappr_peripheral_kind (behavior_table.h) — carried in BH_PERIPHERAL
// `tap`; the code rides in `hold`.
export const PeripheralKind = {
    encoder: 0,
    dipswitch: 1,
    haptic: 2,
    audio: 3,
    joystick: 4,
    midi: 5,
    steno: 6,
    sequencer: 7,
    wpm: 8,
    rawhid: 9,
} as const

// enum remappr_mouse_button — carried in BH_MOUSE `hold` for MouseOp.key.
export const MouseButtonCode = {
    left: 0,
    right: 1,
    middle: 2,
    mb4: 3,
    mb5: 4,
} as const

// enum remappr_mouse_dir — carried in BH_MOUSE `hold` for move / scroll.
export const MouseDirCode = {
    up: 0,
    down: 1,
    left: 2,
    right: 3,
} as const

// enum remappr_output_action — carried in BH_OUTPUT `tap`.
export const OutputActionCode = {
    usb: 0,
    bluetooth: 1,
    toggle: 2,
    none: 3,
    bluetooth_clear: 4,
    bluetooth_next: 5,
    bluetooth_prev: 6,
    bluetooth_disconnect: 7,
} as const
export const OUTPUT_NO_PROFILE = 0xff

// enum remappr_lighting_target — carried in BH_LIGHTING `hold`.
export const LightingTargetCode = {
    underglow: 0,
    backlight: 1,
    per_key: 2,
    indicator: 3,
} as const

// enum remappr_lighting_action — carried in BH_LIGHTING `tap` (order matches
// the firmware enum and the canonical LightingAction).
export const LightingActionCode = {
    toggle: 0,
    on: 1,
    off: 2,
    brightness_up: 3,
    brightness_down: 4,
    hue_up: 5,
    hue_down: 6,
    saturation_up: 7,
    saturation_down: 8,
    effect_next: 9,
    effect_previous: 10,
    speed_up: 11,
    speed_down: 12,
    cycle: 13,
    color: 14,
    set: 15,
} as const

// enum remappr_macro_op (behavior_table.h §43.5).
export const MacroOp = {
    Tap: 0,
    Press: 1,
    Release: 2,
    Wait: 3,
    // Pause playback until the invoking key is released (no arg); a no-op when
    // it already lifted (ZMK &macro_pause_for_release).
    PauseForRelease: 4,
    // Run another macro inline (arg = its TBL_MACRO index), then carry on.
    // Needs GET_LIMITS Feature.MACRO_CALL; the device refuses a push whose
    // calls run past the table, form a cycle or nest past its depth limit.
    Call: 5,
} as const

// enum remappr_th_flavor.
export const Flavor = {
    HoldPreferred: 0,
    Balanced: 1,
    TapPreferred: 2,
    TapUnlessInterrupted: 3,
} as const

// remappr_behavior.flags bits (REMAPPR_BHF_*, behavior_table.h). MORPH_SUPPRESS_MODS
// is set on a MOD_MORPH record to drop the trigger mods from the report while the
// morphed sub-behavior is active (ZMK mod-morph without keep-mods).
export const BehaviorFlags = {
    RETRO_TAP: 1 << 0,
    HOLD_WHILE_UNDECIDED: 1 << 1,
    MORPH_SUPPRESS_MODS: 1 << 2,
    // MOD_MORPH: morph when ANY trigger mod is held instead of requiring all
    // of them (the QMK grave-escape shape).
    MORPH_ANY_MOD: 1 << 3,
    // Tap-hold: an interrupting key resolves the hold only on the interrupter's
    // release (roll-through taps), not on its press. Honored by the fw engine
    // since remappr-firmware #58 (REMAPPR_BHF_HOLD_TRIGGER_ON_RELEASE).
    HOLD_TRIGGER_ON_RELEASE: 1 << 4,
} as const

// HID modifier byte bits (REMAPPR_MOD_*).
export const MOD = {
    LEFT_CTRL: 1 << 0,
    LEFT_SHIFT: 1 << 1,
    LEFT_ALT: 1 << 2,
    LEFT_GUI: 1 << 3,
    RIGHT_CTRL: 1 << 4,
    RIGHT_SHIFT: 1 << 5,
    RIGHT_ALT: 1 << 6,
    RIGHT_GUI: 1 << 7,
} as const

// pattern-check: skip — optional annotation field on the existing wire DTO
/** One decoded behavior record (16 bytes on the wire). `posHold` is a
 *  compiler-side annotation (§28 positional hold-trigger positions) — it rides
 *  the record through de-duplication and is emitted as a TBL_POSHOLD entry,
 *  never into the 16-byte record itself. */
export interface BehaviorRecord {
    type: number
    flavor: number
    flags: number
    subCount: number
    tap: number
    hold: number
    tappingTermMs: number
    quickTapMs: number
    requirePriorIdleMs: number
    subIndex: number
    posHold?: number[]
    /** The hold_tap use this record was lowered from (TBL_DEF_DIR, defDir.ts).
     *  Annotation, not wire: it also keeps two hold-tap defs that lower to the
     *  same bytes in separate records, so each use keeps its def. */
    holdTapUse?: { ref: string; holdParam: string; tapParam: string }
}

export interface ComboRecord {
    positions: number[]
    timeoutMs: number
    layer: number // 0xFF = any
    outputIndex: number // index into the behavior table
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_ENCODER layout
/** One rotary-encoder binding (§4a; TBL_ENCODER). `layer` gates it (0xFF = any);
 *  cw/ccw/press are behavior-table indices, ENCODER_BH_NONE (0xFFFF) = unbound. */
export interface EncoderRecord {
    encoderIndex: number
    layer: number
    cwIndex: number
    ccwIndex: number
    pressIndex: number
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_SLIDER layout
/** One slider binding (slider part design §4b; TBL_SLIDER). `layer` gates it
 *  (0xFF = any); up / down are behavior-table indices, 0xFFFF = none. */
export interface SliderRecord {
    slider: number
    layer: number
    kind: number
    arg: number
    min: number
    max: number
    upIndex: number
    downIndex: number
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_POSHOLD layout
/** One positional hold-trigger list (§28): only an interrupting key whose
 *  position is listed counts toward the referenced tap-hold's hold decision. */
export interface PosholdRecord {
    behaviorIndex: number // index into the (deduped) BEHAVIOR table
    positions: number[] // physical key positions, each < num_positions
}

// pattern-check: skip plain wire-DTO interfaces mirroring BehaviorRecord/ComboRecord
/** One macro step (4 bytes: u8 op, u8 pad, u16 arg). */
export interface MacroStep {
    op: number // MacroOp
    arg: number // HID usage (tap/press/release) or delay-ms (wait)
}

export interface MacroRecord {
    steps: MacroStep[]
    /** §17 write-only (REMAPPR_MACRO_FLAG_PRIVATE); needs TBL_MACRO v2. */
    private?: boolean
}

/** TBL_MACRO v2 per-macro flags (behavior_table.h REMAPPR_MACRO_FLAG_*). */
export const MACRO_FLAG_PRIVATE = 1 << 0

// pattern-check: skip plain wire-DTO interface mirroring the TBL_CONDITIONAL layout
/** One conditional (tri-)layer: while every ifLayer is active, thenLayer is on. */
export interface ConditionalRecord {
    ifLayers: number[]
    thenLayer: number
}

// pattern-check: skip plain wire-DTO interfaces mirroring the firmware table layouts
/** One key-override (8 bytes): replace trigger+mods with replacement+mods while
 *  enabled. `layers` is a 16-bit enabled-layer bitmask (0 = any layer). */
export interface KeyOverrideRecord {
    trigger: number // HID usage
    triggerMods: number // mods that must all be held
    negativeMods: number // mods none of which may be held
    suppressedMods: number // mods masked from the report while on
    replacement: number // HID usage (0 = emit nothing)
    replacementMods: number
    layers: number // u16 bitmask, 0 = any
}

/** One leader sequence: `usages` (1..5 HID usages) fire `outputIndex` (a behavior
 *  table index). */
export interface LeaderRecord {
    usages: number[]
    outputIndex: number
}

/** The RGB table: a per-key color map. `mode` 0 = effects-only (no colors),
 *  1 = per-key. `colors` is RGB888 row-major [layer][position], length
 *  `numLayers * numPositions * 3`. */
export interface RgbTable {
    mode: number
    perLayer: boolean
    numLayers: number
    numPositions: number
    colors: Uint8Array
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_MOUSE layout
/** Pointer/mouse-node settings (§4b, id 8): sensor `cpi`, `autoLayerTimeoutMs`,
 *  a reserved `flags` byte, and an acceleration curve of { speedIn, multX100 }
 *  points (multiplier ×100, so 100 = 1.0×). */
export interface MouseTable {
    cpi: number
    autoLayerTimeoutMs: number
    flags: number
    accel: Array<{ speedIn: number; multX100: number }>
    /** Version-2 tail (scroll divisor + button map); absent = a v1 table. */
    v2?: { scrollDivisor: number; buttonMap: number[] }
    /** Version-3 tail (DPI stages; needs v2); absent = no stages. */
    v3?: { stages: number[]; stage: number }
    /** Version-4 tail (needs v2 and v3): the starting report rate, Hz. */
    v4?: { reportRateHz: number }
}

/** TBL_MOUSE v2 flag bits (firmware mouse.h REMAPPR_MOUSE_FLAG_*). */
export const MouseFlag = {
    invertX: 1 << 0,
    invertY: 1 << 1,
    invertWheel: 1 << 2,
    invertHwheel: 1 << 3,
    swapXY: 1 << 4,
} as const
/** Button-map entry that drops the button. */
export const MOUSE_BUTTON_OFF = 0xff
export const MOUSE_TBL_HDR_LEN = 6
export const MOUSE_TBL_V2_TAIL_LEN = 10
export const MOUSE_TBL_V3_TAIL_LEN = 12
export const MOUSE_TBL_V4_TAIL_LEN = 2
export const MOUSE_DPI_STAGES_MAX = 5

/** Action kind DEVICE and its codes (firmware action.h enum
 *  remappr_device_action). */
export const ACT_DEVICE = 7
export const DeviceAction = {
    dpiCycle: 1,
    dpiUp: 2,
    dpiDown: 3,
    dpiSet: 4,
    sniper: 5,
} as const

/** Action kind SYSTEM (firmware action.h): a system verb, `code` = enum
 *  remappr_system_action (SystemAction). A mouse or joystick node does only
 *  battery_show, unpair, peer_pair and factory_reset (remappr_personality_can_system). */
export const ACT_SYSTEM = 4

/** Gamepad action kinds (firmware action.h): a button 1..32, a hat direction
 *  0..7, an axis 0..5 held at an i16 value (arg0). */
export const ACT_NONE = 0
export const ACT_GAMEPAD_BUTTON = 16
export const ACT_GAMEPAD_HAT = 17
export const ACT_GAMEPAD_AXIS = 18

// pattern-check: skip plain wire-DTO interface mirroring the TBL_JOYSTICK layout
/** TBL_JOYSTICK (id 28): the hat ways (0 = 8) and one entry per analog input
 *  it configures. v1 (8-byte entries) carries each input's report axis and
 *  shaping; v2 (2-byte entries) the report axis only, the shaping then being
 *  the AXES part's settings in TBL_PART (firmware docs/part-wire-v1.md §4). */
export interface JoystickTable {
    /** 1 when absent. */
    version?: 1 | 2
    hatWays: number
    axes: Array<{
        input: number
        /** Report axis 0..5, or JOY_AXIS_OFF. */
        out: number
        flags: number
        curve: number
        inner: number
        outer: number
    }>
}
export const JOY_AXIS_OFF = 0xff
export const JOY_FLAG_INVERT = 1 << 0
/** TBL_JOYSTICK flags: with its partner input, one round stick. */
export const JOY_FLAG_RADIAL = 1 << 1
export const JOYSTICK_TBL_HDR_LEN = 2
export const JOYSTICK_TBL_AXIS_LEN = 8
export const JOYSTICK_TBL_AXIS_LEN_V2 = 2

// pattern-check: skip plain wire-DTO interface mirroring the TBL_PART layout
/** One TBL_PART (id 29, was TBL_SENSOR) entry: a setting's value for one of
 *  the device's parts, on channel `ch` (0 unless the setting is per channel).
 *  `id` is the registry id (sensorRegistry.ts). */
export interface SensorTableEntry {
    sensor: number
    id: number
    ch?: number
    value: number
}
export const SENSOR_TBL_HDR_LEN = 2
export const SENSOR_TBL_ENTRY_LEN = 8

/** One action-binding record (10 bytes): an additive per-position action that
 *  sits alongside the keymap binding. `kind`/`code`/`arg0`/`arg1` are passed
 *  through verbatim (the firmware resolver interprets them). */
export interface ActionBindingRecord {
    position: number
    kind: number
    code: number
    arg0: number
    arg1: number
}

// pattern-check: skip plain data record mirroring the other *Record interfaces
/** One TBL_NAMES entry: a display label for a macro/composite (§24). `kind` is
 *  a NameKind value; `ref` is the macro index or composite sub_index. */
export interface NameRecord {
    kind: number
    ref: number
    name: string
}

const NAME_ENCODER = new TextEncoder()

const CRC_TABLE = (() => {
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        }
        t[n] = c >>> 0
    }
    return t
})()

/** CRC32 (IEEE, reflected, poly 0xEDB88320) — matches remappr_crc32. */
export function crc32(data: Uint8Array): number {
    let crc = 0xffffffff
    for (let i = 0; i < data.length; i++) {
        crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
    }
    return (crc ^ 0xffffffff) >>> 0
}

/** Growable little-endian byte writer. */
class ByteWriter {
    private buf = new Uint8Array(256)
    len = 0

    private ensure(n: number): void {
        if (this.len + n <= this.buf.length) return
        let cap = this.buf.length
        while (cap < this.len + n) cap *= 2
        const next = new Uint8Array(cap)
        next.set(this.buf.subarray(0, this.len))
        this.buf = next
    }

    u8(v: number): void {
        this.ensure(1)
        this.buf[this.len++] = v & 0xff
    }

    u16(v: number): void {
        this.u8(v & 0xff)
        this.u8((v >>> 8) & 0xff)
    }

    u32(v: number): void {
        this.u16(v & 0xffff)
        this.u16((v >>> 16) & 0xffff)
    }

    patch32(off: number, v: number): void {
        this.buf[off] = v & 0xff
        this.buf[off + 1] = (v >>> 8) & 0xff
        this.buf[off + 2] = (v >>> 16) & 0xff
        this.buf[off + 3] = (v >>> 24) & 0xff
    }

    bytes(): Uint8Array {
        return this.buf.subarray(0, this.len)
    }
}

/**
 * Assembles a config blob: reserve the header, append tables, then finalize()
 * backpatches body length and the body CRC32. Mirrors the C test encoder
 * (tests/config_blob/src/blob_builder.h) and the M3 tools/config_compiler.
 */
export class BlobBuilder {
    private w = new ByteWriter()
    private tableLenOff = 0

    constructor() {
        for (let i = 0; i < BLOB_HEADER_LEN; i++) this.w.u8(0) // header placeholder
    }

    private tableBegin(id: number, version: number): void {
        this.w.u16(id)
        this.w.u16(version)
        this.tableLenOff = this.w.len
        this.w.u32(0)
    }

    private tableEnd(): void {
        const payloadLen = this.w.len - (this.tableLenOff + 4)
        this.w.patch32(this.tableLenOff, payloadLen)
    }

    layerTable(
        numLayers: number,
        numPositions: number,
        defaultTermMs: number,
        releaseDebounceMs: number,
        timing?: {
            pressDebounceMs?: number
            matrixPressDebounceMs?: number
            matrixReleaseDebounceMs?: number
            // v3 engine timing tail (firmware dlen >= 24, keymap_decode.c).
            capsWordIdleMs?: number
            stickyReleaseDefaultMs?: number
            macroDefaultWaitMs?: number
            macroDefaultTapMs?: number
            matrixPollPeriodMs?: number
            // v4 tail (firmware dlen >= 30).
            mouseKeyStep?: number
            scrollStep?: number
            unicodeMode?: number
        },
    ): this {
        // pattern-check: skip extends the existing fluent tableBegin/tableEnd
        // Builder with a fixed wire tail; no new abstraction (cross-repo cite
        // to firmware keymap_decode.c is unresolvable by the preamble hook).
        this.tableBegin(TableId.Layer, 1)
        this.w.u16(numLayers)
        this.w.u16(numPositions)
        this.w.u16(defaultTermMs)
        this.w.u16(releaseDebounceMs)
        // Optional §20 timing tail. 0 = keep the devicetree/engine default, so
        // a tail is emitted only when some field is set — an all-default config
        // keeps the 8-byte layout (goldens unchanged). Two nested extents:
        //   v2 (dlen >= 14): press debounce + matrix-scan debounce pair [8..13]
        //   v3 (dlen >= 24): caps-word idle, sticky release-after, macro default
        //                    wait/tap, matrix poll period            [14..23]
        // v3 sits *after* v2, so emitting any v3 field forces the v2 slot too
        // (defaulting to 0) to keep offsets aligned with the firmware decoder.
        const press = timing?.pressDebounceMs ?? 0
        const mPress = timing?.matrixPressDebounceMs ?? 0
        const mRelease = timing?.matrixReleaseDebounceMs ?? 0
        const capsIdle = timing?.capsWordIdleMs ?? 0
        const stickyRel = timing?.stickyReleaseDefaultMs ?? 0
        const macroWait = timing?.macroDefaultWaitMs ?? 0
        const macroTap = timing?.macroDefaultTapMs ?? 0
        const matrixPoll = timing?.matrixPollPeriodMs ?? 0
        const moveStep = timing?.mouseKeyStep ?? 0
        const scrollStep = timing?.scrollStep ?? 0
        const unicode = timing?.unicodeMode ?? 0
        // v4 (dlen >= 30): mouse-key move/scroll step, unicode mode, reserved
        //                  [24..29]; like v3 it forces the earlier slots.
        const hasV4 = moveStep || scrollStep || unicode
        const hasV3 = hasV4 || capsIdle || stickyRel || macroWait || macroTap || matrixPoll
        if (press || mPress || mRelease || hasV3) {
            this.w.u16(press)
            this.w.u16(mPress)
            this.w.u16(mRelease)
            if (hasV3) {
                this.w.u16(capsIdle)
                this.w.u16(stickyRel)
                this.w.u16(macroWait)
                this.w.u16(macroTap)
                this.w.u16(matrixPoll)
            }
            if (hasV4) {
                this.w.u16(moveStep)
                this.w.u16(scrollStep)
                this.w.u8(unicode)
                this.w.u8(0) // reserved
            }
        }
        this.tableEnd()
        return this
    }

    behaviorTable(records: BehaviorRecord[]): this {
        return this.recordTable(TableId.Behavior, records)
    }

    /** SUBS table — identical 16-byte record framing to BEHAVIOR (§43.3). */
    subsTable(records: BehaviorRecord[]): this {
        return this.recordTable(TableId.Subs, records)
    }

    private recordTable(id: number, records: BehaviorRecord[]): this {
        this.tableBegin(id, 1)
        this.w.u16(records.length)
        for (const r of records) {
            this.w.u8(r.type)
            this.w.u8(r.flavor)
            this.w.u8(r.flags)
            this.w.u8(r.subCount)
            this.w.u16(r.tap)
            this.w.u16(r.hold)
            this.w.u16(r.tappingTermMs)
            this.w.u16(r.quickTapMs)
            this.w.u16(r.requirePriorIdleMs)
            this.w.u16(r.subIndex)
        }
        this.tableEnd()
        return this
    }

    bindingTable(behaviorIndices: number[]): this {
        this.tableBegin(TableId.Binding, 1)
        for (const idx of behaviorIndices) this.w.u16(idx)
        this.tableEnd()
        return this
    }

    comboTable(combos: ComboRecord[]): this {
        this.tableBegin(TableId.Combo, 1)
        this.w.u16(combos.length)
        for (const c of combos) {
            this.w.u16(c.positions.length)
            this.w.u16(c.timeoutMs)
            this.w.u8(c.layer)
            this.w.u8(0) // pad
            this.w.u16(c.outputIndex)
            for (const p of c.positions) this.w.u16(p)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    encoderTable(encoders: EncoderRecord[]): this {
        this.tableBegin(TableId.Encoder, 1)
        this.w.u16(encoders.length)
        for (const e of encoders) {
            this.w.u8(e.encoderIndex)
            this.w.u8(e.layer)
            this.w.u16(e.cwIndex)
            this.w.u16(e.ccwIndex)
            this.w.u16(e.pressIndex)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_SLIDER (id 32, slider part design §4b): u16 count, then per entry
     *  u8 slider, u8 layer, u8 kind, u8 arg, u8 min, u8 max, u16 up, u16 down. */
    sliderTable(sliders: readonly SliderRecord[]): this {
        this.tableBegin(TableId.Slider, 1)
        this.w.u16(sliders.length)
        for (const e of sliders) {
            this.w.u8(e.slider)
            this.w.u8(e.layer)
            this.w.u8(e.kind)
            this.w.u8(e.arg)
            this.w.u8(e.min)
            this.w.u8(e.max)
            this.w.u16(e.upIndex)
            this.w.u16(e.downIndex)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_MOUSE (id 8, §4b): u16 cpi, u16 auto_layer_timeout_ms,
     *  u8 accel_point_count, u8 flags, then N × { u16 speed_in, u16 mult_x100 };
     *  version 2 appends u8 scroll_divisor, u8 reserved, u8 button_map[8];
     *  version 3 then u8 stage_count, u8 stage, u16 stages[5]; version 4 then
     *  u16 report_rate_hz — matching
     *  firmware decode_mouse.c. Flags are written from version 2 (version 1
     *  reserves the byte). */
    mouseTable(m: MouseTable): this {
        this.tableBegin(TableId.Mouse, m.v4 ? 4 : m.v3 ? 3 : m.v2 ? 2 : 1)
        this.w.u16(m.cpi)
        this.w.u16(m.autoLayerTimeoutMs)
        this.w.u8(m.accel.length)
        this.w.u8(m.v2 ? m.flags : 0)
        for (const p of m.accel) {
            this.w.u16(p.speedIn)
            this.w.u16(p.multX100)
        }
        if (m.v2) {
            this.w.u8(m.v2.scrollDivisor)
            this.w.u8(0) // reserved
            for (const to of m.v2.buttonMap) this.w.u8(to)
        }
        if (m.v2 && m.v3) {
            this.w.u8(m.v3.stages.length)
            this.w.u8(m.v3.stage)
            for (let i = 0; i < MOUSE_DPI_STAGES_MAX; i++) {
                this.w.u16(m.v3.stages[i] ?? 0)
            }
        }
        if (m.v2 && m.v3 && m.v4) this.w.u16(m.v4.reportRateHz)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_JOYSTICK (id 28): u8 hat_ways, u8 axis_count, then per entry
     *  u8 input, u8 out_axis and (v1 only) u8 flags, u8 curve, u8 inner_pct,
     *  u8 outer_pct, u16 reserved — matching firmware decode_joystick.c. */
    joystickTable(j: JoystickTable): this {
        const version = j.version ?? 1
        this.tableBegin(TableId.Joystick, version)
        this.w.u8(j.hatWays)
        this.w.u8(j.axes.length)
        for (const a of j.axes) {
            this.w.u8(a.input)
            this.w.u8(a.out)
            if (version === 2) continue
            for (const v of [a.flags, a.curve, a.inner, a.outer]) this.w.u8(v)
            this.w.u16(0) // reserved
        }
        this.tableEnd()
        return this
    }


    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_PART (id 29): u16 count, then per entry u8 part, u8 id, u8 ch,
     *  u8 reserved, i32 value — matching firmware decode_sensor.c. Version 1
     *  while every channel is 0 (the same bytes firmware before the PART
     *  namespace reads), else 2 (that firmware then keeps its defaults). */
    sensorTable(entries: readonly SensorTableEntry[]): this {
        const channels = entries.some((e) => (e.ch ?? 0) !== 0)
        this.tableBegin(TableId.Sensor, channels ? 2 : 1)
        this.w.u16(entries.length)
        for (const e of entries) {
            this.w.u8(e.sensor)
            this.w.u8(e.id)
            this.w.u8(e.ch ?? 0)
            this.w.u8(0) // reserved
            this.w.u32(e.value)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_MACRO. v1 unless a macro is private: v2 adds u8 flags + u8 reserved
     *  after each num_steps (§17), and firmware older than v2 refuses it, so a
     *  blob without private macros stays v1. */
    macroTable(macros: MacroRecord[]): this {
        const v2 = macros.some((m) => m.private)
        this.tableBegin(TableId.Macro, v2 ? 2 : 1)
        this.w.u16(macros.length)
        for (const m of macros) {
            this.w.u16(m.steps.length)
            if (v2) {
                this.w.u8(m.private ? MACRO_FLAG_PRIVATE : 0)
                this.w.u8(0) // reserved
            }
            for (const s of m.steps) {
                this.w.u8(s.op)
                this.w.u8(0) // pad
                this.w.u16(s.arg)
            }
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_NAMES (id 19): u16 count + per entry { u8 kind, u8 reserved, u16 ref,
     *  u8 name_len, name_len × u8 UTF-8 }. Advisory display labels (§24); mirrors
     *  keymap_encode.c. Entries with an empty name are dropped (firmware does the
     *  same), so an all-empty list still emits a 0-count table — callers that want
     *  no table at all should skip calling this. */
    namesTable(records: NameRecord[]): this {
        const named = records.filter((r) => r.name.length > 0)
        this.tableBegin(TableId.Names, 1)
        this.w.u16(named.length)
        for (const r of named) {
            const bytes = NAME_ENCODER.encode(r.name).subarray(0, 255)
            this.w.u8(r.kind)
            this.w.u8(0) // reserved
            this.w.u16(r.ref)
            this.w.u8(bytes.length)
            for (const b of bytes) this.w.u8(b)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_POSHOLD (§28): u16 count, then per entry u16 behavior_index,
     *  u8 num_positions, u8 pad, num_positions × u16 position — matching
     *  firmware decode_poshold.c. */
    posholdTable(entries: PosholdRecord[]): this {
        this.tableBegin(TableId.Poshold, 1)
        this.w.u16(entries.length)
        for (const e of entries) {
            this.w.u16(e.behaviorIndex)
            this.w.u8(e.positions.length)
            this.w.u8(0) // reserved
            for (const p of e.positions) this.w.u16(p)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    conditionalTable(conditionals: ConditionalRecord[]): this {
        this.tableBegin(TableId.Conditional, 1)
        this.w.u16(conditionals.length)
        for (const c of conditionals) {
            this.w.u8(c.ifLayers.length)
            this.w.u8(c.thenLayer)
            for (const l of c.ifLayers) this.w.u8(l)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_KEY_OVERRIDE (id 14): u16 count + count × 8-byte fixed records. */
    keyOverrideTable(records: KeyOverrideRecord[]): this {
        this.tableBegin(TableId.KeyOverride, 1)
        this.w.u16(records.length)
        for (const r of records) {
            this.w.u8(r.trigger)
            this.w.u8(r.triggerMods)
            this.w.u8(r.negativeMods)
            this.w.u8(r.suppressedMods)
            this.w.u8(r.replacement)
            this.w.u8(r.replacementMods)
            this.w.u16(r.layers)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_LEADER (id 15): u16 count + per record { u8 num_usages, u8 pad,
     *  u16 output_behavior_index, num_usages × u8 usage }. Max 5 usages. */
    leaderTable(records: LeaderRecord[]): this {
        this.tableBegin(TableId.Leader, 1)
        this.w.u16(records.length)
        for (const r of records) {
            this.w.u8(r.usages.length)
            this.w.u8(0) // pad
            this.w.u16(r.outputIndex)
            for (const u of r.usages) this.w.u8(u)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_RGB (id 7): 8-byte header { u8 mode, u8 flags, u8 num_layers, u8 pad,
     *  u16 num_positions, u16 pad } + RGB888 colors row-major [layer][pos]. */
    rgbTable(rgb: RgbTable): this {
        this.tableBegin(TableId.Rgb, 1)
        this.w.u8(rgb.mode)
        this.w.u8(rgb.perLayer ? 1 : 0)
        this.w.u8(rgb.numLayers)
        this.w.u8(0) // pad
        this.w.u16(rgb.numPositions)
        this.w.u16(0) // pad
        for (const byte of rgb.colors) this.w.u8(byte)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_PERSONALITY (id 16): u8 personality, u8 role_flags (byte 1, §N4b),
     *  u8 fwd_mode (byte 2, §N4c), u8 cluster_mode (byte 3, §5.4), then u8
     *  cluster_power (byte 4, §5.8) only when it is not AUTO. Defaults keep every
     *  byte after the personality zero, so a personality-only call is
     *  byte-identical to the original 4-byte table. */
    personalityTable(
        personality: number,
        roleFlags = 0,
        fwdMode = 0,
        clusterMode = 0,
        clusterPower = CLUSTER_POWER_AUTO,
    ): this {
        this.tableBegin(TableId.Personality, 1)
        this.w.u8(personality)
        this.w.u8(roleFlags)
        this.w.u8(fwdMode)
        this.w.u8(clusterMode)
        if (clusterPower !== CLUSTER_POWER_AUTO) this.w.u8(clusterPower)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_CLUSTER (id 21, §N4c mode-A): u8 node_count, u8 flags (reserved 0),
     *  then node_count × 25-byte entries { u8 uid_len, u8 uid[16], u16
     *  position_base, u8 rows, u8 cols, u16 encoder_base, u16 pointer_base } —
     *  matching firmware decode_cluster.c. */
    clusterTable(nodes: ClusterNodeRecord[], sides?: ClusterSideRecord[]): this {
        // v2 (§5.3) only with a side map, so a v1 config stays byte-stable.
        this.tableBegin(TableId.Cluster, sides?.length ? 2 : 1)
        this.w.u8(nodes.length)
        this.w.u8(0) // flags (reserved)
        if (sides?.length) {
            this.w.u8(sides.length)
            this.w.u8(0) // reserved
        }
        for (const n of nodes) {
            const uid = n.uid.subarray(0, CLUSTER_UID_MAX)
            this.w.u8(uid.length)
            for (let i = 0; i < CLUSTER_UID_MAX; i++) this.w.u8(uid[i] ?? 0)
            this.w.u16(n.positionBase)
            this.w.u8(n.rows)
            this.w.u8(n.cols)
            this.w.u16(n.encoderBase)
            this.w.u16(n.pointerBase)
        }
        for (const s of sides ?? []) {
            this.w.u8(s.side)
            this.w.u8(s.rows)
            this.w.u8(s.cols)
            this.w.u8(s.encoders)
            this.w.u8(s.sliders)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_ACTION_BINDING (id 17): header { u16 count, u16 num_positions } +
     *  count × 10-byte records { u16 position, u8 kind, u8 reserved, u16 code,
     *  u16 arg0, u16 arg1 }. */
    actionBindingTable(
        numPositions: number,
        records: ActionBindingRecord[],
    ): this {
        this.tableBegin(TableId.ActionBinding, 1)
        this.w.u16(records.length)
        this.w.u16(numPositions)
        for (const r of records) {
            this.w.u16(r.position)
            this.w.u8(r.kind)
            this.w.u8(0) // reserved
            this.w.u16(r.code)
            this.w.u16(r.arg0)
            this.w.u16(r.arg1)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_CLUSTER_SEC (id 22, §6 election/roster MAC, N5b): a single 16-byte
     *  cluster PSK. Cluster-scoped (byte-identical on every node) and OPTIONAL —
     *  omit the table for an unauthenticated cluster. Mirrors the firmware
     *  decoder lib/config_blob/decode_cluster.c (remappr_config_decode_cluster_psk). */
    clusterSecTable(psk: Uint8Array): this {
        if (psk.length !== CLUSTER_PSK_LEN) {
            throw new Error(
                `cluster PSK must be ${CLUSTER_PSK_LEN} bytes, got ${psk.length}`,
            )
        }
        this.tableBegin(TableId.ClusterSec, 1)
        for (const b of psk) this.w.u8(b)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_AUTOCORRECT (id 24, §5.2-E): the serialized dictionary trie, carried
     *  verbatim (build it with encodeAutocorrectDictionary). Mirrors the firmware
     *  decoder lib/config_blob/decode_autocorrect.c. OPTIONAL — omit it for a
     *  board that does not correct; emit it EMPTY to clear a device's existing
     *  dictionary without dropping the table. */
    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_LIGHTING (35) v1: u8 count, then count × { u8 target, u8 effect,
     *  u8 hue, u8 sat, u8 val, u8 speed } (firmware decode_lighting.c). */
    lightingTable(entries: readonly number[][]): this {
        this.tableBegin(TableId.Lighting, 1)
        this.w.u8(entries.length)
        for (const e of entries) for (const b of e) this.w.u8(b)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_ALT_REPEAT (33) v1: u16 count, then count × { u8 a, u8 b }. */
    altRepeatTable(pairs: readonly { a: number; b: number }[]): this {
        this.tableBegin(TableId.AltRepeat, 1)
        this.w.u16(pairs.length)
        for (const p of pairs) {
            this.w.u8(p.a)
            this.w.u8(p.b)
        }
        this.tableEnd()
        return this
    }

    autocorrectTable(dict: Uint8Array): this {
        this.tableBegin(TableId.Autocorrect, 1)
        for (const b of dict) this.w.u8(b)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_LINK_PROFILE (id 23, §8 N6): u8 profile_id, u8 override_count, then
     *  override_count × { u8 knob, u32 value (LE) }. Mirrors the firmware decoder
     *  lib/config_blob/decode_link_profile.c. OPTIONAL — omit for the balanced
     *  default (byte-identical to a pre-N6 blob, the default-equivalence invariant). */
    linkProfileTable(
        profileId: number,
        overrides: LinkProfileOverrideRecord[],
    ): this {
        this.tableBegin(TableId.LinkProfile, 1)
        this.w.u8(profileId)
        this.w.u8(overrides.length)
        for (const o of overrides) {
            this.w.u8(o.knob)
            this.w.u32(o.value >>> 0)
        }
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_DONGLE (id 25), 16 bytes: u16 set, u8 flags (bit0 NKRO), u8
     *  hid_submit_timeout_ms, u32 pair_window_ms, u16 pair_done_replay_ms, u16
     *  failsafe_ms, u16 roster_live_ms, u16 reserved. Mirrors the firmware
     *  decoder lib/config_blob/decode_dongle.c. */
    dongleTable(d: DongleTableRecord): this {
        const on = (bit: number): boolean => (d.set & bit) !== 0
        this.tableBegin(TableId.Dongle, 1)
        this.w.u16(d.set)
        this.w.u8(on(DongleSet.nkro) && d.nkro ? DONGLE_FLAG_NKRO : 0)
        this.w.u8(on(DongleSet.hidSubmit) ? d.hidSubmitTimeoutMs : 0)
        this.w.u32(on(DongleSet.pairWindow) ? d.pairWindowMs >>> 0 : 0)
        this.w.u16(on(DongleSet.pairDoneReplay) ? d.pairDoneReplayMs : 0)
        this.w.u16(on(DongleSet.failsafe) ? d.failsafeMs : 0)
        this.w.u16(on(DongleSet.rosterLive) ? d.rosterLiveMs : 0)
        this.w.u16(0) // reserved
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_RADIO (id 26), 12 bytes: u16 set, u8 flags (bit0 auto-pair), u8
     *  input_repeats, u16 keepalive_ms, u16 beacon_loss_ms, u16 poll_ms, u16
     *  poll_linger_ms. The same bytes the main MCU forwards to a radio
     *  coprocessor. Mirrors the firmware include/remappr/radio_settings.h. */
    radioTable(r: RadioTableRecord): this {
        const on = (bit: number): boolean => (r.set & bit) !== 0
        this.tableBegin(TableId.Radio, 1)
        this.w.u16(r.set)
        this.w.u8(on(RadioSet.autoPair) && r.autoPair ? RADIO_FLAG_AUTO_PAIR : 0)
        this.w.u8(on(RadioSet.inputRepeats) ? r.inputRepeats : 0)
        this.w.u16(on(RadioSet.keepalive) ? r.keepaliveMs : 0)
        this.w.u16(on(RadioSet.beaconLoss) ? r.beaconLossMs : 0)
        this.w.u16(on(RadioSet.poll) ? r.pollMs : 0)
        this.w.u16(on(RadioSet.pollLinger) ? r.pollLingerMs : 0)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_POWER (id 30), 16 bytes: u16 set, u8 flags (0), u8 reserved, u32
     *  idle_ms, u32 sleep_ms, u32 off_ms (0 = never). Mirrors the firmware
     *  include/remappr/power.h. */
    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_DISPLAY (id 31): a payload built by compilers/remappr/display.ts. */
    displayTable(payload: Uint8Array): this {
        this.tableBegin(TableId.Display, 1)
        for (const b of payload) this.w.u8(b)
        this.tableEnd()
        return this
    }

    // pattern-check: skip one more table-emit method on the existing Builder
    /** TBL_UPDATE (id 27), 5 bytes: u8 set, u16 confirm_s, u8 checks, u8 route
     *  (config_blob.h). */
    updateTable(r: UpdateTableRecord): this {
        this.tableBegin(TableId.Update, 1)
        this.w.u8(r.set)
        this.w.u16(r.confirmS)
        this.w.u8(r.checks)
        this.w.u8(r.route)
        this.tableEnd()
        return this
    }

    powerTable(r: PowerTableRecord): this {
        const on = (bit: number): boolean => (r.set & bit) !== 0
        this.tableBegin(TableId.Power, 1)
        this.w.u16(r.set)
        this.w.u8(0)
        this.w.u8(0)
        this.w.u32(on(PowerSet.idle) ? r.idleMs : 0)
        this.w.u32(on(PowerSet.sleep) ? r.sleepMs : 0)
        this.w.u32(on(PowerSet.off) ? r.offMs : 0)
        this.tableEnd()
        return this
    }

    finalize(
        schemaVersion: number,
        minReader: number,
        configVersion: number,
    ): Uint8Array {
        const bodyLen = this.w.len - BLOB_HEADER_LEN
        this.w.patch32(0, BLOB_MAGIC)
        // schema_version (u16) + min_reader_version (u16) packed into one u32 slot
        this.w.patch32(4, (schemaVersion & 0xffff) | ((minReader & 0xffff) << 16))
        this.w.patch32(8, configVersion >>> 0)
        this.w.patch32(12, bodyLen >>> 0)
        const body = this.w
            .bytes()
            .subarray(BLOB_HEADER_LEN, BLOB_HEADER_LEN + bodyLen)
        this.w.patch32(16, crc32(body))
        return Uint8Array.from(this.w.bytes())
    }
}
