// Pattern check: no GoF pattern (-) — rejected — pure wire constants + stateless
// frame encode/parse functions (DataView reads); mirrors the existing
// zmk/keychron protocol.ts data-codec style, no GoF abstraction warranted.
//
// The Remappr control wire format — both the legacy flat protocol and the
// proto-v2 universal (UCH / 0xE2) layer. Ground truth: firmware
// include/remappr/{control,control_auth,control_frag}.h +
// docs/universal-request-response-protocol.md. Little-endian throughout. This
// module is pure (no I/O); rpc.ts drives the transport, auth.ts the crypto.

import type { LinkLimitKnob } from '../../configEditing'

/* ── transport demux tags (byte 0) ──────────────────────────────────────── */

export const EVENT_TAG = 0xe0 // legacy event frame
export const SEALED_TAG = 0xe1 // sealed reply / envelope
export const UNIVERSAL_TAG = 0xe2 // universal (UCH-wrapped) frame
// 0x01–0x7F = a plaintext response (byte 0 echoes the request cmd)

/** Fixed report size on both USB and BLE. */
export const FRAME = 64
/** USB seal padding: inner plaintext is zero-filled to this before encrypt so
 *  the sealed frame fills the 64-byte report (1 tag + 4 ctr + 43 + 16 tag). */
export const SEAL_PLAIN = 43
/** Sealed-envelope overhead beyond the plaintext: ctr(4) + tag(16). */
export const SEAL_OVERHEAD = 20

/** Universal-sealed RELAY (§6.3) AEAD-plaintext size: the host pads `UCH(8) ||
 *  inner` to this so the dongle forwards a full 64-byte radio CTRL frame and the
 *  node derives the same plaintext length from `env_len` (control_auth.c). Budget
 *  (§9.1, universal-sealed-relay row): 64 − 1(0xE2) − 8(UCH_outer) − 1(0xE1) −
 *  4(ctr) − 16(tag) = 34. Blob chunk floors to BLOB_ALIGN (16). NOTE: the relay
 *  data plane is firmware HW-proof-pending — this byte layout follows §6.3/§9.1
 *  but is not yet validated against the firmware relay decoder. */
export const RELAY_SEAL_PLAIN = 34

/** Universal-sealed DIRECT (§6.3, target 0) AEAD-plaintext size: the host pads
 *  `UCH(8) || inner` to this so the frame fills the 64-byte report and the
 *  device derives the plaintext length from `env_len`. Budget: 64 − 1(0xE2) −
 *  1(0xE1) − 4(ctr) − 16(tag) = 42. Matches control_cli SEAL_PLAIN_DIRECT. */
export const DIRECT_SEAL_PLAIN = 42

/** An inner response header: cmd, seq, status, pad, data_len u16. The smallest
 *  plaintext a sealed reply can carry. */
export const RESP_HDR_LEN = 6

/** Legacy sealed (0xE1) config-chunk size — the firmware's legacy data-plane
 *  figure (the universal-sealed GET_LIMITS value of 16 is a different path).
 *  Config writes ride the legacy sealed path, so they use this. */
export const LEGACY_SEALED_CHUNK = 32
/** Blob flash alignment (STM32U5 quadword): pad the blob to a multiple of 16. */
export const BLOB_ALIGN = 16

/* ── legacy control verbs (enum remappr_control_cmd) ────────────────────── */

export const Cmd = {
    GET_DEVICE_INFO: 0x01,
    GET_SCHEMA_VERSION: 0x02,
    GET_CAPABILITIES: 0x03,
    WRITE_CONFIG_BEGIN: 0x10,
    WRITE_CONFIG_CHUNK: 0x11,
    VALIDATE_CONFIG: 0x12,
    COMMIT_CONFIG: 0x13,
    ROLLBACK_CONFIG: 0x14,
    READ_CONFIG_CHUNK: 0x15,
    UNPAIR_RADIO: 0x18, // COMMON: forget the bonded dongle, re-arm (owner-sealed, P1)
    GET_PROFILE_STATUS: 0x20,
    SELECT_PROFILE: 0x21,
    CLEAR_PROFILE: 0x22,
    SET_RGB: 0x30,
    SET_BASE_LAYER: 0x40,
    GET_LAYER_STATE: 0x41,
    GET_UNICODE_MODE: 0x44, // KEYBOARD: &unicode input method + support mask (open read, §5.2-E)
    SET_UNICODE_MODE: 0x45, // KEYBOARD: select it (owner-sealed, persisted, §5.2-E)
    GET_DIAGNOSTICS: 0x50,
    GET_RATE_LIMITS: 0x52, // COMMON: report-rate caps + current (open read, §7.4)
    SET_REPORT_RATE: 0x53, // COMMON: set desired report rate (owner-sealed, §7.4)
    CONTROL_AUTH_BEGIN: 0x60,
    CONTROL_AUTH_FINISH: 0x61,
} as const

/** enum remappr_control_status. */
export const Status = {
    OK: 0,
    ERR_CMD: 1,
    ERR_ARG: 2,
    ERR_STATE: 3,
    ERR_STORAGE: 4,
    ERR_INVALID: 5,
    ERR_VERSION: 6,
    ERR_ACTIVATE: 7,
    ERR_AUTH: 8,
} as const

const STATUS_NAME: Record<number, string> = {
    0: 'OK',
    1: 'ERR_CMD',
    2: 'ERR_ARG',
    3: 'ERR_STATE',
    4: 'ERR_STORAGE',
    5: 'ERR_INVALID',
    6: 'ERR_VERSION',
    7: 'ERR_ACTIVATE',
    8: 'ERR_AUTH',
}

export function statusName(status: number): string {
    return STATUS_NAME[status] ?? `0x${status.toString(16)}`
}

/** enum remappr_control_cap (u32 bitmask). */
export const Cap = {
    CONFIG: 1 << 0,
    PROFILES: 1 << 1,
    RGB: 1 << 2,
    LAYERS: 1 << 3,
    DIAGNOSTICS: 1 << 4,
    AUTH: 1 << 5,
    KEYMAP: 1 << 6,
    PAIRING: 1 << 7,
    HAPTIC: 1 << 8, // LIGHTING HAPTIC_PULSE handler wired
    DISPLAY: 1 << 9, // LIGHTING SET_DISPLAY handler wired
    ERR_COUNTERS: 1 << 10, // GET_ERROR_COUNTERS source wired
    MOUSE: 1 << 11, // MOUSE-namespace ops wired
    CLUSTER_DIAG: 1 << 12, // GET_CLUSTER_DIAG source wired (§N4b-3)
    UNICODE: 1 << 14, // unicode input-method ops wired (§5.2-E)
    JOYSTICK: 1 << 15, // JOYSTICK-namespace ops wired (input-layout plan §4)
    SENSOR: 1 << 16, // SENSOR-namespace ops wired (sensor-settings plan §3)
} as const

/** enum remappr_capability (include/remappr/capabilities.h) — the hardware
 *  bits GET_PERSONALITY_MAP's trailing u32 `hw_caps` carries. Every image fills
 *  it from its devicetree and build (input-layout plan §1); older firmware sends
 *  0 there, so 0 means "not reported", not "nothing". */
export const HwCap = {
    USB: 1 << 0,
    USB_HID: 1 << 1,
    RADIO_2G4: 1 << 2,
    BLE: 1 << 3,
    BUTTONS: 1 << 4,
    MATRIX: 1 << 5,
    ENCODERS: 1 << 6,
    SLIDERS: 1 << 7,
    TOUCH: 1 << 8,
    POINTER: 1 << 9,
    IMU: 1 << 10,
    RGB: 1 << 11,
    LEDS: 1 << 12,
    DISPLAY: 1 << 13,
    HAPTIC: 1 << 14,
    BATTERY: 1 << 15,
    FLASH_STORAGE: 1 << 16,
    ANALOG_AXES: 1 << 17,
    POWER_OFF: 1 << 18,
    HID_GAMEPAD: 1 << 24,
} as const

/** Whether `hwCaps` reports `cap`; undefined when the device reported none
 *  (0 or absent), so a caller keeps its default. */
export function reportsHwCap(
    hwCaps: number | undefined,
    cap: number,
): boolean | undefined {
    if (!hwCaps) return undefined
    return (hwCaps & cap) !== 0
}

/** The device's power hardware from its hw caps (battery, power off with an
 *  input wake), or undefined when it reported none. */
export function powerCapability(
    hwCaps: number | undefined,
): { battery: boolean; powerOff: boolean } | undefined {
    if (!hwCaps) return undefined
    return {
        battery: (hwCaps & HwCap.BATTERY) !== 0,
        powerOff: (hwCaps & HwCap.POWER_OFF) !== 0,
    }
}

/* ── universal (proto-v2) ───────────────────────────────────────────────── */

export const UCH_VERSION = 2
export const UCH_LEN = 8
/** request_id sentinel: fire-and-forget, device suppresses the reply. */
export const UCH_REQ_FIRE_AND_FORGET = 0xff

export const Namespace = {
    COMMON: 0x00,
    KEYBOARD: 0x01,
    MOUSE: 0x02,
    JOYSTICK: 0x03,
    AUDIO: 0x04,
    LIGHTING: 0x05,
    PROFILES: 0x06,
    DONGLE: 0x07,
    RADIO: 0x08,
    /** Personality-neutral input verbs: the layout of any device (input-layout
     *  plan §2). Listed in the personality map once the firmware serves it. */
    INPUT: 0x09,
    /** Personality-neutral sensor settings, procedures and readings
     *  (sensor-settings plan §3). Provisional (ns_version 0): served only when
     *  the personality map lists it. */
    SENSOR: 0x0a,
    /** Values the host pushes for the device's screens (display part design
     *  §4); listed in the personality map when the firmware serves it. */
    HOST: 0x0b,
    /** Cluster identity and members (firmware universal device model §7.1,
     *  include/remappr/cluster_ns.h). Served only when listed. */
    CLUSTER: 0x0c,
} as const

export const UchFlag = {
    RESP: 1 << 0,
    EVENT: 1 << 1,
    FRAG_MORE: 1 << 2,
    FRAG_FIRST: 1 << 3,
} as const

/** COMMON-namespace verbs that only answer inside a 0xE2 frame (ERR_CMD on the
 *  legacy path). The legacy verbs keep their numbers under COMMON. */
export const CommonVerb = {
    GET_PERSONALITY_MAP: 0x04,
    GET_MANIFEST: 0x05,
    GET_LIMITS: 0x06,
    SUBSCRIBE_EVENTS: 0x07,
    UNSUBSCRIBE: 0x08,
    /** §8 (N6) link-profile knob min/max ranges, no arg. Reply: [u8 count] then
     *  count × { u32 min, u32 max } LE in knob-id order (see parseLinkLimits). */
    GET_LINK_LIMITS: 0x09,
    /** Firmware update plan: what the image is and how it takes firmware.
     *  Arg u16 LE offset. Reply {u16 total LE, records from offset} where a
     *  record is {u8 type, u8 len, len bytes} (fwInfo.ts). Open read. */
    FW_GET_INFO: 0x0a,
    /** The identity block (deviceIdentity.ts), the same bytes the USB control
     *  interface answers as its Feature report. Open read, any transport,
     *  relayed too. */
    GET_IDENTITY: 0x0c,
    QUERY_STAGE_OFFSET: 0x16,
    GET_CONFIG_METADATA: 0x17,
    /** Firmware update plan, phase 2: the remappr-slot transfer into MCUboot's
     *  slot 1 (firmware remappr/bootloader.h enum remappr_fw_op). BEGIN, APPLY
     *  and CONFIRM are sealed; WRITE, STATUS and ABORT open. BEGIN arg {u8
     *  image 0, u32 size, 8 B id}; WRITE arg {u32 offset, bytes}, reply u32
     *  received (also with a refused gap); APPLY refusal reply u8 reason. */
    FW_BEGIN: 0x19,
    FW_WRITE: 0x1a,
    FW_STATUS: 0x1b,
    FW_APPLY: 0x1c,
    FW_CONFIRM: 0x1d,
    FW_ABORT: 0x1e,
    /** §20 error counters, no arg (relayable via target_node). Reply 10 B:
     *  {u8 version(=1), u8 flags(bit0 radio counters valid), u32 mic_fail,
     *  u16 tx_chan_fail, u16 link_resync} — free-running since boot. */
    GET_ERROR_COUNTERS: 0x51,
    /** §N4b-3 cluster diagnostics, no arg (relayable via target_node). Reply:
     *  {u8 version(=1), u8 local_role, u8 local_flags, u16 local_term,
     *  u8 peer_count, then peer_count × {u8 flags(bit0 ready, bit1 seen),
     *  u8 role, u16 term, u8 hb_flags}}. §N4c appends an optional 8-byte tail
     *  {u32 no_node, u32 oob} on a POSITION_FWD coordinator (append-only). */
    GET_CLUSTER_DIAG: 0x54,
} as const

/** LIGHTING-namespace verbs (§5.7 output-feedback family; each is
 *  manifest-gated on its handler being wired — CAP bits 8/9 — and answers
 *  ERR_CMD otherwise). Mutating, so product builds seal them (§19); served
 *  plaintext while the node's control auth is dev-disabled. */
export const LightingVerb = {
    /** Fire a haptic effect cluster-wide. Arg 4 B: {u8 effect, u8 intensity,
     *  u16 duration_ms LE}. */
    HAPTIC_PULSE: 0x33,
    /** Push one OLED text slot cluster-wide. Arg: {u8 slot, u8 flags(bit0
     *  clear-first, bit1 invert), u8 len, text[len]} — text ≤ 30 B. */
    SET_DISPLAY: 0x34,
} as const

/** MOUSE-namespace verbs (§5.4) — namespace-scoped opcodes (they reuse low
 *  numbers and are served ONLY via the 0xE2/UCH router; dispatch is on the
 *  (ns, opcode) pair). Each verb is manifest-gated on its wired firmware op
 *  and answers ERR_CMD otherwise; wiring any raises CAP_MOUSE (1<<11). */
export const MouseVerb = {
    /** No arg → 12 B: u8 version(=1) | u8 rsvd | u16 dpi_min | u16 dpi_max |
     *  u16 dpi_step | u16 dpi | u8 accel_profile | u8 scroll_mode (LE).
     *  Plaintext-open read. */
    GET_MOTION_CONFIG: 0x01,
    /** Arg: u16 dpi LE (sealed, mutating); ERR_ARG outside min..max. */
    SET_DPI: 0x02,
    /** Arg: u8 acceleration profile id (sealed, mutating). */
    SET_ACCEL_PROFILE: 0x03,
    /** Arg: u8 scroll mode id (sealed, mutating). */
    SET_SCROLL_MODE: 0x04,
} as const

