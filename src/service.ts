import type { KeyCatalog } from './catalog/types'
import type { IdentityApi } from './identity'
import type { KeycodeCodec } from './codec'
import type {
    ControlBinding,
    ControlInputFrame,
    ControlsCatalog,
    ControlsChange,
    DeviceBindings,
    DeviceKind,
    DeviceModel,
    DeviceProfile,
    SensorInfo,
    SensorSettingValue,
} from './devices/types'
import type { LightingCatalog } from './lighting'
import type {
    AxisConfig,
    AxisState,
    ClusterDiag,
    Limits,
    MotionConfig,
    RateLimits,
    RoleEvent,
    UnicodeModeState,
} from './clients/remappr/protocol'
import type {
    ActionType,
    AdapterNotification,
    AltRepeatKeyEntry,
    BehaviorRef,
    ComboEntry,
    DeviceInfo,
    DynamicEntryCounts,
    ExportedFile,
    KeyAction,
    Keymap,
    KeyOverrideEntry,
    KeyUpdate,
    Layer,
    SliderAction,
    LockKind,
    LockState,
    UnlockOptions,
    MacroAction,
    MacroPlayMode,
    TapDanceEntry,
} from './types'

import type { SideloadApi } from './sideload'
import type { BehaviorEditingApi } from './behaviorEditing'
import type { NodeButtonLayer, NodeButtonMapApi } from './clients/remappr/nodeKeymap'
import type { ConfigKeymap } from './config'
import type { ConfigDevice } from './config/device'
import type { ConfigDisplay, ConfigScreenPage, ConfigScreenWidget } from './config/types'

// pattern-check: skip optional behavior-flags field added to existing Capabilities DTO — feature gate per firmware
// Each flag: `false` = the firmware lacks it (the UI hides it); `true` or absent =
// present. The family flags mirror a Remappr keyboard's built-in behavior
// families (GET_LIMITS bits 14-20); firmwares that don't build families out
// leave them unset.
export interface FirmwareBehaviorFlags {
    capsWord?: boolean
    leader?: boolean
    autoShift?: boolean
    swapHands?: boolean
    /** Mod-tap, layer-tap, auto shift, tap-toggle, tapping-term tuning,
     *  positional hold triggers. */
    tapHold?: boolean
    combos?: boolean
    /** Macros, incl. recording / playing a macro. */
    macros?: boolean
    /** Tap-dances and leader sequences. */
    sequences?: boolean
    unicode?: boolean
    conditionals?: boolean
    keyOverrides?: boolean
}

export interface Capabilities {
    /** What the firmware's lock protects — see LockKind. */
    lock: LockKind
    rename: boolean
    notifications: boolean
    reorderLayers: boolean
    variableLayerCount: boolean
    exportFormats: string[]
    /** How the editor commits edits — declared per firmware so the UI shows the
     *  right save affordance. This models the CLIENT save ACTION, not any
     *  firmware-internal flash "persistence" (e.g. ZMK's debounced settings
     *  storage, https://zmk.dev/docs/config/settings, is a separate concern the
     *  client does not manage).
     *  - `'manual'`: the user saves explicitly; `commit()` sends the firmware's
     *    save command (ZMK Studio `saveChanges`, Remappr blob write) and can
     *    fail. UI shows Save + Discard + unsaved-change tracking. This is exactly
     *    the ZMK-Studio "save" the ZMK client mirrors.
     *  - `'automatic'`: every edit is written immediately (VIA / Vial / Keychron
     *    EEPROM); `commit()` only clears the pending flag. No Save button needed.
     *  - `'none'`: edits are session-only (mock). UI shows no save affordance. */
    saveMode: 'manual' | 'automatic' | 'none'
    /** The firmware owns a durable persistence save as a first-class feature —
     *  a committed edit is guaranteed written to non-volatile device storage.
     *  Declared only by firmwares that guarantee it (e.g. Remappr's config-blob
     *  commit); omitted elsewhere. Distinct from {@link saveMode}, which is the
     *  client save ACTION: ZMK has `saveMode: 'manual'` (ZMK Studio save) but
     *  does NOT set this — its studio save persists only if the firmware was
     *  built with settings storage, so persistence isn't a guaranteed capability. */
    persistence?: boolean
    maxLayers?: number
    encoders?: number
    dynamicEntries?: { tapDance: number; combo: number; keyOverride: number }
    macros?: { count: number; bufferSize: number }
    behaviors?: FirmwareBehaviorFlags
    layoutSideloadable?: boolean
    /** Whole-device read-only: the service serves reads but rejects every edit
     *  (setKey/commit/addLayer/…). Set for behind-dongle node views, whose
     *  relayed-write path is HW-proof-pending. The UI gates editing affordances
     *  on this — never on a firmware name. */
    readOnly?: boolean
    /** Why `readOnly` is set, when the reason is worth showing: e.g. the
     *  device's config could not be decoded, so saving would overwrite it. */
    readOnlyReason?: string
    /** This is a demo / simulated device, not real hardware: it was never
     *  discovered on a bus, so anything keyed to a physical device (preview
     *  snapshots, pinning a compile target, a real switch matrix) must skip it.
     *  Set only by simulated adapters; the UI gates on this, never on a firmware
     *  name. */
    demo?: boolean
    /** Power hardware the device reports: a battery (so it sleeps, and the
     *  power timeouts mean something) and whether it can power off and wake
     *  on an input. Absent when the device does not say. */
    power?: { battery: boolean; powerOff: boolean }
    /** Extra guidance shown on the "unlock to continue" screen for firmwares
     *  whose unlock has a prerequisite the user must set up themselves (ZMK
     *  needs a studio-unlock binding in the keymap). Omitted when unlocking is
     *  self-explanatory — the app renders whatever it is given and knows no
     *  firmware's docs. */
    unlockHint?: {
        message: string
        docsUrl?: string
        docsLabel?: string
    }
    /** The adapter supports whole-profile backup + restore-to-device purely
     *  through the neutral `getKeymap`/`setKeys`/`commit` (+ layer ops) path, so
     *  the renderer's profile backup/restore feature can safely drive it. Set
     *  per firmware once HW-verified; the UI gates every backup/restore
     *  affordance on this flag (never on a firmware name). */
    profileRestore?: boolean
}

/** A one-shot, user-facing note about the connection that just opened. */
export interface ConnectNotice {
    readonly level: 'info' | 'warning'
    readonly title: string
    readonly description?: string
}

// Pattern check: Facade (Tier 1) — applied — group related optional methods into 3 cohesive feature facades for renderer single-guard reads
/** Slider edits: one layer's binding for slider `slot` (the layout's
 *  `sliders` index; `null` = as on the base layer). Only firmware that models
 *  sliders offers it. */
export interface SliderApi {
    /** The slider maps (config SliderMap ids) this firmware can run; absent =
     *  every one. */
    readonly maps?: readonly string[]
    setSlider(
        layerId: number,
        slot: number,
        slider: SliderAction | null,
    ): Promise<void>
}