/** JOYSTICK-namespace verbs (input-layout plan §4) — namespace-scoped,
 *  0xE2-only, PROVISIONAL (the manifest lists the namespace at ns_version 0).
 *  `axis` in an argument is the analog input index (0..5), not the report
 *  axis it maps to. Each verb is manifest-gated on its wired op; wiring any
 *  raises CAP_JOYSTICK (1<<15). */
export const JoystickVerb = {
    /** No arg → see parseAxisState. Plaintext-open read. */
    GET_AXIS_STATE: 0x01,
    /** Arg: u8 axis | u8 out_axis (0..5, 0xFF off) | u8 flags (JoyAxisFlag).
     *  Sealed, mutating; live until the next COMMIT, never stored. */
    SET_AXIS_MAP: 0x02,
    /** Arg: u8 axis | u8 inner_pct | u8 outer_pct. Sealed, mutating; live
     *  until the next COMMIT. */
    SET_DEADZONE: 0x03,
    /** Arg: u8 axis (0xFF = every input) | u8 step (JoyCalStep). Sealed,
     *  mutating. ERR_STATE for a step out of turn, too narrow a sweep or
     *  nothing to undo.
     *  FINISH replies the deadzones the capture suggests (parseCalSuggestion);
     *  the other steps, and older firmware, reply nothing. */
    CALIBRATE: 0x04,
    /** No arg → see parseAxisConfig. Plaintext-open read. */
    GET_AXIS_CONFIG: 0x05,
} as const

/** CALIBRATE steps. UNDO swaps back the calibration the last FINISH, RESET
 *  or UNDO replaced (kept until the joystick restarts). */
export const JoyCalStep = {
    BEGIN: 0,
    CENTRE: 1,
    FINISH: 2,
    CANCEL: 3,
    RESET: 4,
    UNDO: 5,
} as const

/** SET_AXIS_MAP / TBL_JOYSTICK / GET_AXIS_CONFIG axis flags. RADIAL: with its
 *  partner input (input ^ 1) one round stick, deadzones and curve on the
 *  stick's distance from centre (both must carry it). */
export const JoyAxisFlag = {
    INVERT: 1 << 0,
    RADIAL: 1 << 1,
} as const

/** CALIBRATE axis byte: every input at once. */
export const JOY_CAL_ALL = 0xff

/** INPUT-namespace verbs (input-layout plan §2) — namespace-scoped, 0xE2-only. */
export const InputVerb = {
    /** Arg: u16 start (absent = 0). Reply: one page, see parseInputLayoutPage.
     *  Plaintext-open read; re-issue with start += count until start >= total. */
    GET_INPUT_LAYOUT: 0x01,
} as const

/** What an input is (enum remappr_input_class) — a wire enum, append-only. */
export const InputClass = {
    KEY: 0,
    BUTTON: 1,
    ENCODER: 2,
    WHEEL: 3,
    SENSOR: 4,
    STICK: 5,
    TRIGGER: 6,
    HAT: 7,
    AXIS: 8,
    SLIDER: 9,
    /** A screen: drawn where it sits, never bound. */
    DISPLAY: 10,
} as const

/** Draw hint (enum remappr_input_shape); 0 = the class default. Append-only.
 *  Same order as the app's ControlShape. */
export const InputShape = {
    AUTO: 0,
    KEY: 1,
    ROUND: 2,
    PILL: 3,
    STICK: 4,
    DPAD: 5,
    HAT: 6,
    TRIGGER: 7,
    TRIGGER_SIDE: 8,
    WHEEL: 9,
    RING: 10,
    KNOB: 11,
    SENSOR: 12,
    MOUSE_LEFT: 13,
    MOUSE_RIGHT: 14,
    SCREEN: 15,
} as const

/** Device form (enum remappr_input_form); 0 = derive it from the personality. */
export const InputForm = {
    PERSONALITY: 0,
    KEYBOARD: 1,
    MACROPAD: 2,
    MOUSE: 3,
    GAMEPAD: 4,
    FLIGHTSTICK: 5,
} as const

/** `position` of an input that is not bound by position; also the `inputId`
 *  of one past the 256th of its class. */
export const INPUT_NONE = 0xffff

/** One input from GET_INPUT_LAYOUT. Geometry in 1/100 key-unit, top-left;
 *  `rot` in signed 1/100 degree, clockwise, about (`rotx`, `roty`). */
export interface InputLayoutEntry {
    cls: number
    shape: number
    inputId: number
    position: number
    x: number
    y: number
    w: number
    h: number
    rot: number
    rotx: number
    roty: number
}

export interface InputLayoutPage {
    version: number
    form: number
    total: number
    start: number
    entries: InputLayoutEntry[]
}

const INPUT_LAYOUT_HDR = 7
const INPUT_LAYOUT_ENTRY = 20

/** Decode one GET_INPUT_LAYOUT page: `u8 version | u8 form | u16 total |
 *  u16 start | u8 count` + count × 20-B entries. Throws on a truncated page (a
 *  relayed FRAG chain that lost a fragment) so the caller re-reads it. */
export function parseInputLayoutPage(d: Uint8Array): InputLayoutPage {
    if (d.length < INPUT_LAYOUT_HDR)
        throw new Error(`input layout page too short (${d.length} B)`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const count = d[6]
    if (d.length < INPUT_LAYOUT_HDR + count * INPUT_LAYOUT_ENTRY) {
        throw new Error(
            `input layout page truncated: ${d.length - INPUT_LAYOUT_HDR} B for ${count} entries`,
        )
    }
    const entries: InputLayoutEntry[] = []
    for (let i = 0; i < count; i++) {
        const o = INPUT_LAYOUT_HDR + i * INPUT_LAYOUT_ENTRY
        entries.push({
            cls: d[o],
            shape: d[o + 1],
            inputId: dv.getUint16(o + 2, true),
            position: dv.getUint16(o + 4, true),
            x: dv.getUint16(o + 6, true),
            y: dv.getUint16(o + 8, true),
            w: dv.getUint16(o + 10, true),
            h: dv.getUint16(o + 12, true),
            rot: dv.getInt16(o + 14, true),
            rotx: dv.getUint16(o + 16, true),
            roty: dv.getUint16(o + 18, true),
        })
    }
    return {
        version: d[0],
        form: d[1],
        total: dv.getUint16(2, true),
        start: dv.getUint16(4, true),
        entries,
    }
}

/** KEYBOARD-namespace verbs (proto-v2, chunked). */
export const KeyboardVerb = {
    GET_KEYMAP_BOUNDS: 0x42,
    GET_KEY_LAYOUT: 0x43,
    /** Built and inert behaviors, paged (arg u8 start). */
    GET_BEHAVIORS: 0x46,
    /** Paged per-table limits (arg u16 start); see parseTableLimitsPage. */
    GET_TABLE_LIMITS: 0x47,
    /** Paged operation support (arg u16 start); see parseOpSupportPage. */
    GET_OP_SUPPORT: 0x48,
} as const

/** DONGLE-namespace verbs (relay path; mostly deferred). */
export const DongleVerb = {
    LIST_NODES: 0x01,
    GET_NODE_INFO: 0x02,
    /** Open/close the §17 pairing window remotely (arg[0]: 1 open / 0 close). */
    OPEN_PAIR_WINDOW: 0x03,
    /** Unbond a node by short-id (arg: u16) — clears a stale dongle bond. */
    FORGET_NODE: 0x04,
    /** Wipe the whole bond table (pipes 1..7) — recovers a dongle whose pipes are
     *  full of stale/incomplete (short-id 0) bonds that FORGET_NODE cannot clear. */
    CLEAR_ALL_BONDS: 0x05,
    /** Return the §5 master node's record (one NODE_RECORD_LEN blob), or ERR_STATE
     *  when no bonded node reports a MAIN election role. The roster already carries
     *  a `master` flag per record, so this is a convenience lookup. */
    GET_MASTER: 0x06,
    /** Keystroke routing over the dongle's USB: arg[0] 1 = the NKRO interface,
     *  0 = the boot 6KRO interface (default, BIOS-safe); NO arg = query only.
     *  Reply: u8 current state. The choice persists across dongle reboots. */
    SET_NKRO: 0x07,
    /** §16 radio observability, no arg: the live hop map + per-channel PER
     *  window. Reply: 8-byte header {u8 version(=1), u8 map_count, u8 map_gen,
     *  u8 pool_count, u16 window, u8 fail_pct, u8 flags} then map_count 6-byte
     *  records {u8 channel, u8 last_fail_pct, u16 ok, u16 fail}. flags bit0 = a
     *  CHANGE_CHANNELS roll-out is running; last_fail_pct 0xFF = no full window
     *  yet (both bytes read 0 on older firmware). map_gen bumps once per changed
     *  slot; ok/fail reset after each verdict window. */
    GET_LINK_STATS: 0x08,
    /** Raw radio pipe table, no arg: every pipe 1..7 bonded or not, plus the
     *  pair-window state — the diagnosis view behind LIST_NODES (incomplete
     *  bonds, stuck pairing reservations, §6.4 control leases). Reply: 4-byte
     *  header {u8 version(=1), u8 count, u8 pair_window, u8 pair_pipe} then
     *  count 8-byte records {u8 pipe, u8 flags, u16 short_id, u8 device_type,
     *  u8 node_role, u8 ctrl_owner, u8 hops}. */
    GET_PIPE_TABLE: 0x09,
    /** Reboot into the board's own bootloader so new firmware can be loaded,
     *  arg = ENTER_BOOTLOADER_ARG. Replies OK, reboots ~200 ms later; the
     *  dongle relays nothing until reflashed or replugged. Only on a board
     *  that declares a bootloader entry (listed in its DONGLE verb mask);
     *  elsewhere ERR_CMD. */
    ENTER_BOOTLOADER: 0x0a,
    /** Move every node to new channels (the map never changes on its own; nodes
     *  remember it). arg {u8 mode}: 0 = replace the channels whose last window
     *  failed; 1 = {u8 mode, u8 n, n channels}, an explicit map (n = map size,
     *  each a map or pool channel). Reply {u8 version(=1), u8 planned,
     *  u8 map_gen when done, u8 map_count, map_count channels}; rolled out one
     *  slot every few hop cycles. ERR_STATE while a roll-out runs, ERR_ARG on a
     *  refused list. */
    CHANGE_CHANNELS: 0x0b,
} as const

/** DONGLE.ENTER_BOOTLOADER's confirmation argument, ASCII "DFU!" — anything
 *  else is refused (ERR_ARG), so a stray frame cannot reboot the dongle. */
export const ENTER_BOOTLOADER_ARG = new Uint8Array([0x44, 0x46, 0x55, 0x21])

/** Device role (enum remappr_role, firmware include/remappr/role.h) — reported as
 *  byte 0 of GET_PERSONALITY_MAP. A dongle self-identifies as DONGLE so the host
 *  takes the roster path instead of the keyboard connect path. */
export const Role = {
    NODE: 0,
    DONGLE: 1,
    RADIO_COPROCESSOR: 2,
    BRIDGE: 3,
    DEVKIT: 4,
} as const

/* ── frag reassembly limits (control_frag / control_cli) ────────────────── */

export const FRAG_REASSEMBLY_CAP = 4096
export const FRAG_INTER_TIMEOUT_MS = 2000

/* ── transport identifiers ──────────────────────────────────────────────── */

export const USB_VID = 0x1209
export const USB_PID = 0x0001
/** Control interface usage pair (wire_constants.h REMAPPR_WIRE_CTRL_USAGE_*). */
export const USB_USAGE_PAGE = 0xff52
export const USB_USAGE = 0x52
/** Beta images before the usage pair moved; accepted until beta exit
 *  (usb-ids plan Q5). */
export const USB_USAGE_PAGE_LEGACY = 0xff00
export const USB_USAGE_LEGACY = 0x01

export const BLE_SERVICE_UUID = '52454d50-5200-4354-4c00-000000000001'
export const BLE_CONTROL_CHAR_UUID = '52454d50-5200-4354-4c00-000000000002'
export const BLE_EVENT_CHAR_UUID = '52454d50-5200-4354-4c00-000000000003'

/* ── legacy frame codec ─────────────────────────────────────────────────── */

/** A parsed legacy response (after the 6-byte header). */
export interface ControlResponse {
    cmd: number
    seq: number
    status: number
    data: Uint8Array
}

/** Build a legacy request frame `[cmd][seq][arg_len u16][arg]` (no padding). */
export function buildRequest(
    cmd: number,
    seq: number,
    arg: Uint8Array,
): Uint8Array {
    const out = new Uint8Array(4 + arg.length)
    const dv = new DataView(out.buffer)
    out[0] = cmd
    out[1] = seq
    dv.setUint16(2, arg.length, true)
    out.set(arg, 4)
    return out
}

/** Parse a legacy response frame (the 64-byte report or the inner sealed bytes). */
export function parseResponse(frame: Uint8Array): ControlResponse {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const dataLen = dv.getUint16(4, true)
    return {
        cmd: frame[0],
        seq: frame[1],
        status: frame[2],
        data: frame.subarray(6, 6 + dataLen),
    }
}

/** A parsed legacy event frame (0xE0). */
export interface ControlEvent {
    eventId: number
    payload: Uint8Array
}

export const EVT_INPUT = 0x01

export function parseEvent(frame: Uint8Array): ControlEvent {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    const len = dv.getUint16(2, true)
    return { eventId: frame[1], payload: frame.subarray(4, 4 + len) }
}

/** A decoded 6-byte INPUT_EVENT record (live key/encoder/pointer telemetry). */
export interface InputEvent {
    kind: number // 0 key, 1 encoder, 2 pointer
    pressed: boolean
    seq: number
    src: number
    inputId: number
    ts: number
}

export function parseInputEvent(p: Uint8Array): InputEvent {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength)
    return {
        kind: (p[0] >> 4) & 0x0f,
        pressed: (p[0] & 0x08) !== 0,
        seq: p[0] & 0x07,
        src: p[1],
        inputId: dv.getUint16(2, true),
        ts: dv.getUint16(4, true),
    }
}

/** A parsed RUCP event frame — [0xE2][UCH flag EVENT][event_id|seq|u16 len|
 *  payload] (§7.5). Distinct from the 0xE0 legacy ControlEvent above. */
export interface UchEvent {
    ns: number
    eventId: number
    seq: number
    payload: Uint8Array
}

/** Event class bit selected by SUBSCRIBE_EVENTS (§7.5): cluster role transitions. */
export const EVT_CLASS_ROLE = 1 << 0
export const EVT_ROLE = 0x01

export function parseUchEvent(frame: Uint8Array): UchEvent {
    const inner = frame.subarray(1 + UCH_LEN)
    const dv = new DataView(inner.buffer, inner.byteOffset, inner.byteLength)
    const len = dv.getUint16(2, true)
    return {
        ns: frame[2],
        eventId: inner[0],
        seq: inner[1],
        payload: inner.subarray(4, 4 + len),
    }
}