export interface EncoderApi {
    /** `direction`: 0 = clockwise, 1 = counter-clockwise (matches
     *  EncoderAction.cw / .ccw). Clients map this to their wire flag. */
    setEncoder(
        layerId: number,
        encoderIdx: number,
        direction: 0 | 1,
        action: KeyAction,
    ): Promise<void>
}

export interface DynamicEntriesApi {
    getCounts(): DynamicEntryCounts

    getTapDance(idx: number): Promise<TapDanceEntry>

    setTapDance(idx: number, entry: TapDanceEntry): Promise<void>

    getCombo(idx: number): Promise<ComboEntry>

    setCombo(idx: number, entry: ComboEntry): Promise<void>

    getKeyOverride(idx: number): Promise<KeyOverrideEntry>

    setKeyOverride(idx: number, entry: KeyOverrideEntry): Promise<void>

    getAltRepeatKey?(idx: number): Promise<AltRepeatKeyEntry>

    setAltRepeatKey?(idx: number, entry: AltRepeatKeyEntry): Promise<void>
}

export interface MacroApi {
    getCount(): number

    /** View-only firmwares (e.g. ZMK, whose macros are compile-time) expose
     *  `macros` with `readonly: true` and omit `setMacro`. The UI keys off this
     *  to disable every editing affordance — never gate on a firmware name. */
    readonly?: boolean

    getMacro(idx: number): Promise<MacroAction[]>

    /** Writes the steps; `playMode`, on firmware that offers {@link playModes},
     *  is written with them (absent = the macro keeps the mode it has). */
    setMacro?(
        idx: number,
        actions: MacroAction[],
        playMode?: MacroPlayMode,
    ): Promise<void>

    /** The play modes each macro can choose from, when the firmware lets every
     *  macro choose; the UI offers exactly these. Absent = not a setting. */
    readonly playModes?: readonly MacroPlayMode[]

    /** The mode macro `idx` plays in; present with {@link playModes}. */
    getPlayMode?(idx: number): Promise<MacroPlayMode>

    /** The action kinds this firmware's macros can hold, for the editor to
     *  offer. Absent = the basic set (tap, down, up, delay, text). */
    actionKinds?: readonly MacroAction['kind'][]

    /** The macro names the macro at `idx` may run as a `call` step: never
     *  itself, nor one that would loop back to it. Absent = any other macro. */
    callTargets?(idx: number): readonly string[]

    /** The macros left out of {@link callTargets} and why, in plain words
     *  ("is this macro."), for the editor to explain the missing choices. */
    excludedCallTargets?(idx: number): readonly { macro: string; reason: string }[]

    /** The macro's own description, when it has one. */
    description?(idx: number): string | undefined

    /** Why the macro at `idx` can't be edited here (it has steps the editor
     *  can't show), or null when it can. The editor shows it view-only. */
    editBlockedReason?(idx: number): string | null

    /** Real per-index macro names (e.g. §24 config-blob DT names); index =
     *  pool position. Only firmwares whose macro pool is key-assignable
     *  implement this; the keycode picker keys off its presence to list macros
     *  as named tiles in the Macros tab. View-only firmwares whose macros aren't
     *  key-assignable (ZMK, QMK/Vial) omit it. */
    listNames?(): readonly string[]

    /** The binding a picker click should emit for the macro at `index` — the
     *  firmware's own behavior kind plus whatever params it needs. Implemented
     *  alongside {@link listNames} so the app can build assignable macro tiles
     *  without knowing any firmware's behavior-kind constants. */
    macroRef?(index: number): BehaviorRef
}

// Pattern check: Facade (Tier 1) — extended — mirrors EncoderApi/MacroApi/RgbApi:
// groups the live switch-matrix surface behind one optional service member so the
// renderer reads `service.keyTest` once instead of probing for a hardware channel.
export interface KeyTestApi {
    /** Subscribe to raw matrix state. Fires the full set of currently-pressed
     *  key *positions* (layout indices) whenever it changes. Returns an
     *  unsubscribe. Subscribe only while the Key Test view is open — the poll
     *  is hot and HID is serialized. */
    onMatrixState(cb: (pressed: Set<number>) => void): () => void

    /** Optional one-shot poll for firmwares with no push channel. */
    readMatrix?(): Promise<Set<number>>
}

// Pattern check: Facade (Tier 1) — extended — joins EncoderApi / MacroApi /
// SideloadApi as an optional adapter-owned member, so the app gates on presence
// instead of on a firmware name.
export interface ConfigBridgeApi {
    /** Raise a runtime keymap edit back into the config (the source of truth the
     *  download/compile path reads), MERGING into the previous config so
     *  config-only features the runtime cannot model — lighting, macros — are
     *  preserved at positions the user did not touch.
     *
     *  Only a firmware whose runtime is a lossy projection of a config it also
     *  owns can do this. Adapters that edit the device directly omit it. */
    raiseKeymap(
        layers: readonly Pick<
            Layer,
            'name' | 'keys' | 'encoders' | 'sliders'
        >[],
        prevConfig: ConfigKeymap,
    ): ConfigKeymap
}

// Pattern check: Facade (Tier 1) — applied — Keychron-style wireless surface (BT/2.4G/battery/LPM) grouped behind one optional service member; renderer reads service.wireless once instead of N capability flags.
export type WirelessTransport = 'usb' | 'bt' | 'p24g'

export interface WirelessLpm {
    enabled: boolean
    timeoutMs: number
}

/** A battery's charge, 0..100 %, and whether it is charging. */
export interface BatteryState {
    level: number
    charging: boolean
}

export interface WirelessStatus {
    transport: WirelessTransport
    btSlot?: 1 | 2 | 3
    battery?: BatteryState
}

export interface WirelessApi {
    getLpm(): Promise<WirelessLpm>

    setLpm(opts: WirelessLpm): Promise<void>

    getStatus(): Promise<WirelessStatus>

    onStatusChanged(cb: (status: WirelessStatus) => void): () => void

    getNkro?(): Promise<boolean>

    setNkro?(enabled: boolean): Promise<void>

    factoryReset?(): Promise<void>

    getModuleInfo?(): Promise<WirelessModuleInfo>
}

// pattern-check: skip — plain DTO for wireless-module firmware label
export interface WirelessModuleInfo {
    label: string
    moduleType: number
    versionMajor: number
    versionMinor: number
    versionPatch: number
}

// Pattern check: Facade (Tier 1) — applied — firmware's hardware-default layer
// (e.g. Keychron Mac/Win DIP switch) behind one optional service member. Adapters
// that have no such concept omit it; the editor then keeps its own layer selection.
export interface LayersApi {
    /** The keyboard's current hardware default layer index. */
    getDefaultLayer(): Promise<number>

    /** Fires when the default layer changes on-device (e.g. DIP toggle). */
    onDefaultLayerChanged(cb: (layer: number) => void): () => void
}

// Pattern check: Facade (Tier 1) — applied — Keychron "Advanced Mode" surface
// (debounce / report-rate / snap-click / quick-start) behind one optional member.
// Each method is optional: present only when the firmware advertises that feature.
export interface AdvancedDebounce {
    /** Debounce algorithm index (raw; firmware-specific enum). */
    mode: number
    /** Response time in ms. */
    responseMs: number
}

export interface AdvancedApi {
    /** Whether the firmware exposes the Quick-Start onboarding feature. */
    quickStart: boolean

    getDebounce?(): Promise<AdvancedDebounce>
    setDebounce?(cfg: AdvancedDebounce): Promise<void>

    /** Raw report-rate value/divisor (units firmware-specific). */
    getReportRate?(): Promise<number>
    setReportRate?(value: number): Promise<void>

    /** Snap-click (rapid-trigger / SOCD) toggle — analog/magnetic boards only. */
    getSnapClick?(): Promise<boolean>
    setSnapClick?(enabled: boolean): Promise<void>
}

// Pattern check: Facade (Tier 1) — applied — Keychron RGB surface (LED count, indicators, save) grouped behind one optional service member.

/** OS-lock indicators present on / toggled per board (num/caps/scroll/compose/
 *  kana). The firmware drives every supported indicator with one shared colour
 *  and lights it only while that OS lock is active. */
export interface IndicatorFlags {
    numLock: boolean
    capsLock: boolean
    scrollLock: boolean
    compose: boolean
    kana: boolean
}

export interface IndicatorConfig {
    /** Indicators this board physically has (others are absent, not just off). */
    supported: IndicatorFlags
    /** Indicators the user has turned off. */
    disabled: IndicatorFlags
    /** Shared indicator colour (device HSV, each channel 0–255). */
    color: HsvColor
    /** Raw GET payload — kept for diagnostics. */
    raw: Uint8Array
}

export interface HsvColor {
    h: number
    s: number
    v: number
}

// pattern-check: skip — data contract field additions, no abstraction
// Global backlight (RGB-matrix) effect state. `mode` indexes into RgbApi.effectNames.
export interface RgbEffectState {
    mode: number
    brightness: number // 0..255
    speed: number // 0..255
    color: HsvColor
}

export interface RgbApi {
    getLedCount(): Promise<number>

    /** OS-lock indicators. Firmware without indicator control omits both. */
    getIndicators?(): Promise<IndicatorConfig>

    setIndicators?(cfg: IndicatorConfig): Promise<void>

    save(): Promise<void>

    // Backlight effect mode. Presence of effectCatalog + get/setEffect enables the
    // "Backlight" tab; firmware that can't drive a global effect omits them.
    effectCatalog?: LightingCatalog

    getEffect?(): Promise<RgbEffectState>

    setEffect?(state: RgbEffectState): Promise<void>

    /** Resolve the RGB-matrix effect index that displays the stored per-key
     *  colour buffer. Firmware-specific: Keychron registers PER_KEY_RGB as a
     *  *custom* effect appended after the built-ins, so it isn't in the VIA
     *  definition's effect catalog and can't be matched by name. Returns null
     *  when undeterminable. */
    getPerKeyEffectMode?(): Promise<number | null>

    getPerKeyType?(): Promise<number>

    setPerKeyType?(type: number): Promise<void>

    /** Read back per-key colours. Omitted when the firmware can only write
     *  them. */
    getPerKeyColors?(startLed: number, count: number): Promise<HsvColor[]>

    setPerKeyColors?(startLed: number, colors: HsvColor[]): Promise<void>

    /** Per-key colours live in the keyboard's RAM only: they are gone after a
     *  power cycle, and save() does not keep them. */
    perKeyVolatile?: boolean

    /** The LEDs under each physical-layout key, for per-key colour I/O.
     *  `keyCount` is the number of layout keys; entry i lists key i's LED
     *  indices. A key may have several (a long spacebar lit by three LEDs, as
     *  QMK allows since qmk_firmware#26278) or none (an empty list).
     *  Firmware-specific; callers assume one LED per key, in layout order,
     *  when it is absent. */
    getKeyLeds?(keyCount: number): Promise<number[][]>

    getMixedRegions?(): Promise<Uint8Array>

    setMixedRegions?(payload: Uint8Array): Promise<void>

    getMixedEffect?(): Promise<Uint8Array>

    setMixedEffect?(payload: Uint8Array): Promise<void>
}

// Pattern check: Facade (Tier 1) — applied — the behind-dongle node roster behind
// one optional service member (sibling of keyTest/wireless/rgb). The renderer reads
// `service.nodes` once instead of threading the relay RPC; the dongle's adapter
// owns the wire (listNodes + relayed reads), the consumer just sees views.

/** A node's place in a multi-part keyboard (NodeView.clusterRole). */
export type NodeClusterRole = 'coordinator' | 'follower' | 'standalone'

/** A node reachable through a dongle, as surfaced to the UI. Decoupled from the
 *  wire NodeRecord so the contract stays firmware-neutral. */
export interface NodeView {
    /** Short-id used to address the node over the relay (stable per bond). */
    id: number
    /** Adapter-formatted human label (e.g. "Joystick 0x0007"; "Node 0x0007"
     *  when the kind is unknown). */
    label: string
    /** Raw device-type byte of the roster record; 0 when unknown. */
    personality: number
    /** What the node is, when the adapter can tell (see devices/types.ts). */
    kind?: DeviceKind
    /** Link is up right now. */
    online: boolean
    /** A crypto session is up and the node is online, so the device can seal
     *  control toward it now. Gate opening and owner-sealed actions (unpair) on
     *  this, not on `online`: a node can be heard before its session resumes. */
    secured: boolean
    /** The node's stable identity as the device reports it (hex), for keying
     *  per-node state across re-pairs; absent when the device does not know it
     *  (a bond older than the identity). `id` can change on a re-pair. */
    deviceId?: string
    /** The node's identity uid (hex), the same value its own USB or BLE link
     *  reports, so one physical device lists once (usb-ids plan Q21). Absent
     *  until read, and for firmware without the identity verb. */
    uid?: string
    /** Node is bonded to the dongle (vs. a transient sighting). */
    bonded: boolean
    /** Last-seen signal strength in dBm (0 when unknown). */
    rssi: number
    /** Mesh hops to reach the node (0 = direct child of the dongle). */
    hopCount: number
    /** The node holds the §5 master (MAIN) election role. Exactly one bonded node
     *  is master in a cluster; false for every node until one reports a role. */
    isMaster: boolean
    /** Raw §5 election-role low byte (0 = unknown); `isMaster` is the decoded bit. */
    nodeRole: number
    /** Its place in a multi-part keyboard, decoded from the role the node
     *  reports: the `coordinator` merges its `follower`s and talks to the host;
     *  `standalone` works alone. Absent until the node reports a role. A
     *  coordinator with no follower in the roster is a keyboard on its own. */
    clusterRole?: NodeClusterRole
    /** The charge it last reported; absent until it reports one (a node with
     *  no battery never does). */
    battery?: BatteryState
}