/** A decoded EVT_ROLE payload: a cluster role transition (u8 role | u8 flags |
 *  u16 term LE). term/flags are 0 until the §6 election lands (N5). */
export interface RoleEvent {
    coordinator: boolean
    flags: number
    term: number
}

export function parseRoleEvent(p: Uint8Array): RoleEvent {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength)
    return {
        coordinator: (p[0] & 0x01) !== 0,
        flags: p[1],
        term: dv.getUint16(2, true),
    }
}

/** 16-byte DEVICE_INFO (hand-serialized, unaligned: hw_rev@9, config_version@12). */
export interface DeviceInfo {
    protoMin: number
    protoMax: number
    schemaVersion: number
    fwMajor: number
    fwMinor: number
    fwPatch: number
    hwRev: number
    hasActive: boolean
    configVersion: number
}

export function parseDeviceInfo(d: Uint8Array): DeviceInfo {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        protoMin: dv.getUint16(0, true),
        protoMax: dv.getUint16(2, true),
        schemaVersion: dv.getUint16(4, true),
        fwMajor: d[6],
        fwMinor: d[7],
        fwPatch: d[8],
        hwRev: dv.getUint16(9, true),
        hasActive: d[11] !== 0,
        configVersion: dv.getUint32(12, true),
    }
}

export function parseCapabilities(d: Uint8Array): number {
    return new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(0, true)
}

/* ── universal frame codec ──────────────────────────────────────────────── */

export interface Uch {
    version: number
    namespace: number
    flags: number
    requestId: number
    targetNode: number
    /** Per-fragment sequence (§4.2 reserved bytes): 0-based index within a
     * FRAG_* chain, and the chain's total fragment count (0 = not fragmented /
     * legacy emitter with no sequence). */
    fragIndex: number
    fragCount: number
}

export function buildUch(
    namespace: number,
    requestId: number,
    targetNode = 0,
    flags = 0,
): Uint8Array {
    const out = new Uint8Array(UCH_LEN)
    const dv = new DataView(out.buffer)
    out[0] = UCH_VERSION
    out[1] = namespace
    out[2] = flags
    out[3] = requestId
    dv.setUint16(4, targetNode, true)
    dv.setUint16(6, 0, true) // reserved
    return out
}

export function parseUch(frame: Uint8Array, off = 0): Uch {
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
    return {
        version: frame[off],
        namespace: frame[off + 1],
        flags: frame[off + 2],
        requestId: frame[off + 3],
        targetNode: dv.getUint16(off + 4, true),
        fragIndex: frame[off + 6],
        fragCount: frame[off + 7],
    }
}

/** Wrap a legacy inner frame in a universal `[0xE2][UCH][inner]` envelope. */
export function buildUniversal(
    namespace: number,
    requestId: number,
    inner: Uint8Array,
    targetNode = 0,
): Uint8Array {
    const out = new Uint8Array(1 + UCH_LEN + inner.length)
    out[0] = UNIVERSAL_TAG
    out.set(buildUch(namespace, requestId, targetNode), 1)
    out.set(inner, 1 + UCH_LEN)
    return out
}

/* ── proto-v2 reply payloads ────────────────────────────────────────────── */

/**
 * §7.4.1 GET_LIMITS feature_bitmask bits — the one table of them, under the
 * firmware's names (fw include/remappr/control.h REMAPPR_FEAT_*; the CLI's
 * remappr_proto.py LIMITS_FEATURE_BITS prints the same set). A set bit means
 * the device honors that optional behavior / timing field in a pushed config
 * blob; the whole word is absent on pre-Phase-2 firmware, which parseLimits
 * reports as 0 (no optional features). Bits 0–5 are set only where the KEYBOARD
 * namespace is served; firmware before the audit-E protocol fixes reported 0x3F
 * on every device and no bit above 5.
 *
 * Bits 13–20 are the behavior families: BEHAVIOR_FAMILIES (13) says bits 14–20
 * are valid, and each of those is set when its family is built into the image.
 * Firmware without bit 13 predates the family knobs and has every family — read
 * them through {@link familiesFromBitmask} / {@link hasFamily}, never raw.
 */
export const Feature = {
    HOLD_ON_RELEASE: 1 << 0,
    CAPS_WORD_IDLE: 1 << 1,
    STICKY_RELEASE: 1 << 2,
    MACRO_DEFAULTS: 1 << 3,
    MATRIX_POLL: 1 << 4,
    LAYER_TAIL_V3: 1 << 5,
    TBL_SLIDER: 1 << 6,
    TBL_DISPLAY: 1 << 7,
    TBL_POWER: 1 << 8,
    TBL_SENSOR_V2: 1 << 9,
    TBL_MOUSE_V3: 1 << 10,
    UNPAIR_ACTION: 1 << 11,
    /** Keyboard usages 0x78..0xA7 (international, LANG, keyboard-page
     *  volume) reach the host; without it a build stops at 0x77. */
    KBD_EXT: 1 << 12,
    BEHAVIOR_FAMILIES: 1 << 13,
    /** Mod-tap, layer-tap, auto-shift, layer-tap-toggle, tune-term, TBL_POSHOLD. */
    TAP_HOLD: 1 << 14,
    /** TBL_COMBO. */
    COMBOS: 1 << 15,
    /** Macro, macro record / play, TBL_MACRO. */
    MACROS: 1 << 16,
    /** Tap-dance, leader, TBL_LEADER. */
    SEQUENCES: 1 << 17,
    /** The Unicode behavior. */
    UNICODE: 1 << 18,
    /** TBL_CONDITIONAL. */
    CONDITIONALS: 1 << 19,
    /** TBL_KEY_OVERRIDE. */
    KEY_OVERRIDES: 1 << 20,
    /** TBL_PERSONALITY cluster_mode byte (universal device model §5.4). */
    CLUSTER_MODE: 1 << 21,
    /** TBL_PERSONALITY cluster_power byte (§5.8). */
    CLUSTER_POWER: 1 << 22,
    /** TBL_CLUSTER v2 with the side map (§5.3). */
    TBL_CLUSTER_V2: 1 << 23,
    /** TBL_MACRO CALL step (op 5). A push with a CALL to an image without it
     *  is refused (ERR_REFERENCE). */
    MACRO_CALL: 1 << 24,
    /** A config may declare any node personality (keyboard, mouse, joystick):
     *  the node takes it when it can apply every table in it. Without the bit
     *  it must declare the device's own. */
    ANY_PERSONALITY: 1 << 25,
} as const

/** The {@link Feature} bits under the camelCase names the config layer keys its
 *  feature requirements and labels by. Derived, so the two can't drift. */
export const LimitsFeature = {
    holdTriggerOnRelease: Feature.HOLD_ON_RELEASE,
    capsWordIdle: Feature.CAPS_WORD_IDLE,
    stickyReleaseAfter: Feature.STICKY_RELEASE,
    macroDefaults: Feature.MACRO_DEFAULTS,
    matrixPollPeriod: Feature.MATRIX_POLL,
    layerTailV3: Feature.LAYER_TAIL_V3,
    tblSlider: Feature.TBL_SLIDER,
    tblDisplay: Feature.TBL_DISPLAY,
    tblPower: Feature.TBL_POWER,
    tblSensorV2: Feature.TBL_SENSOR_V2,
    tblMouseV3: Feature.TBL_MOUSE_V3,
    unpairAction: Feature.UNPAIR_ACTION,
    kbdExt: Feature.KBD_EXT,
    behaviorFamilies: Feature.BEHAVIOR_FAMILIES,
    tapHold: Feature.TAP_HOLD,
    combos: Feature.COMBOS,
    macros: Feature.MACROS,
    sequences: Feature.SEQUENCES,
    unicode: Feature.UNICODE,
    conditionals: Feature.CONDITIONALS,
    keyOverrides: Feature.KEY_OVERRIDES,
    clusterMode: Feature.CLUSTER_MODE,
    clusterPower: Feature.CLUSTER_POWER,
    tblClusterV2: Feature.TBL_CLUSTER_V2,
    macroCall: Feature.MACRO_CALL,
    anyPersonality: Feature.ANY_PERSONALITY,
} as const

/** A behavior family a keyboard image may build out (fw lib/behavior/Kconfig).
 *  Sticky keys, caps word, repeat, the locks and mod-morph are core: always in. */
export type BehaviorFamily =
    | 'tapHold'
    | 'combos'
    | 'macros'
    | 'sequences'
    | 'unicode'
    | 'conditionals'
    | 'keyOverrides'

/** Each family's GET_LIMITS bit, in bit order. */
export const BEHAVIOR_FAMILY_BIT: Readonly<Record<BehaviorFamily, number>> = {
    tapHold: Feature.TAP_HOLD,
    combos: Feature.COMBOS,
    macros: Feature.MACROS,
    sequences: Feature.SEQUENCES,
    unicode: Feature.UNICODE,
    conditionals: Feature.CONDITIONALS,
    keyOverrides: Feature.KEY_OVERRIDES,
}

export const BEHAVIOR_FAMILIES = Object.keys(BEHAVIOR_FAMILY_BIT) as BehaviorFamily[]

/** Which behavior families the image has built in. */
export type BehaviorFamilies = Readonly<Record<BehaviorFamily, boolean>>

/** The families a feature bitmask advertises, or null when bit 13 is clear —
 *  firmware from before family advertisement, which has every family. */
export function familiesFromBitmask(featureBitmask: number): BehaviorFamilies | null {
    if ((featureBitmask & Feature.BEHAVIOR_FAMILIES) === 0) return null
    const out = {} as Record<BehaviorFamily, boolean>
    for (const f of BEHAVIOR_FAMILIES) out[f] = (featureBitmask & BEHAVIOR_FAMILY_BIT[f]) !== 0
    return out
}

/** Whether the device has `family` built in. True when the device says nothing
 *  (no GET_LIMITS, or families null: firmware that predates the knobs). */
export function hasFamily(
    limits: { families: BehaviorFamilies | null } | undefined,
    family: BehaviorFamily,
): boolean {
    return limits?.families?.[family] ?? true
}

const FAMILY_BITS_MASK = BEHAVIOR_FAMILIES.reduce((m, f) => m | BEHAVIOR_FAMILY_BIT[f], 0)

/** Whether a device's feature bitmask covers feature bit(s) `bits`. Family bits
 *  count as present on firmware without BEHAVIOR_FAMILIES (it has them all). */
export function bitmaskHas(featureBitmask: number, bits: number): boolean {
    return (bits & ~effectiveFeatureBitmask(featureBitmask)) === 0
}

/** `featureBitmask` with the family bits filled in for firmware that predates
 *  family advertisement, so a plain `&` answers family questions correctly. */
export function effectiveFeatureBitmask(featureBitmask: number): number {
    if ((featureBitmask & Feature.BEHAVIOR_FAMILIES) !== 0) return featureBitmask
    return featureBitmask | FAMILY_BITS_MASK
}

export interface Limits {
    maxUnsealedChunk: number
    maxSealedChunk: number // universal-sealed; legacy 0xE1 path uses 32
    transportFrameCap: number
    blobAlign: number
    maxConfigBytes: number
    maxOutstandingRequests: number
    supportsFragmentation: boolean
    featureBitmask: number // §7.4.1; 0 when absent (pre-Phase-2 firmware)
    /** The behavior families built in; null = firmware that predates family
     *  advertisement (bit 13 clear), which has every family. See hasFamily. */
    families: BehaviorFamilies | null
}

export function parseLimits(d: Uint8Array): Limits {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    // Append-only u32 tail; older firmware omits it (12-byte payload) → 0.
    const featureBitmask = d.byteLength >= 16 ? dv.getUint32(12, true) : 0
    return {
        maxUnsealedChunk: dv.getUint16(0, true),
        maxSealedChunk: dv.getUint16(2, true),
        transportFrameCap: dv.getUint16(4, true),
        blobAlign: dv.getUint16(6, true),
        maxConfigBytes: dv.getUint16(8, true),
        maxOutstandingRequests: d[10],
        supportsFragmentation: d[11] !== 0,
        featureBitmask,
        families: familiesFromBitmask(featureBitmask),
    }
}

/** enum remappr_link_profile_knob (fw include/remappr/link_profile.h) — the
 *  knob-id order of a GET_LINK_LIMITS reply. Append-only. */
export const LinkProfileKnob = {
    usartBaud: 0,
    tElectMs: 1,
    electHeartbeatMs: 2,
    electMissLimit: 3,
    candidacyStableMs: 4,
    demotionDelayMs: 5,
    handoverMinIntervalMs: 6,
    powerTier: 7,
    bleHostMode: 8,
} as const

/** Each knob's inclusive range, as the firmware checks it at COMMIT
 *  (lib/config_blob/link_profile.c knob_limits). */
export const LINK_KNOB_RANGE: Record<keyof typeof LinkProfileKnob, readonly [number, number]> = {
    usartBaud: [115200, 2000000],
    tElectMs: [20, 1000],
    electHeartbeatMs: [40, 1000],
    electMissLimit: [1, 16],
    candidacyStableMs: [40, 5000],
    demotionDelayMs: [100, 10000],
    handoverMinIntervalMs: [100, 20000],
    powerTier: [0, 1],
    bleHostMode: [0, 1],
}

/** Word values of the enum knobs (enum remappr_power_tier, remappr_ble_host_mode). */
export const LINK_KNOB_WORDS: Partial<Record<keyof typeof LinkProfileKnob, readonly string[]>> = {
    powerTier: ['any', 'wired'],
    bleHostMode: ['battery', 'fast'],
}

// The DTO itself is firmware-neutral (see ../configEditing); only the wire
// parse below is Remappr-specific. Re-exported so existing protocol importers
// keep working.
export type { LinkLimitKnob }

/**
 * §8 (N6) GET_LINK_LIMITS: the firmware-owned link-profile knob ranges, so a
 * profile UI never offers an out-of-range value. Wire: [u8 count] then
 * count × { u32 min, u32 max } LE in knob-id order.
 */
export function parseLinkLimits(d: Uint8Array): LinkLimitKnob[] {
    if (d.byteLength < 1) throw new Error('link-limits reply empty')
    const count = d[0]
    const need = 1 + count * 8
    if (d.byteLength < need)
        throw new Error(
            `link-limits reply too short (${d.byteLength} B, need ${need})`,
        )
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const out: LinkLimitKnob[] = []
    for (let i = 0; i < count; i++) {
        out.push({
            knob: i,
            min: dv.getUint32(1 + i * 8, true),
            max: dv.getUint32(1 + i * 8 + 4, true),
        })
    }
    return out
}

/** Functions (firmware include/remappr/function.h, universal device model
 *  §2.3): the host interfaces an image built, GET_PERSONALITY_MAP's u32 tail
 *  after `hw_caps` (§3.4). A wire ABI: append only. */