/** A cluster member reached through its coordinator's CLUSTER.RELAY
 *  (universal device model §7.3), as surfaced to the UI. */
export interface MemberView {
    /** Its identity uid (hex): the same value its own USB or BLE link reports. */
    uid: string
    /** Its cluster short-id, the relay's address for it. */
    shortId: number
    /** The coordinator it is reached through: 0 = the device itself, else the
     *  coordinator's node short-id behind the dongle. */
    via: number
    /** What it is, from the host functions it serves. */
    kind?: DeviceKind
    /** Its side (0 left, 1 right; 0xff unknown). */
    side: number
    /** "major.minor.patch". */
    firmwareVersion: string
    /** The charge it last reported; absent when unknown. */
    battery?: BatteryState
    /** How its coordinator reaches it; absent for a link byte this client
     *  does not know. */
    link?: MemberLink
    /** Its coordinator serves CLUSTER.REKEY (its manifest lists it). */
    rekeyable: boolean
    /** Its coordinator serves CLUSTER.FORGET (its manifest lists it). */
    forgettable: boolean
}

/** A member's link to its coordinator: the node bus, an ESB or a BLE peer port. */
export type MemberLink = 'wired' | 'esb' | 'ble'

export interface MembersApi {
    /** The cluster members reachable through this device: a coordinator's own
     *  members, or on a dongle those of every connected coordinator node. */
    list(): Promise<MemberView[]>
    /** Open member `uid`, every call nested in its coordinator's relay. A member
     *  with control auth on opens read-only (a sealed frame does not fit the
     *  relay); otherwise edits go through. The view borrows this transport. */
    open(uid: string): Promise<KeyboardService>
    /** After the user removes a member: the coordinator (`via`, 0 = this
     *  device) makes a new cluster key and sends it to the members left
     *  (CLUSTER.REKEY, sealed). Only an image that makes its own key serves it
     *  (it lists the verb in its manifest); rejects off the coordinator. */
    rekey(via?: number): Promise<void>
    /** Drop member `shortId` from the coordinator's roster (`via`, 0 = this
     *  device; CLUSTER.FORGET, sealed). CLUSTER_FORGET_PEER (0xFFFF) names the
     *  peer link's member, linked or not. Rejects with a message to show when
     *  the member is still online over a wire or several hops, or is unknown. */
    forget(shortId: number, via?: number): Promise<void>
    /** Forget the coordinator's peer-link member whether it is on or off
     *  (FORGET of CLUSTER_FORGET_PEER): the way to remove a peer GET_MEMBERS
     *  does not list. */
    forgetPeer(via?: number): Promise<void>
    /** Which of REKEY / FORGET the coordinator (`via`, 0 = this device) serves,
     *  from its manifest: an Advanced menu shows them with no member listed. */
    capabilities(via?: number): Promise<{ rekey: boolean; forget: boolean }>
}

export interface NodesApi {
    /** Enumerate the nodes reachable through this device. Empty for a
     *  directly-attached (non-dongle) device. */
    list(): Promise<NodeView[]>

    /** Open a view of one node, every call relayed to it. A mouse or a joystick
     *  gets the service it has on its own transport, editable through the relay.
     *  A keyboard is **read-only** (`capabilities.readOnly === true`, every
     *  editing call throws): its changes need the sealed relay session, which is
     *  not proven on hardware yet. */
    open(id: number): Promise<KeyboardService>

    /** Open (or close) the dongle's pairing window so a new node can bond — the
     *  remote equivalent of the physical pairing button. Resolves to the window
     *  state; rejects when the roster is full (all pipes bonded). */
    openPairWindow(open?: boolean): Promise<boolean>

    /** Unbond a node by id, clearing a stale dongle bond so its pipe is free to
     *  re-pair. Rejects on an unknown id. */
    forgetNode(id: number): Promise<void>

    /** Tell a node to forget its dongle bond and re-arm for a fresh pair
     *  (owner-sealed COMMON.UNPAIR_RADIO, §19). Establishes a node session over
     *  the relay, then sends the sealed verb. Rejects on a failed handshake or a
     *  refused seal. The relayed-seal data plane is HW-proof-pending. */
    unpairRadio(id: number): Promise<void>

    /** Wipe the dongle's entire bond table (recovery for stale bonds that
     *  forgetNode can't reach). Resolves to the number of pipes unbonded. */
    clearAllBonds(): Promise<number>

    /** Set (or query, when `enabled` is omitted) the dongle's USB keystroke
     *  routing: true = the NKRO interface, false = the boot 6KRO interface
     *  (default, BIOS-safe). Persists on the dongle across reboots. Resolves to
     *  the current state. */
    setNkro(enabled?: boolean): Promise<boolean>

    /** Read the dongle's radio link stats: the live hop map with per-channel
     *  packet-error counters, each channel's last verdict and a generation
     *  counter. Idempotent read for a diagnostics view. */
    getLinkStats(): Promise<RadioLinkStats>

    /** Move every connected node to new channels: the failing ones replaced
     *  (omit `channels`), or an explicit map. The receiver never changes them
     *  on its own (nodes remember them); it rolls a change out a channel at a
     *  time. Rejects while a change runs or on a refused list. */
    changeChannels(channels?: number[]): Promise<RadioChannelChange>

    /** Read the dongle's raw radio pipe table: every pipe bonded or not, plus
     *  the pairing-window state — the diagnosis view behind `list()` (incomplete
     *  bonds, stuck pairing reservations, control leases). Idempotent read. */
    getPipeTable(): Promise<RadioPipeTable>
}

// pattern-check: skip — two plain DTO interfaces mirroring the wire reply;
// structural typing bridges the firmware adapters, no GoF abstraction.
/** One radio hop-map slot: the RF channel and its packet-error window so far
 *  (counters reset each verdict window). */
export interface RadioChannelStat {
    channel: number
    ok: number
    fail: number
    /** Failure % of the last full window, or null before the first verdict. */
    lastFailPercent: number | null
}

/** Radio link diagnostics for a multi-node receiver (NodesApi.getLinkStats). */
export interface RadioLinkStats {
    /** Hop-map generation — bumps (mod 256) once per changed channel. */
    mapGeneration: number
    /** Replacement candidates outside the active map. */
    poolCount: number
    /** Samples per channel before a verdict. */
    window: number
    /** Failure percentage over which a channel counts as bad. */
    failPercent: number
    /** A channel change is still rolling out. */
    changeInProgress: boolean
    channels: RadioChannelStat[]
}

/** A started channel change (NodesApi.changeChannels). */
export interface RadioChannelChange {
    /** Channels that will change; 0 = nothing to change. */
    planned: number
    /** Map generation once done. */
    mapGeneration: number
    /** The map being rolled out. */
    channels: number[]
}

// pattern-check: skip — plain DTO interfaces mirroring the pipe-table wire
// reply, same idiom as RadioLinkStats above; no GoF abstraction.
/** One raw radio pipe slot (NodesApi.getPipeTable). Unlike a NodeView this
 *  includes unbonded/incomplete slots. */
export interface RadioPipeEntry {
    pipe: number
    bonded: boolean
    /** Crypto session resumed. */
    session: boolean
    /** Radio-live right now. */
    online: boolean
    /** Short-id assigned (a bond mid-pair has none yet). */
    hasId: boolean
    /** Control lease held. */
    leased: boolean
    shortId: number
    deviceType: number
    nodeRole: number
    /** Control-lease owner: 0 = USB host, 1 = BLE host, null = none. */
    ctrlOwner: number | null
    hops: number
}

/** Raw pipe-table diagnostics for a multi-node receiver. */
export interface RadioPipeTable {
    pairWindowOpen: boolean
    /** Pipe reserved for an in-flight pair, or null. */
    pairPipe: number | null
    pipes: RadioPipeEntry[]
}

// Pattern check: Facade (Tier 1) — applied — the §N4b-3 cluster-diagnostics
// surface (role snapshot + live role-transition events) behind one optional
// service member, sibling of keyTest/nodes. The renderer reads `service.cluster`
// once instead of threading the relay RPC + the RUCP event pump.

/** Re-exported so a consumer imports the whole cluster surface (facade + its
 *  wire DTOs) from one entry point. */
export type {
    ClusterDiag,
    ClusterPeer,
    RoleEvent,
} from './clients/remappr/protocol'

export interface ClusterApi {
    /** Snapshot this node's cluster role plus each node-bus peer's advertised
     *  role status (COMMON.GET_CLUSTER_DIAG §N4b-3). Idempotent read for the
     *  diagnostics view. */
    getDiag(): Promise<ClusterDiag>

    /** Subscribe to live cluster role-transition events. Returns a disposer; the
     *  wire SUBSCRIBE_EVENTS(ROLE) is sent on the first listener and UNSUBSCRIBE
     *  when the last one leaves. The event fires only on a *runtime* role change
     *  — the config-blob role is boot-only — so on current firmware the feed
     *  stays quiet until the §6 election (N5) lands. */
    onRoleChanged(cb: (e: RoleEvent) => void): () => void
}

/** Re-exported alongside ClusterDiag so a consumer imports the unicode surface
 *  (facade + its wire DTO) from one entry point. */
export type { UnicodeModeState } from './clients/remappr/protocol'

export interface UnicodeApi {
    /** Read the selected host input method plus the methods this node can type
     *  (KEYBOARD.GET_UNICODE_MODE §5.2-E). Idempotent read. */
    getMode(): Promise<UnicodeModeState>

    /** Select the method (KEYBOARD.SET_UNICODE_MODE). The node persists it across
     *  reboots. A method outside the reported `supported` set is rejected by the
     *  device — there is no HID report carrying a codepoint, so it types a per-OS
     *  keystroke sequence the host must already be configured for, and guessing
     *  an unknown one would inject garbage. */
    setMode(mode: number): Promise<void>
}

// pattern-check: skip — DTO + facade interfaces beside NodesApi / UnicodeApi; the
// remappr adapter is the Facade that backs them.
/** A device config read back from the device (DeviceConfigApi.read). */
export interface DeviceConfigSnapshot {
    /** The active config as a device document; a device with no stored config
     *  reads as a document with no settings (every field on its default). */
    config: ConfigDevice
    /** The active config_version (0 when none is stored). */
    configVersion: number
    /** A pushed config is stored and active (false: running on defaults). */
    stored: boolean
}

/** The config of a device that is not a keyboard (a dongle or a mouse), read and
 *  pushed as a `remappr.device` document; or the pointer and gamepad settings of
 *  a keyboard, where `write` saves its staged keymap edits too. */
export interface DeviceConfigApi {
    /** Which device this is; a pushed document must name the same one. */
    readonly personality: ConfigDevice['personality']
    /** False on a node reached through a dongle: the app does not write through
     *  the relay yet, so `write` rejects there. */
    readonly writable: boolean
    /** Read the active config back from the device. */
    read(): Promise<DeviceConfigSnapshot>
    /** Validate, compile and push `config` (write, validate, commit). The device
     *  applies it at once and drops any live override (SET_NKRO, SET_DPI, …)
     *  made under the previous config. Resolves to the new config_version. */
    write(config: ConfigDevice): Promise<number>
    /** Staged edits of the document, shared by every editor of this device (the
     *  controls facade and the settings panels): `service.commit()` writes it,
     *  `discardChanges()` drops it. Absent = edit through `write()` only (or a
     *  read-only view). */
    readonly draft?: DeviceConfigDraft
}

// pattern-check: skip — interface of the staged device document, beside DeviceConfigApi.
/** The device document as it will be written by the next `commit()`. */
export interface DeviceConfigDraft {
    /** The staged document; null until the device has been read. */
    get(): ConfigDevice | null
    /** Stage `config` (validated when committed). */
    set(config: ConfigDevice): void
    /** The staged document changed (a set, a discard, a commit re-read). */
    onChanged(cb: (config: ConfigDevice) => void): () => void
}

/** Re-exported with MouseMotionApi so a consumer imports the facade and its wire
 *  DTO from one entry point. */
export type { MotionConfig } from './clients/remappr/protocol'

/** A mouse's live motion controls (MOUSE namespace). A live change holds until
 *  the next pushed config, and survives a reboot until then. */
export interface MouseMotionApi {
    /** False on a read-only view. */
    readonly writable: boolean
    /** The sensor's DPI range and step, and the DPI, acceleration profile and
     *  scroll mode in force. */
    getConfig(): Promise<MotionConfig>
    /** Set the DPI; the device refuses one outside its range. */
    setDpi(dpi: number): Promise<void>
    /** 0 = flat, 1 = the config's acceleration curve. */
    setAccelProfile(profile: number): Promise<void>
    /** 0 = normal, 1 = inverted wheel. */
    setScrollMode(mode: number): Promise<void>
}

/** Re-exported with ReportRateApi, like MotionConfig above. */
export type { RateLimits } from './clients/remappr/protocol'

/** The rate reports go to the host at. A change applies at once and stays. */
export interface ReportRateApi {
    /** False on a read-only view. */
    readonly writable: boolean
    /** The rates on offer, the link ceilings and the rate in force. */
    get(): Promise<RateLimits>
    /** Ask for `hz`; resolves to the rate the device applied. */
    set(hz: number): Promise<number>
}

/** Re-exported with JoystickApi so a consumer imports the facade and its wire
 *  DTOs from one entry point. */
export type {
    AxisConfig,
    AxisConfigEntry,
    AxisState,
} from './clients/remappr/protocol'

/** A CALIBRATE step: begin (sweep the stick round its rim and let it go from
 *  each side), centre (it rests), finish (apply and store), cancel, reset (the
 *  board default), undo (back to the calibration the last finish, reset or
 *  undo replaced, until the joystick restarts). */
export type JoystickCalStep =
    'begin' | 'centre' | 'finish' | 'cancel' | 'reset' | 'undo'