export const Fn = {
    KBD: 1 << 0, // boot + NKRO keyboard
    CONSUMER: 1 << 1, // consumer control (media keys)
    SYSCTRL: 1 << 2, // system control (power, sleep)
    POINTER: 1 << 3, // mouse
    GAMEPAD: 1 << 4, // gamepad / joystick
} as const

export interface PersonalityMap {
    role: number
    personality: number
    protoMajor: number
    namespaces: { namespace: number; verbMask: number }[]
    hwCaps: number
    /** The functions the image built; undefined on firmware from before the
     *  tail (it ends at `hw_caps`). */
    functionBits?: number
    /** The node's cluster id (§5.1), 0n when it is in no cluster; undefined on
     *  firmware from before the tail. */
    clusterId?: bigint
    /** The node's stable 64-bit UID (§9.4) as the firmware sends it (u64 LE),
     *  empty when the chip has no id; undefined on firmware from before the
     *  tail. The app's device key. */
    uid?: Uint8Array
}

export function parsePersonalityMap(d: Uint8Array): PersonalityMap {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const nsCount = d[3]
    const namespaces: { namespace: number; verbMask: number }[] = []
    let off = 4
    for (let i = 0; i < nsCount; i++) {
        namespaces.push({
            namespace: d[off],
            verbMask: dv.getUint16(off + 1, true),
        })
        off += 3
    }
    const hasFunctions = d.byteLength >= off + 8
    // u64 cluster_id, u8 uid_len, uid[uid_len] after function_bits (§3.4).
    const idAt = off + 8
    const uidLen = d.byteLength >= idAt + 9 ? d[idAt + 8] : -1
    const hasIdentity = uidLen >= 0 && d.byteLength >= idAt + 9 + uidLen
    return {
        role: d[0],
        personality: d[1],
        protoMajor: d[2],
        namespaces,
        hwCaps: dv.getUint32(off, true),
        ...(hasFunctions ? { functionBits: dv.getUint32(off + 4, true) } : {}),
        ...(hasIdentity
            ? {
                  clusterId: dv.getBigUint64(idAt, true),
                  uid: d.slice(idAt + 9, idAt + 9 + uidLen),
              }
            : {}),
    }
}

/* ── GET_MANIFEST (COMMON 0x05) ─────────────────────────────────────────── */

/** Manifest verb flags: the verb must be sealed when auth is on / mutates. */
export const ManifestFlag = {
    SEAL: 0x01,
    MUT: 0x02,
} as const

const MANIFEST_NS_DESC = 1
const MANIFEST_LIMITS = 2

export interface ManifestVerb {
    verb: number
    flags: number
    minArg: number
}

export interface ManifestNamespace {
    namespace: number
    nsVersion: number
    verbs: ManifestVerb[]
}

export interface Manifest {
    namespaces: ManifestNamespace[]
    limits?: Limits
}

function parseNsDesc(v: Uint8Array): ManifestNamespace {
    if (v.length < 4) throw new Error(`manifest namespace record too short (${v.length} B)`)
    const dv = new DataView(v.buffer, v.byteOffset, v.byteLength)
    const count = dv.getUint16(2, true)
    if (v.length < 4 + count * 4)
        throw new Error(`manifest namespace 0x${v[0].toString(16)} lists ${count} verbs in ${v.length} B`)
    const verbs: ManifestVerb[] = []
    for (let i = 0, off = 4; i < count; i++, off += 4) {
        verbs.push({ verb: v[off], flags: v[off + 1], minArg: dv.getUint16(off + 2, true) })
    }
    return { namespace: v[0], nsVersion: v[1], verbs }
}

/** GET_MANIFEST reply: a TLV list `{u16 type, u16 len, value}` of one
 *  namespace record per served namespace, then the GET_LIMITS bytes. Unknown
 *  TLV types are skipped. */
export function parseManifest(d: Uint8Array): Manifest {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const out: Manifest = { namespaces: [] }
    let off = 0
    while (off + 4 <= d.length) {
        const type = dv.getUint16(off, true)
        const len = dv.getUint16(off + 2, true)
        const value = d.subarray(off + 4, off + 4 + len)
        if (value.length < len) throw new Error('manifest TLV runs past the reply')
        if (type === MANIFEST_NS_DESC) out.namespaces.push(parseNsDesc(value))
        if (type === MANIFEST_LIMITS) out.limits = parseLimits(value)
        off += 4 + len
    }
    if (off !== d.length) throw new Error('manifest ends inside a TLV header')
    return out
}

/** The highest ns_version of each namespace whose layouts this client
 *  decodes. A device that reports a newer one changed the layout: the client
 *  must not parse it with the old reader. */
export const KNOWN_NS_VERSION: Readonly<Record<number, number>> = {
    [Namespace.COMMON]: 1,
    [Namespace.KEYBOARD]: 1,
    [Namespace.MOUSE]: 1,
    [Namespace.JOYSTICK]: 0, // provisional on the firmware too
    [Namespace.LIGHTING]: 1,
    [Namespace.PROFILES]: 1,
    [Namespace.INPUT]: 1,
    [Namespace.SENSOR]: 1,
    [Namespace.HOST]: 1,
    [Namespace.CLUSTER]: 1,
}

/* ── CLUSTER namespace (0x0C) ───────────────────────────────────────────── */

/** enum remappr_cluster_verb (cluster_ns.h). SET_ID, SET_SIDE and SPLIT are
 *  sealed; MERGE and RELAY come with the relay (firmware D3 part 4). */
export const ClusterVerb = {
    GET_INFO: 0x01,
    GET_MEMBERS: 0x02,
    SET_ID: 0x03,
    SET_SIDE: 0x04,
    SPLIT: 0x05,
    /** 0x06 MERGE is reserved: the app merges by sending SET_ID to each
     *  member, sealed with its session (firmware ruling 2026-11-19). */
    /** Carry a whole frame to another member (§7.3); answers later. */
    RELAY: 0x07,
    /** One member's capture → arrival latency histogram (§11.1). */
    GET_LATENCY: 0x08,
    /** Sealed: pair the two halves of an ESB peer link for `u8 seconds`
     *  (0 ends it); only an image with the peer link lists it (§8.4). */
    PEER_PAIR: 0x09,
    /** Sealed, no args: the coordinator makes a new cluster key (epoch + 1)
     *  and sends it to the members left. The app sends it after the user
     *  removes a member. Listed only when the image makes its own key
     *  (CLUSTER_KEY_DEVICE); ERR_STATE off the coordinator (F7-Q7). */
    REKEY: 0x0a,
    /** Sealed, `u16 short_id` LE: the coordinator drops a member from its
     *  roster; CLUSTER_FORGET_PEER (0xFFFF) names the peer link's member,
     *  linked or not. Listed only when the image has a peer link. ERR_STATE =
     *  not the coordinator, or a wired / multi-hop member still online (the
     *  app says to disconnect it first); ERR_ARG = no such member. */
    FORGET: 0x0b,
} as const

/** FORGET's short_id for "the peer link's member, linked or not" (F-g2). */
export const CLUSTER_FORGET_PEER = 0xffff

/** Member link in GET_MEMBERS / GET_LATENCY (REMAPPR_CLUSTER_LINK_*,
 *  cluster_ns.h): how the answering node reaches the member. */
export const ClusterLink = {
    SELF: 0,
    NODE_BUS: 1,
    /** An ESB peer port of the answering node (§8.4). */
    ESB_PEER: 2,
    /** A BLE peer port of the answering node (§8.5). */
    BLE_PEER: 3,
} as const

/** What the app shows before a BLE peer pairing (§8.5, ruling Q4): the link is
 *  opt-in, and pairing is the opt-in. */
export const BLE_PEER_LATENCY_NOTE = '≥ 7.5 ms, not for gaming'


/** PEER_PAIR arg: `u8 seconds`, 0 ends the pairing. */
export function buildClusterPeerPairArg(seconds: number): Uint8Array {
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > 255)
        throw new Error(`peer pairing seconds ${seconds} out of 0..255`)
    return Uint8Array.from([seconds])
}

/** GET_LATENCY flags: zero the counts after the read. */
export const CLUSTER_LATENCY_FLAG_CLEAR = 0x01

/** GET_LATENCY arg: `u16 short_id, u8 flags`. */
export function buildClusterLatencyArg(shortId: number, clear = false): Uint8Array {
    return Uint8Array.from([shortId & 0xff, shortId >> 8, clear ? CLUSTER_LATENCY_FLAG_CLEAR : 0])
}

/** One latency bucket: latencies below `belowUs` (null: the open top bucket). */
export interface LatencyBucket {
    belowUs: number | null
    count: number
}

export interface ClusterLatency {
    shortId: number
    /** ClusterLink. */
    link: number
    buckets: LatencyBucket[]
}

/** A GET_LATENCY reply: `u8 version, u16 short_id, u8 link, u8 n, u8 first_log2,
 *  n × u16 counts`; bucket k counts below 2^(first_log2 + k) µs, the last one
 *  everything above. */