/** A stick and the two analog inputs it reads (X, then Y). */
export interface JoystickStick {
    readonly controlId: string
    readonly name: string
    readonly x: number
    readonly y: number
}

/** How a live axis map moves an input: inverted, and radial (with its
 *  partner input, one round stick). */
export interface JoystickAxisFlags {
    readonly invert: boolean
    readonly radial?: boolean
}

/** Deadzones a finished calibration suggests for one control, in the device
 *  editor's units (StickBinding): inner = centre deadzone %, outer =
 *  saturation % (100 = the whole travel). A field it measured nothing for is
 *  absent. */
export interface DeadzoneSuggestion {
    readonly controlId: string
    readonly inner?: number
    readonly outer?: number
}

// Pattern check: Facade (Tier 1) — extended — same optional-facade idiom as MouseMotionApi above.
/** A joystick's live controls (JOYSTICK namespace, provisional). The axis map
 *  and deadzones set here are live tweaks: the next saved config replaces
 *  them. Calibration belongs to the unit and stays across configs. */
export interface JoystickApi {
    /** False on a read-only view. */
    readonly writable: boolean
    /** Each analog input's raw count and report value, the buttons, the hat. */
    getState(): Promise<AxisState>
    /** Each analog input's axis, curve, deadzones and calibration. */
    getConfig(): Promise<AxisConfig>
    /** The sticks the joystick declares, with the inputs each reads. */
    sticks(): readonly JoystickStick[]
    /** One calibration step on one input, or on every input when `input` is
     *  omitted. Rejects a step out of turn (finish before a centre, too
     *  narrow a sweep). Finish resolves to the deadzones the capture
     *  suggests, per control ([] for the other steps, or when the firmware
     *  measures none). */
    calibrate(
        step: JoystickCalStep,
        input?: number,
    ): Promise<readonly DeadzoneSuggestion[]>
    /** Live: put `input` on report axis `out` (0..5, null = off). */
    setAxisMap(
        input: number,
        out: number | null,
        flags: JoystickAxisFlags,
    ): Promise<void>
    /** Live: the input's deadzones, percent (inner + outer < 100). */
    setDeadzone(input: number, inner: number, outer: number): Promise<void>
}

/** A RUN_PROCEDURE step: begin (phase 1), next (end the phase in hand),
 *  cancel (stop; a stored result stays), reset (forget the stored result). */
export type SensorProcedureStep = 'begin' | 'next' | 'cancel' | 'reset' | 'undo'

/** A procedure's progress. `phase` counts from 1 while it runs (0 else);
 *  `progress` / `total` are what a counting phase has done (0 / 0 when the
 *  phase does not count). `ok` is the result once done or failed.
 *  `hasResult` says a result is stored now (one kept from an earlier run
 *  reads idle with it set), so the options the procedure gates are accepted;
 *  absent when the device does not say. */
export interface SensorProcedureStatus {
    readonly state: 'idle' | 'running' | 'done' | 'failed'
    readonly phase: number
    readonly progress: number
    readonly total: number
    readonly ok: boolean
    readonly hasResult?: boolean
}

/** A live reading, by its {@link SensorMetricSpec} name. */
export interface SensorReading {
    readonly name: string
    readonly value: number
    readonly max: number
}

// Pattern check: Facade (Tier 1) — extended — same optional-facade idiom as MouseMotionApi / JoystickApi above.
/** A device's sensors (SENSOR namespace, provisional): what each has, live
 *  changes, procedures and readings. A setting set here is a live preview:
 *  the next saved config replaces it. A procedure's result belongs to the
 *  unit and stays across configs. Settings and procedures are named as their
 *  descriptors name them. */
/** Values this computer shows on the device's screens (time, CPU, media,
 *  text). Each value expires on the device when it is not refreshed (a few
 *  seconds; the time a day), so a closed app leaves "--" instead of a stale
 *  number. Keys are named as the registry names them (`time`, `cpu`,
 *  `mediaTitle`, `user0`...). */
export interface HostValuesApi {
    /** The keys the device's saved screens show: push only those. */
    keys(): Promise<string[]>
    /** Push one value: a number, a text (up to 64 bytes), or a time (shown
     *  in this computer's local time, ticking on by itself). */
    set(key: string, value: number | string | Date): Promise<void>
    /** Forget every value. */
    clear(): Promise<void>
}

/** One display of the device: its part and its panel as built. */
export interface ScreenPanel {
    /** Its part index (a document's `displays[].part`). */
    readonly part: number
    readonly model: string
    /** Pixels as built, before the part's rotation. */
    readonly width: number
    readonly height: number
    /** The part as it describes itself (its settings: brightness, ...). */
    readonly info: SensorInfo
}

/** A value a screen widget can show, by its document name. */
export interface ScreenSourceInfo {
    readonly name: string
    readonly label: string
    /** The device's own value, or one this computer pushes. */
    readonly from: 'device' | 'host'
}

/** A value drawn in a preview: a number, a text, or (the time) a Date. */
export type ScreenPreviewValue = number | string | Date

export interface ScreenRenderOpts {
    width: number
    height: number
    /** The part's rotation code (clockwise quarter turns). */
    rotation?: number
    invert?: boolean
    /** A source's value by document name; undefined draws as the device
     *  draws a missing value. */
    values?: (source: string) => ScreenPreviewValue | undefined
}

export interface ScreenBox {
    x: number
    y: number
    w: number
    h: number
}

// Pattern check: Facade (Tier 1) — extended — same optional-facade idiom as HostValuesApi / SensorApi: one surface an adapter may or may not implement, gated by presence.
/** What the device's displays can show and how they draw it, so an editor
 *  can offer the right values and preview a page pixel for pixel. */
export interface ScreensApi {
    /** The device's displays (none = []). */
    displays(): Promise<readonly ScreenPanel[]>
    /** Every value a widget can show. */
    readonly sources: readonly ScreenSourceInfo[]
    /** Widest / tallest picture a widget holds. */
    readonly imageMax: number
    /** The size widgets see on a w x h panel turned `rotation`. */
    logicalSize(width: number, height: number, rotation: number): { width: number; height: number }
    /** A page as the panel shows it: width x height bytes, 1 = lit. */
    render(page: ConfigScreenPage | undefined, opts: ScreenRenderOpts): Uint8Array
    /** Panel pixel -> the logical pixel it shows. */
    panelToLogical(
        px: number,
        py: number,
        opts: { width: number; height: number; rotation: number },
    ): { x: number; y: number }
    /** A widget's box -> where it lands on the panel. */
    panelBox(box: ScreenBox, opts: { width: number; height: number; rotation: number }): ScreenBox
    /** RGBA pixels -> a picture widget's `image` (1-bit, dithered unless
     *  `dither` is false; `invert` lights the dark parts). */
    image(
        rgba: ArrayLike<number>,
        width: number,
        height: number,
        opts?: { dither?: boolean; invert?: boolean },
    ): NonNullable<ConfigScreenWidget['image']>
    /** What the device would refuse, with paths into `displays`. */
    problems(displays: readonly ConfigDisplay[]): { path: (string | number)[]; message: string }[]
}

export interface SensorApi {
    /** False on a read-only view. */
    readonly writable: boolean
    /** Each sensor and everything it describes, with the values in force. */
    getSensors(): Promise<readonly SensorInfo[]>
    /** Live: set one setting. Resolves to the value the hardware took (an INT
     *  snaps to what its registers hold). Rejects a value out of range, a
     *  personality's setting, or an option that needs a procedure first. */
    setSetting(
        sensor: number,
        name: string,
        value: SensorSettingValue,
        channel?: number,
    ): Promise<SensorSettingValue>
    /** One step of a procedure; resolves to its status after the step.
     *  Rejects a step out of turn. `channel` 'all' runs a per-channel
     *  procedure on every channel at once. */
    runProcedure(
        sensor: number,
        name: string,
        step: SensorProcedureStep,
        channel?: number | 'all',
    ): Promise<SensorProcedureStatus>
    getProcedureStatus(
        sensor: number,
        name: string,
        channel?: number | 'all',
    ): Promise<SensorProcedureStatus>
    /** The live readings (of one channel). Rejects while a procedure holds
     *  the sensor. */
    getMetrics(
        sensor: number,
        channel?: number,
    ): Promise<readonly SensorReading[]>
    /** What a finished procedure suggests for the part's own settings, by
     *  setting name (an axis calibration's deadzones); empty when it measured
     *  none or the firmware cannot say. */
    getSuggestions(
        sensor: number,
        name: string,
        channel?: number,
    ): Promise<readonly { name: string; value: number }[]>
}

// Pattern check: Facade (Tier 1) — extended — same optional-facade idiom as
// EncoderApi / MouseMotionApi / SideloadApi above: one surface an adapter may
// or may not implement, gated by presence.
/** A device driven as a set of controls (buttons, sticks, triggers, a sensor …)
 *  rather than a keymap: a mouse, a gamepad, a flight stick, an unknown HID
 *  device. The app renders `getModel()` and edits through the rest.
 *
 *  Capability is presence: a method the adapter leaves out is a thing it cannot
 *  do (no `setBinding` = read-only device; no `addProfile` = fixed profiles). */
export interface ControlsApi {
    /** Where the controls are and what they are. */
    getModel(): Promise<DeviceModel>
    /** The actions, outputs and binding fields this adapter honours. */
    getCatalog(): Promise<ControlsCatalog>
    /** At least one profile; a device without profiles reports one. */
    getProfiles(): Promise<{
        profiles: readonly DeviceProfile[]
        activeId: string
    }>
    getBindings(profileId: string): Promise<DeviceBindings>
    /** Absent = read-only (a generic HID device, a keyboard behind a dongle). Follows
     *  `capabilities.saveMode`: 'none' keeps the edit for the session, 'manual'
     *  stages it until `commit()` (`discardChanges()` reverts it and fires
     *  onChanged), 'automatic' writes it at once. Names the profile so an undo
     *  lands on the profile it was made in. */
    setBinding?(
        profileId: string,
        controlId: string,
        binding: ControlBinding,
    ): Promise<void>
    selectProfile?(profileId: string): Promise<void>
    addProfile?(name: string): Promise<DeviceProfile>
    renameProfile?(profileId: string, name: string): Promise<void>
    /** Changes not made through this client's setBinding (discard, reset, a
     *  profile switched on the device). */
    onChanged(cb: (change: ControlsChange) => void): () => void
    /** Live input. The adapter starts reading on the first listener and stops
     *  after the last one leaves. Absent = no live readout. */
    onInput?(cb: (frame: ControlInputFrame) => void): () => void
    /** The drawn layout can be replaced (and is remembered for this device).
     *  Absent = the device's layout is fixed. */
    readonly layout?: ControlsLayoutApi
}

// pattern-check: skip — interface of the layout-override facade, beside ControlsApi.
/** Replace where a device's controls are drawn — for a device that reports its
 *  inputs but not their positions. A layout may move, resize, rename and
 *  reshape the controls; it must keep every control and its kind. Changing it
 *  fires `onChanged({ type: 'model' })`. */
export interface ControlsLayoutApi {
    /** Use `model` as the layout from now on; rejects one that does not fit. */
    apply(model: DeviceModel): Promise<void>
    /** Back to the layout the device reported (or the generic one). */
    reset(): Promise<void>
    /** A layout was applied (so `reset` has something to undo). */
    overridden(): boolean
}

export type { NodeButtonLayer, NodeButtonMapApi }
/** CLUSTER.GET_INFO's key facts (device JSON v2 F7). */
export interface ClusterKeyStatus {
    /** The app makes the key (app mode); it writes one to the coordinator. */
    appMakes: boolean
    /** This device holds a key. */
    held: boolean
    /** This device is the coordinator now. */
    coordinator: boolean
    /** Nodes in the cluster, this one included. */
    nodes: number
}

export interface KeyboardService {
    readonly deviceInfo: DeviceInfo
    readonly capabilities: Capabilities
    /** Device capacity + feature limits from GET_LIMITS (§7.4.1). Present only on
     *  remappr devices that answered GET_LIMITS; `featureBitmask` drives the app's
     *  firmware-capability warnings (see config/capabilityWarnings). Undefined on
     *  other firmwares and pre-limits devices. */
    readonly limits?: Limits
    /** What the device is, in the firmware personality vocabulary (see
     *  devices/types.ts). Omitted = keyboard. The app lands a device with
     *  {@link controls} on the device editor; otherwise `'dongle'` lands on the
     *  node roster, `'mouse'` on the mouse settings page and a keyboard on the
     *  keymap editor. A behind-dongle node view takes the node's own kind, never
     *  `'dongle'`. */
    readonly kind?: DeviceKind
    /** The device as a set of controls with per-control bindings — mice,
     *  gamepads, flight sticks, generic HID devices. Present = the app opens the
     *  device editor. */
    readonly controls?: ControlsApi
    /** Config of a device that is not a keyboard (dongle, mouse): read it back and
     *  push a new one. Present when the device has a config store. Also present
     *  on a keyboard with a pointer or a gamepad (`personality` is then
     *  `'keyboard'`): the `mouse` and `joystick` sections only, staged and saved
     *  with its keymap. Its presence does not say what the device is: see
     *  {@link kind}. */
    readonly device?: DeviceConfigApi
    /** Live pointer controls; present on a mouse, and on a keyboard with a
     *  pointer (a trackball). */
    readonly motion?: MouseMotionApi
    /** Live joystick controls and calibration; present on a joystick, and on a
     *  keyboard with gamepad controls. */
    readonly joystick?: JoystickApi
    /** The report rate of a keyboard with a pointer. A mouse sets its own
     *  through {@link controls}. */
    readonly reportRate?: ReportRateApi
    /** The device's sensors: settings, procedures, readings. Present when the
     *  firmware serves them. */
    readonly sensor?: SensorApi
    /** Values this computer pushes for the device's screens. Present when
     *  the firmware serves them. */
    readonly hostValues?: HostValuesApi
    /** What the device's screens can show and how they draw. Present when
     *  the firmware draws screens from its config. */
    readonly screens?: ScreensApi
    /** Identifiers to match this device against community device items
     *  (`scheme:value`). Each client declares its own; absent = none. */
    readonly identity?: IdentityApi