export function parseClusterLatency(d: Uint8Array): ClusterLatency {
    if (d.length < 6) throw new Error('cluster latency reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const n = d[4]
    const first = d[5]
    if (d.length < 6 + 2 * n) throw new Error('cluster latency reply truncated')
    const buckets: LatencyBucket[] = []
    for (let k = 0; k < n; k++) {
        buckets.push({
            belowUs: k < n - 1 ? 2 ** (first + k) : null,
            count: dv.getUint16(6 + 2 * k, true),
        })
    }
    return { shortId: dv.getUint16(1, true), link: d[3], buckets }
}

/** The bucket bound holding the `pct` percentile, as the firmware computes it:
 *  0 when empty, null when it falls in the open top bucket. */
export function latencyPercentileUs(buckets: LatencyBucket[], pct: number): number | null {
    const total = buckets.reduce((s, b) => s + b.count, 0)
    if (total === 0) return 0
    const want = Math.ceil((total * pct) / 100)
    let seen = 0
    for (const b of buckets) {
        seen += b.count
        if (seen >= want) return b.belowUs
    }
    return null
}

/** What nesting a frame in CLUSTER.RELAY costs (firmware cluster_ns.h, §7.4):
 *  tag + UCH + request header in, + response header back. Take it off the
 *  member's GET_LIMITS chunk sizes for a relayed member (ruling 2026-11-19). */
export const CLUSTER_RELAY_REQ_OVERHEAD = 13
export const CLUSTER_RELAY_RESP_OVERHEAD = 15
/** The largest member frame one relay carries (a 64-byte report). */
export const CLUSTER_RELAY_FRAME_MAX = 64 - CLUSTER_RELAY_REQ_OVERHEAD

/** A CLUSTER.RELAY request: `memberFrame` (a whole 0xE2 frame whose UCH
 *  target_node is the member's cluster short-id) nested for the node the app
 *  is attached to (`targetNode`: 0, or its dongle pipe short-id). Reads only in
 *  plaintext; a member takes writes only sealed with its own session (Q13). */
export function buildClusterRelay(
    requestId: number,
    seq: number,
    memberFrame: Uint8Array,
    targetNode = 0,
): Uint8Array {
    if (memberFrame.length > CLUSTER_RELAY_FRAME_MAX)
        throw new Error(`member frame ${memberFrame.length} B too big to relay (max ${CLUSTER_RELAY_FRAME_MAX})`)
    return buildUniversal(
        Namespace.CLUSTER,
        requestId,
        buildRequest(ClusterVerb.RELAY, seq, memberFrame),
        targetNode,
    )
}

/** One member reply frame out of a (reassembled) CLUSTER.RELAY reply's data.
 *  A fragmented member reply arrives as several relay replies: feed each
 *  frame to the usual FRAG reassembly, keyed on the member request id. */
export function unwrapClusterRelay(data: Uint8Array, memberRequestId: number): Uint8Array {
    if (data.length < 1 + UCH_LEN || data[0] !== UNIVERSAL_TAG)
        throw new Error('relay reply carries no member frame')
    const uch = parseUch(data, 1)
    if (uch.requestId !== memberRequestId) throw new Error('relay reply for another member request')
    return data
}

/** Where a cluster id came from (enum remappr_cluster_id_source). */
export const ClusterIdSource = { NONE: 0, MINTED: 1, BUILD: 2, APP: 3 } as const
/** Side values: a member index (0 = left, 1 = right); 0xff = unknown. */
export const ClusterSide = { LEFT: 0, RIGHT: 1, NONE: 0xff } as const
/** Where a member's side came from (§5.2); a higher source outranks a lower one. */
export const ClusterSideSource = { NONE: 0, INFERRED: 1, STORED: 2, STRAP: 3 } as const
/** NS_CLUSTER event ids (SUBSCRIBE_EVENTS class bit 1). */
export const ClusterEvent = {
    MEMBER_JOINED: 0x01,
    MEMBER_LEFT: 0x02,
    COORDINATOR_CHANGED: 0x03,
    /** §5.5: this member kept its own config instead of the coordinator's. */
    CONFIG_REFUSED: 0x04,
} as const
/** Why a member kept its own config (CONFIG_REFUSED reason byte, §5.5 / §5.9). */
export const ClusterRefuse = {
    DEVICE: 0x01,
    TABLE: 0x02,
    SIZE: 0x03,
    MAJOR: 0x04,
    STORE: 0x05,
} as const
/** The SUBSCRIBE_EVENTS class bit for NS_CLUSTER events. */
export const EVT_CLASS_CLUSTER = 1 << 1
/** GET_MEMBERS: at most this many records per page (fits the 48-byte chunk). */
export const CLUSTER_MEMBERS_PER_PAGE = 2
const CLUSTER_INFO_LEN = 17
const CLUSTER_MEMBER_LEN = 23

export interface ClusterInfo {
    /** 0n: in no cluster. */
    id: bigint
    idSource: number
    /** true: coordinated (a cluster link is up); false: alone. */
    coordinated: boolean
    /** true: mode A (physical positions); false: mode B (resolved HID). */
    physical: boolean
    coordinator: number
    memberCount: number
    myShortId: number
    mySide: number
    /** The id is a locked build id: SET_ID and SPLIT are refused. */
    locked: boolean
    /** A member runs alone because of its firmware version. */
    skew: boolean
    /** §5.2: another half claims the same side and keeps it, so this half runs
     *  mySide (the complement, or NONE past two sides) instead of its claim. */
    sideConflict: boolean
    /** §8.5: this image's peer link is BLE, so pairing the halves adds at least
     *  7.5 ms (BLE_PEER_LATENCY_NOTE); false from firmware before the flag. */
    blePeer: boolean
    /** This node holds a cluster key (F7). */
    keyHeld: boolean
    /** The app makes the key (CLUSTER_KEY_APP): it writes one to the coordinator. */
    keyApp: boolean
    /** This node is the cluster's coordinator now. */
    isCoordinator: boolean
    /** Where the claimed side came from (ClusterSideSource); undefined from
     *  firmware before D7. */
    mySideSource?: number
}

export function parseClusterInfo(d: Uint8Array): ClusterInfo {
    if (d.length < CLUSTER_INFO_LEN) throw new Error(`cluster info is ${d.length} B, needs ${CLUSTER_INFO_LEN}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        id: dv.getBigUint64(0, true),
        idSource: d[8],
        coordinated: d[9] === 0,
        physical: d[10] !== 0,
        coordinator: dv.getUint16(11, true),
        memberCount: d[13],
        myShortId: d[14],
        mySide: d[15],
        locked: (d[16] & 0x01) !== 0,
        skew: (d[16] & 0x02) !== 0,
        sideConflict: (d[16] & 0x04) !== 0,
        blePeer: (d[16] & 0x08) !== 0,
        keyHeld: (d[16] & 0x10) !== 0,
        keyApp: (d[16] & 0x20) !== 0,
        isCoordinator: (d[16] & 0x40) !== 0,
        mySideSource: d.length > CLUSTER_INFO_LEN ? d[CLUSTER_INFO_LEN] : undefined,
    }
}

export interface ClusterMember {
    shortId: number
    /** The member's 64-bit UID as the firmware sends it (u64 LE). */
    uid: Uint8Array
    side: number
    functionBits: number
    /** ClusterLink: 0 the answering node itself, 1 over the node bus,
     *  2 over an ESB peer port, 3 over a BLE peer port. */
    link: number
    role: number
    /** 0..100, or null when unknown. */
    battery: number | null
    fw: [number, number, number]
    /** Its first position in the cluster keymap; null until placed. */
    positionBase: number | null
}

/** One GET_MEMBERS page: `u8 total, u8 count, count × 23-byte record`. Page
 *  with `start` until `start + count == total`. */
export function parseClusterMembers(d: Uint8Array): { total: number; members: ClusterMember[] } {
    if (d.length < 2) throw new Error('cluster members page too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const count = d[1]
    if (d.length < 2 + count * CLUSTER_MEMBER_LEN) throw new Error('cluster members page truncated')
    const members: ClusterMember[] = []
    for (let i = 0; i < count; i++) {
        const o = 2 + i * CLUSTER_MEMBER_LEN
        const soc = d[o + 17]
        const base = dv.getUint16(o + 21, true)
        members.push({
            shortId: dv.getUint16(o, true),
            uid: d.slice(o + 2, o + 10),
            side: d[o + 10],
            functionBits: dv.getUint32(o + 11, true),
            link: d[o + 15],
            role: d[o + 16],
            battery: soc === 0xff ? null : soc,
            fw: [d[o + 18], d[o + 19], d[o + 20]],
            positionBase: base === 0xffff ? null : base,
        })
    }
    return { total: d[0], members }
}

/** SET_ID arg: u64 LE; 0n clears the id. */
export function buildClusterSetIdArg(id: bigint): Uint8Array {
    const out = new Uint8Array(8)
    new DataView(out.buffer).setBigUint64(0, id, true)
    return out
}

/** SET_SIDE arg for the node it is sent to (short_id 0 = itself; another
 *  member is reached through CLUSTER.RELAY, firmware D3 part 4). */
export function buildClusterSetSideArg(side: number): Uint8Array {
    if (!Number.isInteger(side) || side < 0 || side > 0xff) throw new Error(`side ${side} out of range`)
    return Uint8Array.of(0, 0, side)
}

/** SPLIT arg for the node it is sent to. The device refuses (ERR_STATE) while
 *  it is wired to its cluster. */
export function buildClusterSplitArg(): Uint8Array {
    return Uint8Array.of(0, 0)
}

/** An NS_CLUSTER event payload: `u16 short_id, u8 uid_len, uid[]`. */
export function parseClusterEvent(d: Uint8Array): { shortId: number; uid: Uint8Array } {
    if (d.length < 3 || d.length < 3 + d[2]) throw new Error('cluster event truncated')
    return { shortId: d[0] | (d[1] << 8), uid: d.slice(3, 3 + d[2]) }
}

/** A CONFIG_REFUSED event payload: `u16 short_id, u8 9, u32 version, u32 crc,
 *  u8 reason` (ClusterRefuse). */
export function parseClusterConfigRefused(d: Uint8Array): {
    shortId: number
    version: number
    crc: number
    reason: number
} {
    if (d.length < 12 || d[2] < 9) throw new Error('config-refused event truncated')
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        shortId: v.getUint16(0, true),
        version: v.getUint32(3, true),
        crc: v.getUint32(7, true),
        reason: d[11],
    }
}

/** GET_CONFIG_METADATA reply: a 20-byte RMBC header of the selected slot. */
export interface ConfigMetadata {
    magic: number
    schemaVersion: number
    minReaderVersion: number
    configVersion: number
    bodyLen: number
    crc32: number
}

export function parseConfigMetadata(d: Uint8Array): ConfigMetadata {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        magic: dv.getUint32(0, true),
        schemaVersion: dv.getUint16(4, true),
        minReaderVersion: dv.getUint16(6, true),
        configVersion: dv.getUint32(8, true),
        bodyLen: dv.getUint32(12, true),
        crc32: dv.getUint32(16, true),
    }
}

export interface KeymapBounds {
    maxLayers: number
    activeLayers: number
    numPositions: number
}

export function parseKeymapBounds(d: Uint8Array): KeymapBounds {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        maxLayers: d[0],
        activeLayers: d[1],
        numPositions: dv.getUint16(2, true),
    }
}

/** One physical key position from GET_KEY_LAYOUT — all coords in 1/100 units. */
export interface KeyLayoutPos {
    keycode: number
    x: number
    y: number
    w: number
    h: number
    rot: number
    rotx: number
    roty: number
}

export interface KeyLayoutChunk {
    total: number
    start: number
    count: number
    positions: KeyLayoutPos[]
}

export function parseKeyLayoutChunk(d: Uint8Array): KeyLayoutChunk {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const total = dv.getUint16(0, true)
    const start = dv.getUint16(2, true)
    const count = d[4]
    // A relayed §9.2 FRAG chain that lost one middle fragment reassembles a body
    // short by that fragment — the transport concatenates chunks by arrival order
    // with no per-fragment sequence, so a gap is invisible there. Reject the short
    // chunk explicitly (its header still declares the full `count`) so the caller
    // retries the read, instead of reading past the buffer for a cryptic DataView
    // RangeError. Mirrors control_cli cmd_get_layout's `len(body) < count*16` guard.
    if (d.length < 5 + count * 16) {
        throw new Error(
            `layout chunk truncated: ${d.length - 5} B for ${count} entries`,
        )
    }
    const positions: KeyLayoutPos[] = []
    let off = 5
    for (let i = 0; i < count; i++) {
        positions.push({
            keycode: dv.getUint16(off, true),
            x: dv.getUint16(off + 2, true),
            y: dv.getUint16(off + 4, true),
            w: dv.getUint16(off + 6, true),
            h: dv.getUint16(off + 8, true),
            rot: dv.getUint16(off + 10, true),
            rotx: dv.getUint16(off + 12, true),
            roty: dv.getUint16(off + 14, true),
        })
        off += 16
    }
    return { total, start, count, positions }
}

/** GET_BEHAVIORS entry flags (firmware include/remappr/behavior_info.h). */
export const BehaviorFlag = {
    /** The image builds it. */
    BUILT: 1 << 0,
    /** The active keymap binds it. */
    USED: 1 << 1,
    /** A host output it needs is missing (see `missing`). */
    OUTPUT_MISSING: 1 << 2,
} as const

/** Host outputs a behavior may need, by bit (REMAPPR_BEHAVIOR_OUT_*). */
export const BEHAVIOR_OUTPUT_NAMES = [
    'keyboard',
    'consumer',
    'pointer',
    'lighting',
    'sysctrl',
] as const

/** One GET_BEHAVIORS entry: a behavior the image builds, or one the active
 *  keymap binds that the image lacks (then `built` is false and its keys do
 *  nothing). */
export interface BehaviorEntry {
    /** Frozen behavior ID (firmware behaviors/ids.lock). */
    id: number
    built: boolean
    used: boolean
    /** Outputs the behavior needs that the device does not have; a push that
     *  binds it is refused. */
    missing: (typeof BEHAVIOR_OUTPUT_NAMES)[number][]
    /** Keymap token without `&`; empty for a behavior the image lacks or when
     *  the image leaves names out. */
    name: string
}

export interface BehaviorPage {
    total: number
    start: number
    count: number
    /** Keys bound to a behavior the device lacks (saturating u16). */
    inertCells: number
    entries: BehaviorEntry[]
}

const BEHAVIOR_PAGE_HDR = 5
const BEHAVIOR_ENTRY_HDR = 4

/** Build the KEYBOARD.GET_BEHAVIORS arg (u8 first entry). */
export function buildBehaviorsArg(start: number): Uint8Array {
    return Uint8Array.of(start & 0xff)
}

/** Parse one GET_BEHAVIORS page. Re-issue with start += count until
 *  start >= total. */
export function parseBehaviorPage(d: Uint8Array): BehaviorPage {
    if (d.length < BEHAVIOR_PAGE_HDR) throw new Error('behavior page too short')
    const count = d[2]
    const entries: BehaviorEntry[] = []
    let off = BEHAVIOR_PAGE_HDR
    for (let i = 0; i < count; i++) {
        if (off + BEHAVIOR_ENTRY_HDR > d.length)
            throw new Error(`behavior page truncated at entry ${i}`)
        const nameLen = d[off + 3]
        if (off + BEHAVIOR_ENTRY_HDR + nameLen > d.length)
            throw new Error(`behavior page truncated at entry ${i}`)
        const flags = d[off + 1]
        const missing = d[off + 2]
        entries.push({
            id: d[off],
            built: (flags & BehaviorFlag.BUILT) !== 0,
            used: (flags & BehaviorFlag.USED) !== 0,
            missing: BEHAVIOR_OUTPUT_NAMES.filter((_, b) => (missing & (1 << b)) !== 0),
            name: new TextDecoder().decode(
                d.subarray(off + BEHAVIOR_ENTRY_HDR, off + BEHAVIOR_ENTRY_HDR + nameLen),
            ),
        })
        off += BEHAVIOR_ENTRY_HDR + nameLen
    }
    return { total: d[0], start: d[1], count, inertCells: d[3] | (d[4] << 8), entries }
}

/* ── KEYBOARD.GET_TABLE_LIMITS (0x47) ──────────────────────────────────── */

/** Unit of a table limit. */
export const LimitUnit = { COUNT: 0, BYTES: 1, DEPTH: 2 } as const
/** What a limit bounds: a shared pool, one item, or a cross-field constraint. */
export const LimitKind = { POOL: 0, PER_ITEM: 1, CONSTRAINT: 2 } as const
/** Resource IDs inside one table (table 0 is the global scope). */
export const LimitResource = {
    /** The table's primary capacity (entries). */
    PRIMARY: 0,
    /** Children across all entries (macro steps, combo positions, leader usages,
     *  conditional ifs, trigger positions). */
    AGGREGATE: 1,
    /** Children one entry may hold. */
    PER_ITEM: 2,
    DEPTH: 3,
    RECORDING_SLOTS: 4,
    RECORDING_LENGTH: 5,
    LAYER_STACK: 6,
    /** Highest table format version the image decodes. */
    FORMAT_VERSION: 7,
} as const

/** Scope ID of limits that span tables. */
export const LIMIT_GLOBAL_TABLE = 0

export interface TableLimitRecord {
    /** Blob table ID (REMAPPR_TBL_*); 0 = global. */
    table: number
    /** A {@link LimitResource}; ids above 7 are documented by the firmware. */
    resource: number
    unit: (typeof LimitUnit)[keyof typeof LimitUnit]
    kind: (typeof LimitKind)[keyof typeof LimitKind]
    max: number
}

export interface TableLimitsPage {
    version: number
    /** Records on the device, counting ones this client skips. */
    total: number
    start: number
    /** Records in this page, counting skipped ones. */
    count: number
    records: TableLimitRecord[]
    /** Records in this page with a unit or kind this client does not know. */
    skipped: number
}

/** The GET_TABLE_LIMITS schema version this client reads. */
export const TABLE_LIMITS_VERSION = 1
const TABLE_LIMITS_HDR = 7
const TABLE_LIMITS_REC_BODY = 8 // table, resource, unit, kind, u32 max

/** Build the GET_TABLE_LIMITS arg (u16 start record). */
export function buildTableLimitsArg(start: number): Uint8Array {
    return Uint8Array.of(start & 0xff, (start >> 8) & 0xff)
}

/** Parse one GET_TABLE_LIMITS page: `u8 version | u16 total | u16 start | u16
 *  count`, then count records `u8 length(=8) | u8 table | u8 resource | u8 unit
 *  | u8 kind | u32 max`. A longer record is skipped by its length; one with an
 *  unknown unit or kind is counted but not returned. A short, truncated or
 *  inconsistent page throws. */
export function parseTableLimitsPage(d: Uint8Array): TableLimitsPage {
    if (d.length < TABLE_LIMITS_HDR) throw new Error('table limits page too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const version = d[0]
    if (version !== TABLE_LIMITS_VERSION) throw new Error(`table limits version ${version}`)
    const total = dv.getUint16(1, true)
    const start = dv.getUint16(3, true)
    const count = dv.getUint16(5, true)
    if (start + count > total) throw new Error('table limits page runs past its total')
    const records: TableLimitRecord[] = []
    let skipped = 0
    let off = TABLE_LIMITS_HDR
    for (let i = 0; i < count; i++) {
        if (off >= d.length) throw new Error(`table limits page truncated at record ${i}`)
        const len = d[off]
        if (len < TABLE_LIMITS_REC_BODY) throw new Error(`table limits record ${i} is ${len} B`)
        if (off + 1 + len > d.length) throw new Error(`table limits page truncated at record ${i}`)
        const unit = d[off + 3]
        const kind = d[off + 4]
        if (unit > LimitUnit.DEPTH || kind > LimitKind.CONSTRAINT) {
            skipped++
        } else {
            records.push({
                table: d[off + 1],
                resource: d[off + 2],
                unit: unit as TableLimitRecord['unit'],
                kind: kind as TableLimitRecord['kind'],
                max: dv.getUint32(off + 5, true),
            })
        }
        off += 1 + len
    }
    if (off !== d.length) throw new Error('table limits page has trailing bytes')
    return { version, total, start, count, records, skipped }
}

/** Table ID of the opaque definition directory (stable ID, kind, order and
 *  record reference of reusable definitions). The firmware keeps its bytes
 *  verbatim; only the client codec reads it. */
export const LIMIT_DEFINITION_DIRECTORY_TABLE = 34

/* ── KEYBOARD.GET_OP_SUPPORT (0x48) ────────────────────────────────────── */

/** GET_OP_SUPPORT domain IDs; ids above 1 are reserved and skipped. */
export const OpDomain = { PERIPHERAL: 1 } as const

/** enum remappr_peripheral_kind in firmware order: the op of the PERIPHERAL
 *  domain, and the `tap` field of the `&peripheral` behavior and its aliases. */
export const PERIPHERAL_KINDS = [
    'ENCODER',
    'DIPSWITCH',
    'HAPTIC',
    'AUDIO',
    'JOYSTICK',
    'MIDI',
    'STENO',
    'SEQUENCER',
    'WPM',
    'RAWHID',
] as const

export interface OpSupportRecord {
    domain: number
    op: number
    /** A driver in this build handles it. */
    available: boolean
    /** Bit0: the driver or service is not in this build. */
    missing: number
    /** Valid argument range (the encoding bounds on firmware v1). */
    argMin: number
    argMax: number
}

export interface OpSupportPage {
    version: number
    total: number
    start: number
    count: number
    records: OpSupportRecord[]
}

const OP_SUPPORT_REC_BODY = 8 // domain, op, flags, missing, u16 min, u16 max

/** Parse one GET_OP_SUPPORT page: the GET_TABLE_LIMITS header, then `u8
 *  length(=8) | u8 domain | u8 op | u8 flags | u8 missing | u16 arg_min | u16
 *  arg_max`. A record of an unknown domain is counted but not returned. */
export function parseOpSupportPage(d: Uint8Array): OpSupportPage {
    if (d.length < TABLE_LIMITS_HDR) throw new Error('op support page too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const version = d[0]
    if (version !== TABLE_LIMITS_VERSION) throw new Error(`op support version ${version}`)
    const total = dv.getUint16(1, true)
    const start = dv.getUint16(3, true)
    const count = dv.getUint16(5, true)
    if (start + count > total) throw new Error('op support page runs past its total')
    const records: OpSupportRecord[] = []
    let off = TABLE_LIMITS_HDR
    for (let i = 0; i < count; i++) {
        if (off >= d.length) throw new Error(`op support page truncated at record ${i}`)
        const len = d[off]
        if (len < OP_SUPPORT_REC_BODY) throw new Error(`op support record ${i} is ${len} B`)
        if (off + 1 + len > d.length) throw new Error(`op support page truncated at record ${i}`)
        if (d[off + 1] === OpDomain.PERIPHERAL) {
            records.push({
                domain: d[off + 1],
                op: d[off + 2],
                available: (d[off + 3] & 1) !== 0,
                missing: d[off + 4],
                argMin: dv.getUint16(off + 5, true),
                argMax: dv.getUint16(off + 7, true),
            })
        }
        off += 1 + len
    }
    if (off !== d.length) throw new Error('op support page has trailing bytes')
    return { version, total, start, count, records }
}

/** Build the `u32 offset | u16 want` arg for READ_CONFIG_CHUNK. */
export function buildReadChunkArg(offset: number, want: number): Uint8Array {
    const out = new Uint8Array(6)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, offset, true)
    dv.setUint16(4, want, true)
    return out
}

/* ── DONGLE namespace: node roster (§5.9) ───────────────────────────────── */
// pattern-check: skip — pure node-record DataView codec, data-only like the rest
// of protocol.ts (file header already declares no GoF pattern).

/** One DONGLE.LIST_NODES / GET_NODE_INFO record (§5.9). `deviceIdTail` is the
 *  last 6 bytes of the node's device id, hex-encoded for display / matching. */
export interface NodeRecord {
    shortId: number
    personality: number
    pipe: number
    /** Radio liveness (§15 failsafe): the node has been heard recently. True
     *  even before a crypto session resumes — show it, the app can reach it. */
    online: boolean
    bonded: boolean
    /** A crypto session is up AND the node is online, so the dongle can seal
     *  control toward it right now. Gate "open / control" on this, not `online`. */
    secured: boolean
    hopCount: number
    rssi: number // i8 dBm (signed)
    deviceIdTail: string // 6-byte hex
    /** Battery state-of-charge 0..100, or null when the node has not reported
     *  one (firmware sends 0xFF = unknown). */
    battery: number | null
    /** Its last battery report said charging (flags NODE_F_CHARGING). */
    charging: boolean
    /** The node holds a §5 MAIN election bit, so the dongle treats it as the
     *  master. A v2/legacy node carries no role and always reads false. */
    master: boolean
    /** Raw §5 election-role low byte (enum remappr_node_role); 0 = unknown. Kept
     *  alongside `master` for callers that want the exact role, not just the bit. */
    nodeRole: number
}

/** Wire size of one node record: u16 short_id, u8 personality, u8 pipe, u8 flags,
 *  u8 hop_count, i8 rssi, 6×u8 device_id_tail, u8 battery_soc (0xFF = unknown),
 *  u8 node_role (§5 election-role low byte, 0 = unknown). */
export const NODE_RECORD_LEN = 15

/** Flags-byte bit that marks the §5 master node (mirrors firmware
 *  REMAPPR_DONGLE_NODE_F_MASTER). */
const NODE_F_MASTER = 0x08
/** Flags-byte bit: the node's last battery report said charging (firmware
 *  REMAPPR_DONGLE_NODE_F_CHARGING; an older dongle never sets it). */
const NODE_F_CHARGING = 0x10

export function parseNodeRecord(d: Uint8Array, off = 0): NodeRecord {
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const flags = d[off + 4]
    let tail = ''
    for (let i = 0; i < 6; i++)
        tail += d[off + 7 + i].toString(16).padStart(2, '0')
    const batt = d[off + 13]
    return {
        shortId: dv.getUint16(off, true),
        personality: d[off + 2],
        pipe: d[off + 3],
        online: (flags & 0x01) !== 0,
        bonded: (flags & 0x02) !== 0,
        secured: (flags & 0x04) !== 0,
        hopCount: d[off + 5],
        rssi: (d[off + 6] << 24) >> 24, // sign-extend i8
        deviceIdTail: tail,
        battery: batt === 0xff ? null : batt,
        charging: (flags & NODE_F_CHARGING) !== 0,
        master: (flags & NODE_F_MASTER) !== 0,
        nodeRole: d[off + 14],
    }
}

/** Parse a packed LIST_NODES reply (concatenated 15-byte records). A trailing
 *  partial record (shorter than NODE_RECORD_LEN) is ignored. */
export function parseNodeList(d: Uint8Array): NodeRecord[] {
    const out: NodeRecord[] = []
    for (let off = 0; off + NODE_RECORD_LEN <= d.length; off += NODE_RECORD_LEN)
        out.push(parseNodeRecord(d, off))
    return out
}

// pattern-check: skip — plain wire decoder + typed record, same shape as
// parseNodeRecord/parseLimits above; no GoF abstraction.
/** One §16 hop-map slot from DONGLE.GET_LINK_STATS: the RF channel it dwells
 *  on and its packet-error window so far (counters reset each verdict). */
export interface ChannelStat {
    channel: number
    ok: number
    fail: number
    /** Failure % of the channel's last full window, or null before its first
     *  verdict (older firmware always reads 0). */
    lastFailPercent: number | null
}

/** DONGLE.GET_LINK_STATS reply: the live §16 channel map + PER window. */
export interface LinkStats {
    /** Active hop-map generation — bumps (mod 256) once per changed slot. */
    mapGeneration: number
    /** Replacement candidates outside the active map. */
    poolCount: number
    /** Samples per channel before a verdict. */
    window: number
    /** Failure percentage over which a channel counts as bad. */
    failPercent: number
    /** A CHANGE_CHANNELS roll-out is still moving slots. */
    changeInProgress: boolean
    channels: ChannelStat[]
}

const LINK_STATS_HDR = 8
const CHAN_REC = 6
const NO_VERDICT = 0xff
const LINK_F_PLAN = 0x01

export function parseLinkStats(d: Uint8Array): LinkStats {
    if (d.length < LINK_STATS_HDR) throw new Error('link-stats reply too short')
    if (d[0] !== 1) throw new Error(`unknown link-stats version ${d[0]}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const count = d[1]
    if (d.length < LINK_STATS_HDR + count * CHAN_REC)
        throw new Error('link-stats reply truncated')
    const channels: ChannelStat[] = []
    for (let i = 0; i < count; i++) {
        const off = LINK_STATS_HDR + i * CHAN_REC
        channels.push({
            channel: d[off],
            ok: dv.getUint16(off + 2, true),
            fail: dv.getUint16(off + 4, true),
            lastFailPercent: d[off + 1] === NO_VERDICT ? null : d[off + 1],
        })
    }
    return {
        mapGeneration: d[2],
        poolCount: d[3],
        window: dv.getUint16(4, true),
        failPercent: d[6],
        changeInProgress: (d[7] & LINK_F_PLAN) !== 0,
        channels,
    }
}

/** What DONGLE.CHANGE_CHANNELS is asked for: the failing channels replaced, or
 *  an explicit map. */
export type ChannelChangeRequest = { kind: 'bad' } | { kind: 'list'; channels: number[] }

/** DONGLE.CHANGE_CHANNELS reply: the map being rolled out. */
export interface ChannelChange {
    /** Slots that will change (0 = nothing to change, no roll-out). */
    planned: number
    /** Map generation once every slot moved. */
    mapGeneration: number
    channels: number[]
}

const CHCH_HDR = 4

export function buildChangeChannelsArg(req: ChannelChangeRequest): Uint8Array {
    if (req.kind === 'bad') return Uint8Array.of(0)
    return Uint8Array.of(1, req.channels.length, ...req.channels)
}

export function parseChannelChange(d: Uint8Array): ChannelChange {
    if (d.length < CHCH_HDR) throw new Error('change-channels reply too short')
    if (d[0] !== 1) throw new Error(`unknown change-channels version ${d[0]}`)
    const count = d[3]
    if (d.length < CHCH_HDR + count) throw new Error('change-channels reply truncated')
    return {
        planned: d[1],
        mapGeneration: d[2],
        channels: Array.from(d.subarray(CHCH_HDR, CHCH_HDR + count)),
    }
}

// pattern-check: skip — wire-format types + parsers mirroring firmware verbs,
// same idiom as the parseLinkStats block above; no GoF abstraction.

/** One raw pipe slot from DONGLE.GET_PIPE_TABLE (§5.9 0x09). Unlike a
 *  NodeRecord this includes unbonded/incomplete slots. */
export interface PipeEntry {
    pipe: number
    bonded: boolean
    /** Crypto session resumed (§15). */
    session: boolean
    /** Radio-live (failsafe alive). */
    online: boolean
    /** Short-id assigned (a bond mid-pair has none yet). */
    hasId: boolean
    /** §6.4 control lease held. */
    leased: boolean
    shortId: number
    deviceType: number
    nodeRole: number
    /** Control-lease owner: 0 = USB host, 1 = BLE host, null = none. */
    ctrlOwner: number | null
    hops: number
}

/** DONGLE.GET_PIPE_TABLE reply: every pipe plus the pairing-window state. */
export interface PipeTable {
    /** §17 pairing window open. */
    pairWindowOpen: boolean
    /** Pipe reserved for an in-flight pair, or null. */
    pairPipe: number | null
    pipes: PipeEntry[]
}

const PIPE_TABLE_HDR = 4
const PIPE_REC = 8

export function parsePipeTable(d: Uint8Array): PipeTable {
    if (d.length < PIPE_TABLE_HDR) throw new Error('pipe-table reply too short')
    if (d[0] !== 1) throw new Error(`unknown pipe-table version ${d[0]}`)
    const count = d[1]
    if (d.length < PIPE_TABLE_HDR + count * PIPE_REC)
        throw new Error('pipe-table reply truncated')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const pipes: PipeEntry[] = []
    for (let i = 0; i < count; i++) {
        const off = PIPE_TABLE_HDR + i * PIPE_REC
        const flags = d[off + 1]
        pipes.push({
            pipe: d[off],
            bonded: (flags & 0x01) !== 0,
            session: (flags & 0x02) !== 0,
            online: (flags & 0x04) !== 0,
            hasId: (flags & 0x08) !== 0,
            leased: (flags & 0x10) !== 0,
            shortId: dv.getUint16(off + 2, true),
            deviceType: d[off + 4],
            nodeRole: d[off + 5],
            ctrlOwner: d[off + 6] === 0xff ? null : d[off + 6],
            hops: d[off + 7],
        })
    }
    return {
        pairWindowOpen: d[2] !== 0,
        pairPipe: d[3] === 0 ? null : d[3],
        pipes,
    }
}

/** The relay outcomes a node counts (GET_ERROR_COUNTERS relay tail): what
 *  became of each control frame the dongle relayed to it, and of each reply.
 *  Wire order = the firmware's include/remappr/relay_stats.h enum. */
export const RELAY_STATS = [
    'rxOk', // opened, handed to the device
    'rxNotLinked', // arrived with no live session
    'rxReplay', // counter equals the last one (duplicate)
    'rxAuth', // failed its MIC
    'rxBad', // malformed
    'rxAbuse', // MIC failures hit the §17 limit: session torn down
    'rxEvtFull', // radio event queue full: a received frame dropped
    'rxQueueFull', // request queue full
    'txQueueFull', // reply never reached the radio thread
    'txStageFail', // link refused to stage a reply frame
    'txStaged', // reply frame sealed and staged
    'txAcked', // staged frame HW-ACKed by the dongle
    'txRetry', // unACKed frame sent again
    'txGaveUp', // retries spent: reply dropped
    'txSuperseded', // unACKed reply dropped by a newer request
    'txLinkLost', // unACKed reply dropped on leaving LINKED
] as const

export type RelayStats = Record<(typeof RELAY_STATS)[number], number>

/** COMMON.GET_ERROR_COUNTERS reply (§20): free-running error counters since
 *  boot. `radioValid` is false when the radio counters are unreadable on the
 *  build (no radio, or a split tier where they live on the coprocessor) —
 *  the counts then read 0. */
export interface ErrorCounters {
    radioValid: boolean
    /** AEAD MIC failures on the radio session. */
    micFail: number
    /** On-link unACKed uplinks (§16 CHAN_FAIL). */
    txChanFail: number
    /** LINKED sessions torn back to SEARCHING. */
    linkResync: number
    /** Relay outcomes, or null when the node does not send them (older
     *  firmware, a split tier, or a sealed reply with no room). */
    relay: RelayStats | null
}

const ERR_COUNTERS_LEN = 10
const ERR_F_RELAY_VALID = 0x02

function parseRelayStats(d: Uint8Array): RelayStats | null {
    if ((d[1] & ERR_F_RELAY_VALID) === 0) return null
    if (d.length < ERR_COUNTERS_LEN + 2 * RELAY_STATS.length) return null
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const stats = {} as RelayStats
    RELAY_STATS.forEach((name, i) => {
        stats[name] = dv.getUint16(ERR_COUNTERS_LEN + 2 * i, true)
    })
    return stats
}

export function parseErrorCounters(d: Uint8Array): ErrorCounters {
    if (d.length < ERR_COUNTERS_LEN)
        throw new Error('error-counters reply too short')
    if (d[0] !== 1) throw new Error(`unknown error-counters version ${d[0]}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        radioValid: (d[1] & 0x01) !== 0,
        micFail: dv.getUint32(2, true),
        txChanFail: dv.getUint16(6, true),
        linkResync: dv.getUint16(8, true),
        relay: parseRelayStats(d),
    }
}

/** One node-bus peer in a GET_CLUSTER_DIAG reply (§N4b-3). */
export interface ClusterPeer {
    coordinator: boolean
    term: number
    hbFlags: number
    ready: boolean
    seen: boolean
}

/** COMMON.GET_CLUSTER_DIAG reply (§N4b-3): this node's cluster role plus each
 *  node-bus peer's advertised role status (N4b-2 HELLO caps + HEARTBEAT tail).
 *  `localTerm`/`localFlags` are 0 until the §6 election lands (N5). */
export interface ClusterDiag {
    coordinator: boolean
    localFlags: number
    localTerm: number
    peers: ClusterPeer[]
    /** §N4c mode-A RX drop counters, appended after the peers on a coordinator
     *  built with POSITION_FWD. Counts each §5.2 drop by reason: `noNode` (a source
     *  absent from the cluster map, incl. a relayed descendant whose UID never
     *  reached the coordinator) and `oob` (a position past the follower's declared
     *  rows*cols). Undefined when the reply carries no tail — a reader stops at
     *  peer_count and skips it (append-only, no version bump). */
    modeADrops?: { noNode: number; oob: number }
}

const CLUSTER_DIAG_HDR_LEN = 6
const CLUSTER_DIAG_PEER_LEN = 5
const CLUSTER_DIAG_TAIL_LEN = 8

export function parseClusterDiag(d: Uint8Array): ClusterDiag {
    if (d.length < CLUSTER_DIAG_HDR_LEN)
        throw new Error('cluster-diag reply too short')
    if (d[0] !== 1) throw new Error(`unknown cluster-diag version ${d[0]}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const count = d[5]
    const peers: ClusterPeer[] = []
    let off = CLUSTER_DIAG_HDR_LEN
    for (let i = 0; i < count && off + CLUSTER_DIAG_PEER_LEN <= d.length; i++) {
        peers.push({
            ready: (d[off] & 0x01) !== 0,
            seen: (d[off] & 0x02) !== 0,
            coordinator: (d[off + 1] & 0x01) !== 0,
            term: dv.getUint16(off + 2, true),
            hbFlags: d[off + 4],
        })
        off += CLUSTER_DIAG_PEER_LEN
    }
    // §N4c: optional mode-A drop-counter tail (append-only; present only when all
    // peers were consumed and 8 trailing bytes remain — a POSITION_FWD coordinator).
    let modeADrops: ClusterDiag['modeADrops']
    if (off + CLUSTER_DIAG_TAIL_LEN <= d.length) {
        modeADrops = {
            noNode: dv.getUint32(off, true),
            oob: dv.getUint32(off + 4, true),
        }
    }
    return {
        coordinator: (d[1] & 0x01) !== 0,
        localFlags: d[2],
        localTerm: dv.getUint16(3, true),
        peers,
        modeADrops,
    }
}

/** The pointer device's motion configuration (MOUSE.GET_MOTION_CONFIG §5.4).
 *  dpiMin/dpiMax/dpiStep describe the sensor's valid range (slider bounds);
 *  dpi is the current setting. */
export interface MotionConfig {
    dpiMin: number
    dpiMax: number
    dpiStep: number
    dpi: number
    accelProfile: number
    scrollMode: number
}

const MOTION_CONFIG_LEN = 12

export function parseMotionConfig(d: Uint8Array): MotionConfig {
    if (d.length < MOTION_CONFIG_LEN)
        throw new Error('motion-config reply too short')
    if (d[0] !== 1) throw new Error(`unknown motion-config version ${d[0]}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        dpiMin: dv.getUint16(2, true),
        dpiMax: dv.getUint16(4, true),
        dpiStep: dv.getUint16(6, true),
        dpi: dv.getUint16(8, true),
        accelProfile: d[10],
        scrollMode: d[11],
    }
}

/** Build the MOUSE.SET_DPI arg (u16 LE). */
export function buildDpiArg(dpi: number): Uint8Array {
    const out = new Uint8Array(2)
    new DataView(out.buffer).setUint16(0, dpi, true)
    return out
}

/** A joystick's live state (JOYSTICK.GET_AXIS_STATE): per analog input its
 *  raw ADC count and the value it puts on its report axis (-32767..32767),
 *  the report's buttons (bit i = button i + 1) and its hat (0..7 from up,
 *  clockwise; 8 centred). */
export interface AxisState {
    inputs: Array<{ raw: number; value: number }>
    buttons: number
    hat: number
}

export function parseAxisState(d: Uint8Array): AxisState {
    if (d.length < 2) throw new Error('axis-state reply too short')
    if (d[0] !== 1) throw new Error(`unknown axis-state version ${d[0]}`)
    const n = d[1]
    if (d.length < 2 + 4 * n + 5) throw new Error('axis-state reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const inputs = Array.from({ length: n }, (_, i) => ({
        raw: dv.getInt16(2 + 4 * i, true),
        value: dv.getInt16(4 + 4 * i, true),
    }))
    return {
        inputs,
        buttons: dv.getUint32(2 + 4 * n, true),
        hat: d[6 + 4 * n],
    }
}

/** One analog input's config and the unit's calibration of it
 *  (JOYSTICK.GET_AXIS_CONFIG). `out` 0..5 = X Y Z Rx Ry Rz, 0xFF off;
 *  `flags` JoyAxisFlag; `curve` 0 linear, 1 aggressive, 2 relaxed, 3
 *  precise. `fuzz` (the noise filter, raw counts) and `canUndo` come from
 *  firmware that has them, else they are absent. */
export interface AxisConfigEntry {
    out: number
    flags: number
    curve: number
    inner: number
    outer: number
    min: number
    centre: number
    max: number
    fuzz?: number
    canUndo?: boolean
}

export interface AxisConfig {
    hatWays: number
    axes: AxisConfigEntry[]
}

const AXIS_CONFIG_ENTRY_LEN = 11
/** The per-input tail after the entries: u8 fuzz | u8 cal_flags. */
const AXIS_CONFIG_CAL_LEN = 2
const CAL_FLAG_UNDO = 1 << 0

/** GET_AXIS_CONFIG reply: u8 version(=1) | u8 hat_ways | u8 n | n × 11-B
 *  entries, then (newer firmware) n × {u8 fuzz | u8 cal_flags}. */
export function parseAxisConfig(d: Uint8Array): AxisConfig {
    if (d.length < 3) throw new Error('axis-config reply too short')
    if (d[0] !== 1) throw new Error(`unknown axis-config version ${d[0]}`)
    const n = d[2]
    const tail = 3 + AXIS_CONFIG_ENTRY_LEN * n
    if (d.length < tail) throw new Error('axis-config reply too short')
    const hasCal = d.length >= tail + AXIS_CONFIG_CAL_LEN * n
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const axes = Array.from({ length: n }, (_, i): AxisConfigEntry => {
        const o = 3 + AXIS_CONFIG_ENTRY_LEN * i
        const c = tail + AXIS_CONFIG_CAL_LEN * i
        return {
            out: d[o],
            flags: d[o + 1],
            curve: d[o + 2],
            inner: d[o + 3],
            outer: d[o + 4],
            min: dv.getInt16(o + 5, true),
            centre: dv.getInt16(o + 7, true),
            max: dv.getInt16(o + 9, true),
            ...(hasCal
                ? { fuzz: d[c], canUndo: (d[c + 1] & CAL_FLAG_UNDO) !== 0 }
                : {}),
        }
    })
    return { hatWays: d[1], axes }
}

/** What a finished calibration measured for one analog input, in the
 *  firmware's units: inner = centre deadzone %, outer = edge band that reads
 *  as full %. null = nothing measured for it. */
export interface CalSuggestion {
    inner: number | null
    outer: number | null
}

/** "Nothing measured" on the wire. */
const CAL_SUGGEST_NONE = 0xff

/** CALIBRATE FINISH reply: u8 version(=1) | u8 n | n × {u8 inner_pct, u8
 *  outer_pct} (0xFF = none). Empty (other steps, older firmware) → []. */
export function parseCalSuggestion(d: Uint8Array): CalSuggestion[] {
    if (d.length === 0) return []
    if (d.length < 2) throw new Error('calibrate reply too short')
    if (d[0] !== 1) throw new Error(`unknown calibrate reply version ${d[0]}`)
    const n = d[1]
    if (d.length < 2 + 2 * n) throw new Error('calibrate reply too short')
    const pct = (v: number): number | null =>
        v === CAL_SUGGEST_NONE ? null : v
    return Array.from({ length: n }, (_, i) => ({
        inner: pct(d[2 + 2 * i]),
        outer: pct(d[3 + 2 * i]),
    }))
}

/* ── PART namespace (0x0A, was SENSOR; firmware docs/part-wire-v1.md) ───── */

/** PART-namespace verbs — namespace-scoped, 0xE2-only. FROZEN at ns_version 1
 *  (ns_version 0 = the provisional SENSOR layouts, still read: every reply
 *  carries its own version byte, and the args a v0 device takes are built by
 *  `nsVersion`). Every verb names the part by its index and, where it matters,
 *  the channel (0 for a single-unit part); reads are plaintext-open,
 *  SET_SETTING and RUN_PROCEDURE are sealed and mutating. */
export const SensorVerb = {
    /** Arg: u8 first. Reply: see parseSensorsPage; ask again from first + n. */
    GET_SENSORS: 0x01,
    /** Arg: u8 part | u8 position [| u8 ch]. See parseSensorSetting. */
    GET_SETTING: 0x02,
    /** Arg: u8 part | u8 id | u8 ch | i32 value (v0: no ch). Reply: i32
     *  applied (snapped to what the hardware holds). Live until the next
     *  COMMIT, never stored. */
    SET_SETTING: 0x03,
    /** Arg: u8 part | u8 position. See parseSensorProcedure. */
    GET_PROCEDURE: 0x04,
    /** Arg: u8 part | u8 id | u8 step (SensorStep) | u8 ch (v0: no ch; 0xFF
     *  every channel). Reply: the status. */
    RUN_PROCEDURE: 0x05,
    /** Arg: u8 part | u8 id [| u8 ch]. See parseSensorStatus. */
    GET_PROCEDURE_STATUS: 0x06,
    /** Arg: u8 part [| u8 ch]. See parseSensorMetrics. ERR_STATE while a
     *  procedure holds the part. */
    GET_METRICS: 0x07,
    /** Arg: u8 part [| u8 first]. See parseSensorIoPage. ns_version 1. */
    GET_IO: 0x08,
    /** Arg: u8 part | u8 id | u8 ch. See parseSensorSuggestions. ns_version 1. */
    GET_PROCEDURE_RESULT: 0x09,
} as const

/** Channel argument meaning every channel (RUN_PROCEDURE). */
export const SENSOR_CH_ALL = 0xff

/** Setting types (enum remappr_part_type). */
export const SensorTypeCode = {
    BOOL: 1,
    INT: 2,
    ENUM: 3,
} as const

/** Setting flags (REMAPPR_PART_FLAG_*). PERSONALITY: set by the
 *  personality's own feature (DPI, report rate), not as a part setting.
 *  PER_CHANNEL: one value per channel. */
export const SensorFlag = {
    ADVANCED: 1 << 0,
    NEEDS_PROCEDURE: 1 << 1,
    PERSONALITY: 1 << 2,
    PER_CHANNEL: 1 << 3,
} as const

/** Procedure flags. HAS_RESULT: a finished run leaves a result the unit
 *  keeps (in its own storage, never in a config). PER_CHANNEL: it runs on one
 *  channel, or every one. */
export const SensorProcFlag = {
    HAS_RESULT: 1 << 0,
    PER_CHANNEL: 1 << 1,
} as const

/** RUN_PROCEDURE steps. UNDO: back to the result before the last finish,
 *  RESET or UNDO (ns_version 1). */
export const SensorStep = {
    BEGIN: 0,
    NEXT: 1,
    CANCEL: 2,
    RESET: 3,
    UNDO: 4,
} as const

/** Procedure states (GET_PROCEDURE_STATUS). */
export const SensorState = {
    IDLE: 0,
    RUNNING: 1,
    DONE: 2,
    FAILED: 3,
} as const

/** Procedure results, once DONE or FAILED. */
export const SensorResult = {
    OK: 0,
    FAILED: 1,
} as const

/** Status flags (the status reply's 9th byte). HAS_RESULT: the procedure's
 *  result is stored now, so the options it gates are accepted. */
export const SensorStatusFlag = {
    HAS_RESULT: 1 << 0,
} as const

/** One part from GET_PARTS: its class, how many channels it carries and how
 *  many settings, procedures, metrics and IO runs it lists. */
export interface SensorRecord {
    index: number
    cls: number
    modelId: number
    channels: number
    settings: number
    procedures: number
    metrics: number
    io: number
    name: string
}

export interface SensorsPage {
    total: number
    sensors: SensorRecord[]
}

const ascii = (d: Uint8Array, o: number, n: number): string =>
    String.fromCharCode(...d.subarray(o, o + n))

/** A length-prefixed name at `o`, or throws when the reply cuts it short. */
function sensorName(d: Uint8Array, o: number, what: string): string {
    if (d.length < o + 1 || d.length < o + 1 + d[o])
        throw new Error(`${what} reply too short`)
    return ascii(d, o + 1, d[o])
}

/** The reply's version byte, one of `known`, or throws. */
function sensorReplyVersion(
    d: Uint8Array,
    min: number,
    what: string,
    known: readonly number[] = [1],
): number {
    if (d.length < min) throw new Error(`${what} reply too short`)
    if (!known.includes(d[0]))
        throw new Error(`unknown ${what} version ${d[0]}`)
    return d[0]
}

/** Record bytes before the name: v1 (ns_version 0) and v2 (channels, io). */
const SENSOR_REC_LEN: Readonly<Record<number, number>> = { 1: 8, 2: 10 }

/** GET_PARTS reply: u8 ver | u8 total | u8 n | n × {u8 index | u8 class |
 *  u16 model_id | [v2: u8 channels] | u8 settings | u8 procedures | u8 metrics
 *  | [v2: u8 io] | u8 name_len | name}. */
export function parseSensorsPage(d: Uint8Array): SensorsPage {
    const ver = sensorReplyVersion(d, 3, 'sensors', [1, 2])
    const len = SENSOR_REC_LEN[ver]
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const sensors: SensorRecord[] = []
    let o = 3
    for (let i = 0; i < d[2]; i++) {
        if (d.length < o + len) throw new Error('sensors reply too short')
        const c = ver === 2 ? 1 : 0 // the channel byte shifts the counts
        const name = sensorName(d, o + len - 1, 'sensors')
        sensors.push({
            index: d[o],
            cls: d[o + 1],
            modelId: dv.getUint16(o + 2, true),
            channels: ver === 2 ? Math.max(1, d[o + 4]) : 1,
            settings: d[o + 4 + c],
            procedures: d[o + 5 + c],
            metrics: d[o + 6 + c],
            io: ver === 2 ? d[o + 8] : 0,
            name,
        })
        o += len + name.length
    }
    return { total: d[1], sensors }
}

/** One setting from GET_SETTING, as the device describes it, on channel
 *  `ch`. `value` is the one in force, `dflt` what a reset goes back to (the
 *  board's default). INT carries min / max / step; ENUM its option codes,
 *  which of them (bit i = options[i]) need `procedure`'s stored result first. */
export interface SensorSettingRecord {
    id: number
    type: number
    flags: number
    unit: number
    ch: number
    value: number
    dflt: number
    min?: number
    max?: number
    step?: number
    options?: number[]
    gatedMask?: number
    procedure?: number
    name: string
}

/** Header bytes: v1 (ns_version 0) and v2 (a channel after unit). */
const SETTING_HDR_LEN: Readonly<Record<number, number>> = { 1: 13, 2: 14 }
const SETTING_INT_LEN = 12

/** GET_SETTING reply: u8 ver | u8 id | u8 type | u8 flags | u8 unit | [v2: u8
 *  ch] | i32 value | i32 default, then INT: i32 min | i32 max | i32 step; ENUM:
 *  u8 n | n × u8 code | u8 gated_mask | u8 procedure; then u8 name_len | name. */
export function parseSensorSetting(d: Uint8Array): SensorSettingRecord {
    const ver = sensorReplyVersion(d, 13, 'sensor setting', [1, 2])
    const hdr = SETTING_HDR_LEN[ver]
    if (d.length < hdr) throw new Error('sensor setting reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const at = hdr - 8 // value, then default
    const rec: SensorSettingRecord = {
        id: d[1],
        type: d[2],
        flags: d[3],
        unit: d[4],
        ch: ver === 2 ? d[5] : 0,
        value: dv.getInt32(at, true),
        dflt: dv.getInt32(at + 4, true),
        name: '',
    }
    let o = hdr
    if (rec.type === SensorTypeCode.INT) {
        if (d.length < o + SETTING_INT_LEN)
            throw new Error('sensor setting reply too short')
        rec.min = dv.getInt32(o, true)
        rec.max = dv.getInt32(o + 4, true)
        rec.step = dv.getInt32(o + 8, true)
        o += SETTING_INT_LEN
    } else if (rec.type === SensorTypeCode.ENUM) {
        const n = d[o] ?? 0
        if (d.length < o + 3 + n)
            throw new Error('sensor setting reply too short')
        rec.options = Array.from(d.subarray(o + 1, o + 1 + n))
        rec.gatedMask = d[o + 1 + n]
        rec.procedure = d[o + 2 + n]
        o += 3 + n
    }
    rec.name = sensorName(d, o, 'sensor setting')
    return rec
}

/** One procedure from GET_PROCEDURE. */
export interface SensorProcedureRecord {
    id: number
    phases: number
    flags: number
    name: string
}

/** GET_PROCEDURE reply: u8 ver | u8 id | u8 phases | u8 flags | u8 name_len |
 *  name. */
export function parseSensorProcedure(d: Uint8Array): SensorProcedureRecord {
    sensorReplyVersion(d, 4, 'sensor procedure')
    return {
        id: d[1],
        phases: d[2],
        flags: d[3],
        name: sensorName(d, 4, 'sensor procedure'),
    }
}

/** A procedure's progress: SensorState, the phase (1.. while running),
 *  progress / total of a phase that counts (0 / 0 when it does not),
 *  SensorResult once DONE or FAILED, and SensorStatusFlag bits (absent from
 *  firmware that sends no flags byte). */
export interface SensorStatusRecord {
    state: number
    phase: number
    progress: number
    total: number
    result: number
    flags?: number
}

const STATUS_LEN = 8

/** RUN_PROCEDURE / GET_PROCEDURE_STATUS reply: u8 ver | u8 state | u8 phase |
 *  u16 progress | u16 total | u8 result, then u8 flags on newer firmware. */
export function parseSensorStatus(d: Uint8Array): SensorStatusRecord {
    sensorReplyVersion(d, STATUS_LEN, 'sensor status')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return {
        state: d[1],
        phase: d[2],
        progress: dv.getUint16(3, true),
        total: dv.getUint16(5, true),
        result: d[7],
        ...(d.length > STATUS_LEN ? { flags: d[STATUS_LEN] } : {}),
    }
}

/** One live reading and the most it reads (for a meter). */
export interface SensorMetricRecord {
    id: number
    value: number
    max: number
}

const METRIC_REC_LEN = 9

/** GET_METRICS reply: u8 ver | u8 n | n × {u8 id | i32 value | i32 max}. */
export function parseSensorMetrics(d: Uint8Array): SensorMetricRecord[] {
    sensorReplyVersion(d, 2, 'sensor metrics')
    const n = d[1]
    if (d.length < 2 + n * METRIC_REC_LEN)
        throw new Error('sensor metrics reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return Array.from({ length: n }, (_, i) => {
        const o = 2 + i * METRIC_REC_LEN
        return {
            id: d[o],
            value: dv.getInt32(o + 1, true),
            max: dv.getInt32(o + 5, true),
        }
    })
}

/** One run of channels a part emits (kind bit 7 clear) or accepts (set):
 *  `a` / `b` are kind-specific (a display's width / height, say). */
export interface SensorIoRecord {
    kind: number
    firstCh: number
    count: number
    flags: number
    a: number
    b: number
}

export interface SensorIoPage {
    total: number
    io: SensorIoRecord[]
}

const IO_REC_LEN = 8

/** GET_IO reply: u8 ver | u8 total | u8 n | n × {u8 kind | u8 first_ch |
 *  u8 count | u8 flags | u16 a | u16 b}. */
export function parseSensorIoPage(d: Uint8Array): SensorIoPage {
    sensorReplyVersion(d, 3, 'sensor io')
    const n = d[2]
    if (d.length < 3 + n * IO_REC_LEN)
        throw new Error('sensor io reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const io = Array.from({ length: n }, (_, i) => {
        const o = 3 + i * IO_REC_LEN
        return {
            kind: d[o],
            firstCh: d[o + 1],
            count: d[o + 2],
            flags: d[o + 3],
            a: dv.getUint16(o + 4, true),
            b: dv.getUint16(o + 6, true),
        }
    })
    return { total: d[1], io }
}

/** One setting value a finished procedure suggests. */
export interface SensorSuggestionRecord {
    id: number
    value: number
}

const SUGGEST_REC_LEN = 5

/** GET_PROCEDURE_RESULT reply: u8 ver | u8 n | n × {u8 setting_id | i32 value}. */
export function parseSensorSuggestions(
    d: Uint8Array,
): SensorSuggestionRecord[] {
    sensorReplyVersion(d, 2, 'sensor result')
    const n = d[1]
    if (d.length < 2 + n * SUGGEST_REC_LEN)
        throw new Error('sensor result reply too short')
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    return Array.from({ length: n }, (_, i) => ({
        id: d[2 + i * SUGGEST_REC_LEN],
        value: dv.getInt32(3 + i * SUGGEST_REC_LEN, true),
    }))
}

/** SET_SETTING reply: i32 applied (no version byte). */
export function parseSensorApplied(d: Uint8Array): number {
    if (d.length < 4) throw new Error('sensor set reply too short')
    return new DataView(d.buffer, d.byteOffset, d.byteLength).getInt32(0, true)
}

/** SET_SETTING arg: u8 part | u8 id | u8 ch | i32 value; a device at
 *  ns_version 0 takes no channel (and only channel 0 exists there). */
export function buildSensorSetArg(
    sensor: number,
    id: number,
    value: number,
    ch = 0,
    nsVersion = 1,
): Uint8Array {
    const withCh = nsVersion >= 1
    const out = new Uint8Array(withCh ? 7 : 6)
    out[0] = sensor
    out[1] = id
    if (withCh) out[2] = ch
    new DataView(out.buffer).setInt32(withCh ? 3 : 2, value, true)
    return out
}

/** RUN_PROCEDURE arg: u8 part | u8 id | u8 step | u8 ch (ns_version 0: no ch). */
export function buildSensorRunArg(
    sensor: number,
    procedure: number,
    step: number,
    ch = 0,
    nsVersion = 1,
): Uint8Array {
    return nsVersion >= 1
        ? new Uint8Array([sensor, procedure, step, ch])
        : new Uint8Array([sensor, procedure, step])
}

/** Standard HID report-rate steps (Hz), ascending — mirrors the firmware's
 *  remappr_report_rate_steps[]. A GET_RATE_LIMITS supportedMask bit i marks
 *  step i deliverable. */
export const REPORT_RATE_STEPS = [
    125, 250, 500, 1000, 2000, 4000, 8000,
] as const

/** COMMON.GET_RATE_LIMITS reply (§7.4): the transport rate ceilings, the set of
 *  offerable rates, and the current applied rate — enough for the app to render
 *  a selector. A cap of 0 means that transport leg is absent. */
export interface RateLimits {
    /** Report rates the device can deliver (Hz), decoded from supportedMask. */
    supported: number[]
    usbCapHz: number
    radioCapHz: number
    currentHz: number
}

const RATE_LIMITS_LEN = 8

// pattern-check: skip parse/build helpers mirroring parseMotionConfig/buildDpiArg, no abstraction
export function parseRateLimits(d: Uint8Array): RateLimits {
    if (d.length < RATE_LIMITS_LEN)
        throw new Error('rate-limits reply too short')
    if (d[0] !== 1) throw new Error(`unknown rate-limits version ${d[0]}`)
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const mask = d[1]
    const supported = REPORT_RATE_STEPS.filter(
        (_, i) => (mask & (1 << i)) !== 0,
    )
    return {
        supported,
        usbCapHz: dv.getUint16(2, true),
        radioCapHz: dv.getUint16(4, true),
        currentHz: dv.getUint16(6, true),
    }
}

/** Build the COMMON.SET_REPORT_RATE arg (u16 desired Hz LE). */
export function buildReportRateArg(hz: number): Uint8Array {
    const out = new Uint8Array(2)
    new DataView(out.buffer).setUint16(0, hz, true)
    return out
}

/** Host input method a &unicode codepoint is typed with (§5.2-E; mirrors
 *  enum remappr_unicode_mode). There is no HID report carrying a codepoint, so
 *  the node types a per-OS keystroke sequence and the host must already be set
 *  up for the selected method — the device cannot detect which one that is. */
export const UnicodeMode = {
    /** Type nothing; the firmware's unicode sink (if any) still fires. */
    OFF: 0,
    /** IBUS/GTK: Ctrl+Shift+U, hex, Enter. */
    LINUX: 1,
    /** Option held + hex; needs the "Unicode Hex Input" layout selected. */
    MACOS: 2,
    /** Alt held + keypad '+' + hex; needs the EnableHexNumpad registry value. */
    WINDOWS: 3,
    /** WinCompose: Compose, 'u', hex, Enter. */
    WINCOMPOSE: 4,
} as const

/** Display names by mode value — index i is mode i, matching the `supported`
 *  bitmask (bit i = mode i). */
export const UNICODE_MODE_NAMES = [
    'off',
    'linux',
    'macos',
    'windows',
    'wincompose',
] as const

/** KEYBOARD.GET_UNICODE_MODE reply (§5.2-E): the selected method plus the ones
 *  this node can type. Bit 0 ("off") is always set. */
export interface UnicodeModeState {
    /** Selected method (a UnicodeMode value). */
    mode: number
    /** Methods this node can type, decoded from the support bitmask. */
    supported: number[]
}

const UNICODE_MODE_LEN = 2

// pattern-check: skip parse/build helpers mirroring parseRateLimits/buildReportRateArg, no abstraction
export function parseUnicodeMode(d: Uint8Array): UnicodeModeState {
    if (d.length < UNICODE_MODE_LEN)
        throw new Error('unicode-mode reply too short')
    const mask = d[1]
    return {
        mode: d[0],
        supported: UNICODE_MODE_NAMES.map((_, i) => i).filter(
            (i) => (mask & (1 << i)) !== 0,
        ),
    }
}

/** Build the KEYBOARD.SET_UNICODE_MODE arg (u8 mode). */
export function buildUnicodeModeArg(mode: number): Uint8Array {
    return Uint8Array.of(mode & 0xff)
}

/** Build the LIGHTING.HAPTIC_PULSE arg: {u8 effect, u8 intensity,
 *  u16 duration_ms LE}. */
export function buildHapticArg(
    effect: number,
    intensity: number,
    durationMs: number,
): Uint8Array {
    const out = new Uint8Array(4)
    out[0] = effect
    out[1] = intensity
    new DataView(out.buffer).setUint16(2, durationMs, true)
    return out
}

/** Max SET_DISPLAY text payload (firmware REMAPPR_DISPLAY_TEXT_MAX). */
export const DISPLAY_TEXT_MAX = 30

/** Build the LIGHTING.SET_DISPLAY arg: {u8 slot, u8 flags, u8 len, text[len]}.
 *  Throws when the encoded text exceeds DISPLAY_TEXT_MAX bytes. */
export function buildDisplayArg(
    slot: number,
    text: string,
    opts?: { clear?: boolean; invert?: boolean },
): Uint8Array {
    const raw = new TextEncoder().encode(text)
    if (raw.length > DISPLAY_TEXT_MAX)
        throw new Error(
            `display text too long (${raw.length} B, max ${DISPLAY_TEXT_MAX})`,
        )
    const out = new Uint8Array(3 + raw.length)
    out[0] = slot
    out[1] = (opts?.clear ? 1 : 0) | (opts?.invert ? 2 : 0)
    out[2] = raw.length
    out.set(raw, 3)
    return out
}

/** Build the `u16 short_id` arg for DONGLE.GET_NODE_INFO. */
export function buildNodeInfoArg(shortId: number): Uint8Array {
    const out = new Uint8Array(2)
    new DataView(out.buffer).setUint16(0, shortId, true)
    return out
}