    getLockState(): Promise<LockState>

    /** Unlock the device. For 'actions' locks this drives an interactive flow
     *  (the user holds keys) and reports progress; for 'editor' locks the device
     *  unlocks itself and state arrives via onLockStateChanged. */
    unlock(opts?: UnlockOptions): Promise<void>

    onLockStateChanged(cb: (state: LockState) => void): () => void

    listActionTypes(): Promise<ActionType[]>

    buildKeyAction(kind: string, params: number[]): KeyAction

    /** Unified canonical catalog filtered by codec.supports(). PR 1 optional;
     *  promoted to required after every adapter ships a codec (PR 2). */
    listKeyCatalog?(): Promise<KeyCatalog>

    /** Strategy reference. Adapters expose codec for cross-firmware encode/decode. */
    codec?: KeycodeCodec

    getKeymap(): Promise<Keymap>

    getPhysicalLayouts(): Promise<{
        layouts: import('./types').PhysicalLayout[]
        activeLayoutId: number
    }>

    setKey(layerId: number, position: number, action: KeyAction): Promise<void>

    setKeys(updates: KeyUpdate[]): Promise<void>

    /** Whether this firmware can bind `action` over its protocol, judged locally
     *  from what the device already told us — no round trip. Lets bulk writers
     *  (profile restore) skip a doomed `setKey` instead of aborting on its error.
     *
     *  Absent = "assume yes": callers must still handle a rejected write. An
     *  implementation must never be stricter than the device, or it would silently
     *  drop bindings the keyboard would have accepted. */
    canSetAction?(action: KeyAction): boolean

    encoders?: EncoderApi
    sliders?: SliderApi
    dynamic?: DynamicEntriesApi
    macros?: MacroApi
    /** CRUD over every behavior collection (macros, composites, rules,
     *  dictionaries) on one canonical draft with stable references, deletion
     *  preview and undo. Lands on commit(). Absent = fixed-slot editing only
     *  through {@link macros} / {@link dynamic}. */
    readonly behaviorEditing?: BehaviorEditingApi
    /** Layered button map on an engine-capable mouse or joystick. Staged with
     *  the device settings and saved by {@link commit}. */
    readonly buttons?: NodeButtonMapApi
    /** Live switch-matrix readout for the Key Test view. Present only when the
     *  firmware can report raw matrix state over the wire; absent firmwares fall
     *  back to OS-event press detection. */
    keyTest?: KeyTestApi
    wireless?: WirelessApi
    rgb?: RgbApi
    advanced?: AdvancedApi
    /** Hardware default-layer reporting (Keychron Mac/Win DIP). Named `layerControl`
     *  to avoid colliding with adapters' internal keymap `layers`. */
    layerControl?: LayersApi
    /** Behind-dongle node roster (present on dongle devices; `list()` is empty for
     *  a directly-attached keyboard). Keyboard views are read-only today. */
    nodes?: NodesApi
    /** Cluster members reachable through this device (a coordinator, or a dongle
     *  with coordinator nodes); absent on member views and other firmware. */
    members?: MembersApi
    /** Cluster diagnostics + live role-transition events (§N4b-3). Present only on
     *  a directly-attached node whose firmware wired a cluster-diag source
     *  (Cap.CLUSTER_DIAG); omitted on dongles and read-only node views. */
    cluster?: ClusterApi
    /** Host input method a `&unicode` binding types its codepoint with (§5.2-E).
     *  Present only on a node whose firmware wired unicode ops (Cap.UNICODE);
     *  omitted on dongles and on firmware predating the verbs. */
    unicode?: UnicodeApi

    addLayer(): Promise<Layer>

    removeLayer(layerId: number): Promise<void>

    renameLayer(layerId: number, name: string): Promise<void>

    moveLayer(startIndex: number, destIndex: number): Promise<void>

    restoreLayer(layerId: number, atIndex: number): Promise<Layer>

    setActivePhysicalLayout(layoutId: number): Promise<Keymap>

    /** Optional: swap to a sideloaded/registry-fetched VIA-style keyboard def.
     *  Throws on matrix-mismatch or pendingChanges. Adapters that don't expose
     *  this capability omit it. Prefer driving this through the neutral
     *  {@link sideload} facade — the app must not own a firmware's file format. */
    applyLayout?(def: import('./kle/parser').ParsedKeyboardDef): Promise<void>

    /** Optional: ingest firmware-specific sources (a VIA board definition, a ZMK
     *  `.keymap` file, …) behind a neutral surface. The adapter declares which
     *  formats it takes and does the parsing itself, so the app renders a button
     *  per format and never imports a per-firmware parser. */
    readonly sideload?: SideloadApi

    /** Optional: things the user should know about how this connection was
     *  made — e.g. the client had to fall back to a reduced mode. The app shows
     *  each once, right after connect. Absent or empty = nothing to say. */
    readonly connectNotices?: readonly ConnectNotice[]

    /** Optional: raise runtime keymap edits back into the owning config. Present
     *  only on firmwares whose runtime projects from a config the adapter also
     *  holds. */
    readonly configBridge?: ConfigBridgeApi

    commit(): Promise<void>

    /** Device JSON v2 F7 app mode: write a new random cluster key to this
     *  device, the coordinator, which hands it to every member. Present on
     *  firmware that saves configs guarded; it refuses a device that is not an
     *  app-mode coordinator. The app keeps no copy of the key. */
    rotateClusterKey?(): Promise<void>

    /** Who makes this device's cluster key and whether it holds one, from
     *  CLUSTER.GET_INFO; null without the CLUSTER namespace. The app calls
     *  rotateClusterKey() on a keyless app-mode coordinator with members. */
    clusterKeyStatus?(): Promise<ClusterKeyStatus | null>

    discardChanges(): Promise<void>

    resetSettings(): Promise<void>

    hasPendingChanges(): boolean

    refreshPendingChanges(): Promise<boolean>

    onPendingChangesChanged(cb: (pending: boolean) => void): () => void

    subscribe(cb: (notification: AdapterNotification) => void): () => void

    exportConfig(): Promise<ExportedFile[]>

    /** Optional: raw `remappr.keymap` JSON this device seeds the config editor
     *  from — the source-of-truth document the download modal compiles per
     *  firmware. Demo/mock devices ship a seed; real adapters omit it until
     *  raise-from-runtime (config ← live keymap) lands. */
    getConfigSource?(): Promise<string | null>

    onClosed(cb: (reason?: unknown) => void): () => void

    disconnect(): Promise<void>
}
