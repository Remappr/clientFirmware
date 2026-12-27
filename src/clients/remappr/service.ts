// Pattern check: Adapter (Tier 1) — extended — RemapprKeyboardService backs the
// KeyboardService facade like MockKeyboardService / QmkKeyboardService, wrapping
// the live sealed control RPC + the decoded config (source of truth) as the
// editor's keyboard model. Config-as-source-of-truth: device read → decode →
// lower to a neutral editing buffer; edits mutate the buffer; commit raises →
// compiles → seals the blob back.
import { REMAPPR_SLIDER_MAPS } from '../../config/compilers/remappr/slider'
import {
    activeLayoutSource,
    createIdentity,
    usbIdentifier,
    type IdentityApi,
} from '@firmware/identity'
import { filterCatalogByCodec } from '../../catalog/filter'
import type { KeyCatalog } from '../../catalog/types'
import type {
    Capabilities,
    ClusterApi,
    DeviceConfigApi,
    DynamicEntriesApi,
    EncoderApi,
    FirmwareBehaviorFlags,
    KeyboardService,
    JoystickApi,
    KeyTestApi,
    MacroApi,
    MouseMotionApi,
    MembersApi,
    NodesApi,
    ReportRateApi,
    HostValuesApi,
    ScreensApi,
    SensorApi,
    SliderApi,
    UnicodeApi,
    ClusterKeyStatus,
} from '../../service'
import type {
    ActionType,
    AdapterNotification,
    DeviceInfo,
    EncoderAction,
    ExportedFile,
    KeyAction,
    Keymap,
    KeyUpdate,
    Layer,
    LockState,
    PhysicalLayout,
    SliderAction,
} from '../../types'
import type { DeviceKind, SensorInfo } from '../../devices/types'
import { ProtocolError } from '../../errors'
import { type FwInfo, getFwInfo } from './fwInfo'
import {
    type CanonAutocorrectEntry,
    type CanonConditionalLayer,
    type ConfigAutocorrect,
    type CanonHoldTapDef,
    type CanonMacro,
    type CanonModMorph,
    type CanonTapDance,
    type ConfigDefaults,
    type ConfigKeymap,
    type ConfigNode,
    serializeKeymap,
} from '../../config'
import { buildRemapprBlob, withPlacedActions } from '../../config/compilers/remappr'
import { MATRIX_FIELDS } from '../../config/compilers/remappr/matrix'
import { type DeviceCaps, preflightConfigBlob } from '../../config/preflight'

import {
    buildRemapprActionTypes,
    buildRemapprKeyAction,
    relabelLayer,
    REMAPPR_KIND_MACRO,
    REMAPPR_KIND_MOD_MORPH,
    REMAPPR_KIND_TAP_DANCE,
    REMAPPR_KIND_TRANSPARENT,
} from './actions'
import { remapprCodec } from './codec'
import type { ConfigEditingApi } from '../../configEditing'
import {
    lowerConfigToNeutral,
    raiseNeutralToConfig,
    withKnobSlots,
    withSliderSlots,
} from './configBridge'
import {
    actionsToMacro,
    callTargets,
    comboToEntry,
    entryToTapDance,
    isRichTapDance,
    macroBlockedReason,
    macroToActions,
    tapDanceToEntry,
} from './dynamicBridge'
import type { RemapprRpc } from './rpc'
import type { BehaviorCollection, BehaviorLimit } from '../../behaviorEditing'
import {
    alignKeys,
    type BehaviorDoc,
    type EntityKeys,
    initKeys,
    type Snapshot,
} from './behaviorDocument'
import { collectionAvailable, collectionTables, compilerLimits } from './editorLimits'
import type { UsageReport } from '../../config/compilers/remappr/usage'
import { RemapprBehaviorEditing } from './behaviorEditing'
import {
    ConflictError,
    planPreserve,
    pushGuarded,
    readConfigRevision,
    readPrivateCalls,
    refusedVerb,
    type ConfigRevision,
    type PreserveEntry,
    type RevisionRef,
} from './preserve'
import {
    baseRevision,
    blobIndices,
    expectedRevision,
    hiddenCalls,
    privateMaps,
    type PrivateCalls,
    viewOf,
} from './privateSave'
import { saveQueue } from './saveQueue'
import type { NodeBlocks } from '../../config/positions'
import type { AxesLayout } from './axesLayout'
import { buildNodeSettingsApi, checkNodeSettings } from './nodeSettings'
import type { ClusterKeyPlan } from '../../config/compilers/remappr/carry'
import { readBlobFrames } from '../../config/compilers/remappr/decode'
import { TableId } from '../../config/compilers/remappr/blobWriter'
import {
    BEHAVIOR_FAMILIES,
    type BehaviorFamilies,
    type TableLimitRecord,
    BLOB_ALIGN,
    ClusterVerb,
    Cmd,
    CommonVerb,
    Feature,
    LEGACY_SEALED_CHUNK,
    type Limits,
    type LinkLimitKnob,
    Namespace,
    parseClusterInfo,
    type ClusterInfo,
    parseDeviceInfo,
    parseLinkLimits,
    powerCapability,
    Status,
} from './protocol'

/**
 * The Capabilities.behaviors flags for a keyboard's built-in behavior families
 * (GET_LIMITS bits 14-20). Null families — firmware that predates family
 * advertisement — has every family. A family built out also clears the
 * older flags for what it owns: leader (sequences) and auto shift (tap-hold).
 */
export function behaviorFlagsFor(families: BehaviorFamilies | null): FirmwareBehaviorFlags {
    const flags: FirmwareBehaviorFlags = {}
    for (const f of BEHAVIOR_FAMILIES) flags[f] = families?.[f] ?? true
    return { ...flags, leader: flags.sequences, autoShift: flags.tapHold }
}

export type { TableLimitRecord } from './protocol'
const FORMAT_VERSION_RESOURCE = 7

const RESOURCE_LABEL = ['entries', 'children', 'per entry', 'depth', 'recording slots', 'recording length', 'layer stack', 'format version']
const UNIT: BehaviorLimit['unit'][] = ['count', 'bytes', 'depth']

type NotificationHandler = (notification: AdapterNotification) => void
type PendingChangesHandler = (pending: boolean) => void
type ClosedHandler = (reason?: unknown) => void

export interface RemapprServiceDeps {
    rpc: RemapprRpc
    deviceInfo: DeviceInfo
    /** Decoded active config (source of truth); the editing buffer lowers from it. */
    config: ConfigKeymap
    /** Active blob config_version; the next commit pushes version+1. */
    configVersion: number
    layouts: PhysicalLayout[]
    activeLayoutId: number
    /** Max layer slots the blob reader accepts (from GET_KEYMAP_BOUNDS / default). */
    maxLayers: number
    limits?: Limits
    /** GET_TABLE_LIMITS records (KEYBOARD 0x47), when the device answered with a
     *  complete listing; absent = limits unknown (older firmware). Only a
     *  complete listing proves a table absent. */
    tableLimits?: readonly TableLimitRecord[]
    builtBehaviorIds?: ReadonlySet<number>
    /** Whole-device read-only (behind-dongle node view + the dongle itself): every
     *  edit throws and there is no keyTest. Does NOT decide transport ownership —
     *  see `sharesTransport`. */
    readOnly?: boolean
    /** Why the service is read-only, when it is not the behind-dongle default
     *  (e.g. the device's config could not be decoded). Every rejected edit
     *  throws this message, and `capabilities.readOnlyReason` carries it. */
    readOnlyReason?: string
    /** The config blob read off the device. commit() carries the tables the
     *  config does not model (sensor, display, slider, cluster key, per-layer
     *  RGB, unknown ids) from it into the blob it writes. */
    deviceBlob?: Uint8Array
    /** True when this service borrows another service's transport (a behind-dongle
     *  node view rides the dongle's RPC), so disconnect() must NOT tear it down.
     *  False/omitted for a service that owns its transport (a direct keyboard or
     *  the dongle itself), which closes it on disconnect. */
    sharesTransport?: boolean
    /** Device class surfaced to the renderer (`'dongle'` lands on the roster,
     *  `'mouse'` on the mouse page). */
    kind?: DeviceKind
    /** Device-document config facade — set on a dongle or mouse with a config
     *  store; omitted on a keyboard (its config is the keymap). */
    device?: DeviceConfigApi
    /** Live pointer controls — set on a keyboard that has a pointer. */
    motion?: MouseMotionApi
    /** Live gamepad controls and calibration — set on a keyboard that has a
     *  gamepad. */
    joystick?: JoystickApi
    /** Report rate — set where the firmware serves it. */
    reportRate?: ReportRateApi
    /** Where the pointer's and the gamepad's buttons start in the config's
     *  keys; set on a keyboard that has either, whose `device` is then a view
     *  of its node config (nodeSettings.ts). */
    blocks?: NodeBlocks
    /** Where the device keeps its analog inputs. */
    axes?: AxesLayout
    /** Behind-dongle roster facade — set on the dongle's own service, omitted on a
     *  node view (no nesting). */
    nodes?: NodesApi
    /** Cluster-members facade — set on a coordinator and on a dongle. */
    members?: MembersApi
    /** Cluster-diagnostics facade — set on a directly-attached node advertising
     *  Cap.CLUSTER_DIAG; omitted on the dongle and read-only node views. */
    cluster?: ClusterApi
    /** §8.5: the image's peer link is BLE; the "Pair Halves" action then carries
     *  the latency note (BLE_PEER_LATENCY_NOTE). */
    blePeer?: boolean
    /** §5.2-E unicode input-method facade — set on a directly-attached node
     *  advertising Cap.UNICODE; omitted otherwise. */
    unicode?: UnicodeApi
    /** Hardware caps word (GET_PERSONALITY_MAP), for its power hardware
     *  (battery, power off); omitted when the device reported none. */
    hwCaps?: number
    /** SENSOR facade — set where the firmware serves SENSOR (its parts: the
     *  battery, sensors); omitted otherwise. */
    sensor?: SensorApi
    /** Values this computer pushes for the screens; absent when the
     *  firmware does not serve the HOST namespace. */
    hostValues?: HostValuesApi
    /** What the screens can show and how they draw. */
    screens?: ScreensApi
}

/** Round `b` up to a multiple of `align` with zero padding (flash alignment). */
function padTo(b: Uint8Array, align: number): Uint8Array {
    const n = Math.ceil(b.length / align) * align
    if (n === b.length) return b
    const out = new Uint8Array(n)
    out.set(b)
    return out
}

export class RemapprKeyboardService
    implements KeyboardService, ConfigEditingApi
{
    public readonly deviceInfo: DeviceInfo
    /** USB ids and the layout's hash. The protocol reports no model id, so
     *  no remappr_model identifier yet. */
    public readonly identity: IdentityApi = createIdentity([
        () => usbIdentifier(this.deviceInfo),
        activeLayoutSource(() => this.getPhysicalLayouts()),
    ])
    public readonly capabilities: Capabilities
    /** `'dongle'` for the dongle's own service, `'mouse'` for a mouse;
     *  `'keyboard'` (default) otherwise. */
    public readonly kind: DeviceKind
    /** Device-document config (dongle); on a keyboard with a pointer or a
     *  gamepad, their settings in its own draft; omitted on any other. */
    public readonly device?: DeviceConfigApi
    /** Live pointer controls; present on a keyboard that has a pointer. */
    public readonly motion?: MouseMotionApi
    /** Live gamepad controls; present on a keyboard that has a gamepad. */
    public readonly joystick?: JoystickApi
    /** Report rate, where the firmware serves it. */
    public readonly reportRate?: ReportRateApi
    public readonly codec = remapprCodec
    /** Live matrix readout — direct devices only; a node's relayed input plane is
     *  unsupported, so read-only views omit it. */
    public readonly keyTest?: KeyTestApi
    /** Behind-dongle roster — present on the dongle's own service, omitted on a
     *  node view (a node has no nodes of its own). */
    public readonly nodes?: NodesApi
    /** Cluster members reachable through this device. */
    public readonly members?: MembersApi
    /** Cluster diagnostics + live role events (§N4b-3) — present on a directly-
     *  attached node advertising Cap.CLUSTER_DIAG; omitted otherwise. */
    private readonly blePeer: boolean
    public readonly cluster?: ClusterApi
    /** §5.2-E host input method for `&unicode` bindings — present on a directly-
     *  attached node advertising Cap.UNICODE; omitted otherwise. */
    public readonly unicode?: UnicodeApi
    /** Parts (battery, sensors) where the firmware serves SENSOR. */
    public readonly sensor?: SensorApi
    public readonly hostValues?: HostValuesApi
    public readonly screens?: ScreensApi
    // The parts' descriptions, read once when a commit first needs them
    // (descriptors are constant); a failed read is asked again next time.
    private partsRead: Promise<readonly SensorInfo[]> | null = null
    /** Read-only macro list (§24): the active config's macros surfaced to the
     *  Macros tab by their real DT names. Editing (setMacro) lands with the
     *  round-trip; for now `readonly: true`. */
    public readonly macros?: MacroApi
    /** Read-only dynamic entries (§24): tap-dance + combo surfaced to their tabs.
     *  Mod-morph has no tab (it shows on the bound key); set* reject for now. */
    public readonly dynamic?: DynamicEntriesApi
    /** Device limits (§7.4.1) incl. the feature bitmask that gates the config-blob
     *  editors. Sourced from GET_LIMITS at discovery; undefined on pre-limits fw.
     *  (Was accepted in deps but never assigned — the editors' feature gate stayed
     *  dark on real devices until this was wired.) */
    public readonly limits?: Limits
    /** Knob turns per layer: present on a writable keyboard with a knob (its
     *  input layout, or encoder bindings already in the blob). */
    public readonly encoders?: EncoderApi
    /** What each slider does per layer: present on a writable keyboard with a
     *  slider (its input layout, or slider bindings already in the blob). */
    public readonly sliders?: SliderApi

    private readonly rpc: RemapprRpc
    private readonly readOnly: boolean
    private readonly readOnlyReason: string
    /** Borrowed transport (node view) — disconnect() must not close it. */
    private readonly sharesTransport: boolean
    /** Decoded config = source of truth; updated only on a successful commit. */
    private config: ConfigKeymap
    private configVersion: number
    /** The blob the device holds, as far as this service knows: the one read at
     *  connect, then each one it commits. Source of the carried tables. */
    private deviceBlob?: Uint8Array
    private readonly sealedChunk: number

    private layers: Layer[] = []
    private layouts: PhysicalLayout[]
    private activeLayoutId: number
    private readonly keyCount: number
    private readonly encoderCount: number
    private readonly sliderCount: number
    private readonly maxLayers: number
    private nextLayerId = 0
    private pendingChanges = false
    private closed = false
    // Pending macro / tap-dance edits (§24), overlaid on `config` at commit so the
    // committed config stays the source of truth and discard reverts cleanly —
    // same contract as the neutral `layers` buffer. Keyed by pool index.
    private editedMacros = new Map<number, CanonMacro>()
    private editedTapDances = new Map<number, CanonTapDance>()
    // Pending config-blob defaults patch (§7.4.1 timing tail), overlaid on
    // `config.defaults` at commit — same discard/commit contract as the macro /
    // tap-dance edit maps. Config-blob backed → staged via the concrete-service
    // setConfigDefaults(), never the generic KeyboardService interface.
    private editedDefaults: Partial<ConfigDefaults> = {}
    // Pending custom hold-tap / mod-morph def edits, overlaid on their pool at
    // commit — same per-index contract as editedMacros. Config-blob backed →
    // staged via concrete-service setHoldTap/setModMorph, not the interface.
    private editedHoldTaps = new Map<number, CanonHoldTapDef>()
    private editedModMorphs = new Map<number, CanonModMorph>()
    // Pending conditional-(tri-)layer list edit, overlaid on
    // `config.conditionalLayers` at commit. Unlike the per-index def pools above,
    // tri-layers are a variable-length, name-referenced list the user authors from
    // scratch (add / remove / edit), so the overlay is a whole-list replacement
    // (null = no edit) — closer to editedDefaults than the per-index maps. Staged
    // via concrete-service setConditionalLayers(), not the generic interface.
    private editedConditionalLayers: CanonConditionalLayer[] | null = null
    // Pending autocorrect-dictionary edit (§5.2-E, TBL_AUTOCORRECT), overlaid on
    // `config.autocorrect` at commit. Whole-list like the tri-layers, with one
    // extra state to represent: an EMPTY list is not "no edit" — it is the
    // request to drop the device's dictionary — so `null` alone means unedited.
    private editedAutocorrect: ConfigAutocorrect | null = null
    // Pending whole-node config edit (§N4b role / §N4c forwardMode + cluster map),
    // accumulated as a patch and overlaid on `config.node` at commit — same
    // key-wise merge as editedDefaults, so an unedited node field (personality /
    // mouse) is preserved from device truth. Staged via concrete-service setNode().
    private editedNode: Partial<ConfigNode> = {}
    // Structural draft (behaviorEditing): the canonical document once a CRUD
    // step ran, with session-stable entity ids. Null = the committed config.
    // The per-index edit maps above fold into it on each step.
    private draft: Snapshot | null = null
    private committedKeys: EntityKeys
    private readonly tableLimits?: readonly TableLimitRecord[]
    private readonly builtBehaviorIds?: ReadonlySet<number>
    private measured?: { revision: number; usage?: UsageReport }
    /** Revision of the config the draft is based on (guarded save base);
     *  null after a commit the device did not confirm: reconnect first. */
    private revisionBase: RevisionRef | null
    /** GET_PRIVATE_CALLS of the redacted macros of `config`; null = not read. */
    private privateCalls: PrivateCalls = null
    private privateCallsState: 'idle' | 'loading' | 'failed' = 'idle'
    /** Whether the device takes guarded writes; unknown until a commit asks. */
    private guarded?: boolean
    /** Bumps on every edit; deletion previews and undo bind to it. */
    private draftRevision = 0
    private readonly queued = saveQueue()
    /** CRUD over every behavior collection (plan v3 §§4–5). */
    public readonly behaviorEditing: RemapprBehaviorEditing

    private readonly notificationListeners = new Set<NotificationHandler>()
    private readonly pendingChangesListeners = new Set<PendingChangesHandler>()
    private readonly editListeners = new Set<() => void>()
    private readonly blocks?: NodeBlocks
    private readonly axes?: AxesLayout
    private readonly closedListeners = new Set<ClosedHandler>()

    constructor(deps: RemapprServiceDeps) {
        this.rpc = deps.rpc
        this.readOnly = (deps.readOnly ?? false) || deps.readOnlyReason !== undefined
        this.readOnlyReason =
            deps.readOnlyReason ??
            'Read-only node view: editing a behind-dongle node is not yet ' +
                'supported (relayed-write is HW-proof-pending).'
        this.sharesTransport = deps.sharesTransport ?? false
        this.kind = deps.kind ?? 'keyboard'
        this.motion = deps.motion
        this.joystick = deps.joystick
        this.reportRate = deps.reportRate
        this.nodes = deps.nodes
        this.members = deps.members
        this.cluster = deps.cluster
        this.unicode = deps.unicode
        this.sensor = deps.sensor
        this.hostValues = deps.hostValues
        this.screens = deps.screens
        this.limits = deps.limits
        this.blePeer = deps.blePeer ?? false
        this.deviceInfo = deps.deviceInfo
        // Knob slots from the device's layout so its turns validate on export.
        const active = deps.layouts.find((l) => l.id === deps.activeLayoutId)
        this.config = withSliderSlots(
            withKnobSlots(deps.config, active?.encoders),
            active?.sliders,
        )
        this.configVersion = deps.configVersion
        this.committedKeys = initKeys(this.config)
        this.tableLimits = deps.tableLimits
        this.builtBehaviorIds = deps.builtBehaviorIds
        this.behaviorEditing = new RemapprBehaviorEditing({
            readOnly: this.readOnly,
            current: () => this.currentSnapshot(),
            replace: (next) => this.replaceDraft(next),
            revision: () => this.draftRevision,
            supported: (c) => this.collectionSupported(c),
            limits: (c) => this.collectionLimits(c),
            compile: (doc) => this.compileDiagnostics(doc),
            hiddenMacroCalls: (snap, key) => {
                this.loadPrivateCalls()
                return hiddenCalls(
                    this.privateCalls,
                    { macros: this.config.macros ?? [], keys: this.committedKeys.macros },
                    { macros: snap.doc.macros ?? [], keys: snap.keys.macros },
                    key,
                )
            },
        })
        this.deviceBlob = deps.deviceBlob
        this.blocks = deps.blocks
        this.axes = deps.axes
        this.device =
            deps.device ??
            (deps.blocks
                ? buildNodeSettingsApi({
                      name: this.deviceInfo.name,
                      writable: !this.readOnly,
                      staged: () => this.getNode(),
                      saved: () => ({
                          node: this.config.node ?? {},
                          configVersion: this.configVersion,
                          stored: this.deviceBlob !== undefined,
                      }),
                      stage: (patch) => this.setNode(patch),
                      commit: () => this.commit(),
                      onChanged: (cb) => {
                          this.editListeners.add(cb)
                          return () => {
                              this.editListeners.delete(cb)
                          }
                      },
                  })
                : undefined)
        this.revisionBase = baseRevision(deps.deviceBlob)
        this.layouts = deps.layouts
        this.activeLayoutId = deps.activeLayoutId
        this.maxLayers = Math.max(
            deps.maxLayers,
            deps.config.layers.length || 1,
        )
        this.keyCount = deps.config.layers[0]?.bindings.length ?? 0
        this.sliderCount = this.base.keyboard.sliders?.length ?? 0
        this.encoderCount = Math.max(
            0,
            ...deps.layouts.map((l) => l.encoders?.length ?? 0),
            ...deps.config.layers.map((l) => l.encoders?.length ?? 0),
        )
        // Legacy sealed (0xE1) data plane is 32 blob-bytes/chunk; the universal
        // path's smaller max_sealed_chunk (16) does not apply to direct writes.
        this.sealedChunk = LEGACY_SEALED_CHUNK

        // Battery / power off from the hw caps; its timeouts are node.power.
        const power = powerCapability(deps.hwCaps)
        this.capabilities = {
            lock: 'none',
            rename: !this.readOnly,
            notifications: false,
            reorderLayers: !this.readOnly,
            variableLayerCount: !this.readOnly,
            exportFormats: ['remappr.keymap.json'],
            // Edits raise into a config blob that `commit()` writes + validates on
            // the device; the write can fail, so it's a manual Save (unless the
            // node is read-only, where the UI hides editing via `readOnly`).
            saveMode: 'manual',
            // Remappr firmware owns its persistence: the committed config blob is
            // written durably to device storage as a first-class feature.
            persistence: true,
            maxLayers: this.maxLayers,
            behaviors: behaviorFlagsFor(this.limits?.families ?? null),
            readOnly: this.readOnly,
            ...(deps.readOnlyReason ? { readOnlyReason: deps.readOnlyReason } : {}),
            ...(power ? { power } : {}),
        }

        this.seedLayersFromConfig()

        // pattern-check: skip — facade literal like keyTest below
        if (!this.readOnly && this.encoderCount > 0) {
            this.encoders = {
                setEncoder: async (layerId, encoderIdx, direction, action) => {
                    this.setEncoder(layerId, encoderIdx, direction, action)
                },
            }
        }
        if (!this.readOnly && this.sliderCount > 0) {
            this.sliders = {
                maps: REMAPPR_SLIDER_MAPS,
                setSlider: async (layerId, slot, slider) => {
                    this.setSlider(layerId, slot, slider)
                },
            }
        }

        // Key-Test: legacy 0xE0 INPUT events → the set of pressed positions. Direct
        // devices only — the rpc here is the shared dongle channel, so a relayed
        // node view omits keyTest (a node's input events don't ride it).
        if (!this.readOnly) {
            this.keyTest = {
                onMatrixState: (cb) => {
                    const pressed = new Set<number>()
                    return this.rpc.subscribeInput((ie) => {
                        if (ie.pressed) pressed.add(ie.inputId)
                        else pressed.delete(ie.inputId)
                        cb(new Set(pressed))
                    })
                },
            }
        }

        // pattern-check: skip — facade object literals mirroring keyTest/nodes;
        // the class is already the Adapter/Facade declared in the file header.
        // Dynamic entries (§24): surface the decoded macros + composites read-only
        // so the Macros / Tap-Dance / Combo tabs render real names. Editing lands
        // with the round-trip; until then every set* rejects.
        // pattern-check: skip — facade method bodies delegating to dynamicBridge
        this.macros = {
            getCount: () => this.base.macros?.length ?? 0,
            readonly: this.readOnly,
            // Call needs firmware feature bit 24; the compile refuses it too.
            actionKinds: [
                'tap',
                'down',
                'up',
                'delay',
                'text',
                'pause',
                ...((this.limits?.featureBitmask ?? 0) & Feature.MACRO_CALL
                    ? (['call'] as const)
                    : []),
            ],
            callTargets: (idx) => this.macroCallTargets(idx).allowed,
            excludedCallTargets: (idx) => this.macroCallTargets(idx).excluded,
            description: (idx) => this.macroAt(idx)?.description,
            editBlockedReason: (idx) => {
                const m = this.base.macros?.[idx]
                return m ? macroBlockedReason(m) : null
            },
            // §24 named macros surfaced as key-assignable tiles: the picker
            // lists these by their real DT names in the Macros tab.
            listNames: () => (this.base.macros ?? []).map((m) => m.id),
            // The binding a picker click emits for macro #idx. The kind
            // constant is Remappr's own and stays here — the app just forwards
            // whatever ref it is handed.
            macroRef: (index) => ({
                kind: REMAPPR_KIND_MACRO,
                params: [index],
            }),
            getMacro: async (idx) => {
                const m = this.macroAt(idx)
                if (!m) throw new ProtocolError(`No macro at index ${idx}`)
                return macroToActions(m)
            },
            setMacro: async (idx, actions) => {
                this.assertWritable()
                const m = this.base.macros?.[idx]
                if (!m) throw new ProtocolError(`No macro at index ${idx}`)
                // Steps the editor can't show (param forwarding, tap-time
                // overrides) would be lost on save — refuse, as for tap-dances.
                if (macroBlockedReason(m)) {
                    throw new ProtocolError(
                        `Macro "${m.id}" has steps this editor can't change; edit it as JSON instead.`,
                    )
                }
                this.editedMacros.set(idx, actionsToMacro(m, actions))
                this.markPending(true)
            },
        }
        this.dynamic = {
            getCounts: () => ({
                tapDance: this.base.tapDances?.length ?? 0,
                combo: this.base.combos?.length ?? 0,
                keyOverride: 0, // out of §24 scope; not surfaced as a tab yet
            }),
            getTapDance: async (idx) => {
                const td = this.tapDanceAt(idx)
                if (!td) throw new ProtocolError(`No tap-dance at index ${idx}`)
                return tapDanceToEntry(td)
            },
            setTapDance: async (idx, entry) => {
                this.assertWritable()
                const td = this.base.tapDances?.[idx]
                if (!td) throw new ProtocolError(`No tap-dance at index ${idx}`)
                // Rich composites (nested / >2 taps) can't round-trip the 4-slot
                // editor — refuse rather than silently drop the extra steps (§24).
                if (isRichTapDance(td)) {
                    throw new ProtocolError(
                        `Tap-dance "${td.id}" is too complex to edit here ` +
                            '(nested or multi-tap); edit it as JSON instead.',
                    )
                }
                this.editedTapDances.set(idx, entryToTapDance(td.id, entry))
                this.markPending(true)
            },
            getCombo: async (idx) => {
                const c = this.base.combos?.[idx]
                if (!c) throw new ProtocolError(`No combo at index ${idx}`)
                return comboToEntry(c)
            },
            setCombo: async () => {
                throw new ProtocolError('Editing combos is not yet supported')
            },
            getKeyOverride: async () => {
                throw new ProtocolError('Key overrides are not surfaced yet')
            },
            setKeyOverride: async () => {
                throw new ProtocolError(
                    'Editing key overrides is not yet supported',
                )
            },
        }

        this.rpc.onClosed((reason) => this.fireClosed(reason))
    }

    /** Call targets for macro #idx over the macros with pending edits applied. */
    private macroCallTargets(idx: number): ReturnType<typeof callTargets> {
        const all = this.base.macros?.map((m, i) => this.macroAt(i) ?? m) ?? []
        const self = all[idx]
        return self ? callTargets(all, self.id) : { allowed: [], excluded: [] }
    }

    /** The base the pending edits overlay: the CRUD draft, else device truth. */
    private get base(): BehaviorDoc {
        return this.draft?.doc ?? this.config
    }

    /** The whole live document (layers + every pending edit) with its ids. */
    private currentSnapshot(): Snapshot {
        const doc: BehaviorDoc = raiseNeutralToConfig(this.layers, this.withEdits(this.base))
        return { doc, keys: alignKeys(doc, this.draft?.keys ?? this.committedKeys) }
    }

    /** Make `next` the draft: fold the edit maps into it and re-lower the
     *  layers, keeping each layer's id so the app's handles stay valid. */
    private replaceDraft(next: Snapshot): void {
        this.assertWritable()
        this.draft = next
        this.clearEdits()
        const ids = this.layers.map((l) => l.id)
        this.seedLayersFromConfig()
        this.layers = this.layers.map((l, i) => ({ ...l, id: ids[i] ?? l.id }))
        this.nextLayerId = Math.max(this.nextLayerId, ...ids.map((id) => id + 1))
        this.markPending(true)
    }

    private collectionSupported(c: BehaviorCollection): boolean | undefined {
        return collectionAvailable(c, this.builtBehaviorIds, this.tableLimits, this.limits?.families)
    }

    private collectionLimits(c: BehaviorCollection): BehaviorLimit[] | undefined {
        const table = collectionTables[c]
        if (!this.tableLimits || table === undefined) return undefined
        // Every tab reads the same compiled draft. A validation failure should
        // still allow a user to open and repair it.
        if (this.measured?.revision !== this.draftRevision) {
            const revision = this.draftRevision
            try {
                const { usage } = buildRemapprBlob(this.currentSnapshot().doc, {
                    configVersion: this.configVersion + 1,
                    ...this.nodeParts(),
                    ...(this.deviceBlob ? { carryFrom: this.deviceBlob } : {}),
                    preserveRedacted: this.guarded !== false,
                    tableLimits: compilerLimits(this.tableLimits),
                    limits: { featureBitmask: this.limits?.featureBitmask ?? 0 },
                })
                this.measured = { revision, usage }
            } catch {
                this.measured = { revision }
            }
        }
        const measures = this.measured.usage?.resources
        return this.tableLimits
            .filter((r) => r.table === table && r.resource !== FORMAT_VERSION_RESOURCE)
            .sort((a, b) => a.resource - b.resource)
            .map((r) => {
                const m = measures?.find((x) => x.table === table && x.resource === r.resource)
                return {
                    resource: r.resource,
                    label: m?.label ?? RESOURCE_LABEL[r.resource] ?? `resource ${r.resource}`,
                    unit: UNIT[r.unit] ?? 'count',
                    max: r.max,
                    used: m?.used ?? null,
                }
            })
    }

    private compileDiagnostics(doc: BehaviorDoc) {
        try {
            return buildRemapprBlob(doc, {
                configVersion: this.configVersion + 1,
                ...this.nodeParts(),
                ...(this.deviceBlob ? { carryFrom: this.deviceBlob } : {}),
                // shortcut: assumes a guarded device until a commit learns otherwise;
                // a legacy device then refuses the redacted macro at commit.
                preserveRedacted: this.guarded !== false,
                tableLimits: compilerLimits(this.tableLimits),
                limits: { featureBitmask: this.limits?.featureBitmask ?? 0 },
            }).diagnostics
        } catch (e) {
            return [{ level: 'error' as const, message: (e as Error).message, path: [] }]
        }
    }

    /** Read GET_PRIVATE_CALLS for every redacted macro of the committed
     *  config once; listeners re-read when it lands. A failure keeps the
     *  delete preview refusing until the next commit or reconnect. */
    private loadPrivateCalls(): void {
        if (this.readOnly || this.privateCallsState !== 'idle' || this.privateCalls) return
        const macros = this.config.macros ?? []
        const idx = blobIndices(macros)
        const wanted = macros.flatMap((m, i) => (m._redacted && idx[i] != null ? [idx[i]!] : []))
        if (wanted.length === 0) return
        this.privateCallsState = 'loading'
        const config = this.config
        void (async () => {
            const calls = new Map<number, number[]>()
            for (const m of wanted) {
                calls.set(m, await readPrivateCalls((c, a) => this.writeCall(c, a), m))
            }
            return calls
        })().then(
            (calls) => {
                if (this.config !== config) return // committed meanwhile: stale indices
                this.privateCalls = calls
                this.privateCallsState = 'idle'
                this.behaviorEditing.refresh()
            },
            () => {
                if (this.config === config) this.privateCallsState = 'failed'
                this.behaviorEditing.refresh()
            },
        )
    }

    /** What the compile needs to know of a keyboard with a pointer or a gamepad:
     *  the same the load read its config with. */
    private nodeParts(): { blocks?: NodeBlocks; axes?: AxesLayout } {
        return {
            ...(this.blocks ? { blocks: this.blocks } : {}),
            ...(this.axes ? { axes: this.axes } : {}),
        }
    }

    /** Refuse a changed stick setting the device has no place for: the compile
     *  only warns and would keep the old one. */
    private checkSticks(next: ConfigKeymap): void {
        const shaping = (c: ConfigKeymap, input: number): string => {
            const a = c.node?.joystick?.axes?.find((x) => x.input === input)
            return JSON.stringify([!!a?.invert, !!a?.radial, a?.curve ?? 'linear', a?.inner ?? 0, a?.outer ?? 0])
        }
        for (const { input } of next.node?.joystick?.axes ?? []) {
            if (this.axes?.locate(input) || shaping(next, input) === shaping(this.config, input)) continue
            throw new ProtocolError(
                `The config was not saved: this device does not say where stick input ${input} is, so its ` +
                    'invert, curve and deadzones cannot be changed',
            )
        }
    }

    /** Reject every edit on a read-only (behind-dongle node) view. */
    private assertWritable(): void {
        if (this.readOnly) throw new ProtocolError(this.readOnlyReason)
    }

    /* ── editing buffer ─────────────────────────────────────────────────── */

    /** The macro at `idx` with any pending edit applied (read path). */
    private macroAt(idx: number): CanonMacro | undefined {
        return this.editedMacros.get(idx) ?? this.base.macros?.[idx]
    }

    private tapDanceAt(idx: number): CanonTapDance | undefined {
        return this.editedTapDances.get(idx) ?? this.base.tapDances?.[idx]
    }

    /** Resolve a composite binding's display name from its pool (§24) so a
     *  freshly bound macro / tap-dance / mod-morph shows its real name on the
     *  keycap, not "#<index>". Non-composite kinds (and out-of-range indices)
     *  return undefined; labelFor then ignores the field. */
    private compositeName(kind: string, params: number[]): string | undefined {
        const idx = params[0] ?? 0
        if (kind === REMAPPR_KIND_MACRO) return this.macroAt(idx)?.id
        if (kind === REMAPPR_KIND_TAP_DANCE) return this.tapDanceAt(idx)?.id
        if (kind === REMAPPR_KIND_MOD_MORPH) {
            return this.base.modMorphs?.[idx]?.id
        }
        return undefined
    }

    /** `base` with pending macro / tap-dance / defaults / hold-tap / mod-morph
     *  edits overlaid (for commit/export). */
    private withEdits(base: ConfigKeymap): ConfigKeymap {
        const hasDefaultEdits = Object.keys(this.editedDefaults).length > 0
        const hasNodeEdits = Object.keys(this.editedNode).length > 0
        if (
            this.editedMacros.size === 0 &&
            this.editedTapDances.size === 0 &&
            this.editedHoldTaps.size === 0 &&
            this.editedModMorphs.size === 0 &&
            this.editedConditionalLayers === null &&
            this.editedAutocorrect === null &&
            !hasDefaultEdits &&
            !hasNodeEdits
        ) {
            return base
        }
        return {
            ...base,
            ...(base.macros
                ? {
                      macros: base.macros.map(
                          (m, i) => this.editedMacros.get(i) ?? m,
                      ),
                  }
                : {}),
            ...(base.tapDances
                ? {
                      tapDances: base.tapDances.map(
                          (t, i) => this.editedTapDances.get(i) ?? t,
                      ),
                  }
                : {}),
            ...(base.holdTaps
                ? {
                      holdTaps: base.holdTaps.map(
                          (h, i) => this.editedHoldTaps.get(i) ?? h,
                      ),
                  }
                : {}),
            ...(base.modMorphs
                ? {
                      modMorphs: base.modMorphs.map(
                          (m, i) => this.editedModMorphs.get(i) ?? m,
                      ),
                  }
                : {}),
            ...(this.editedConditionalLayers
                ? { conditionalLayers: this.editedConditionalLayers }
                : {}),
            ...(this.editedAutocorrect
                ? { autocorrect: this.editedAutocorrect }
                : {}),
            ...(hasDefaultEdits
                ? { defaults: { ...base.defaults, ...this.editedDefaults } }
                : {}),
            ...(hasNodeEdits
                ? { node: { ...base.node, ...this.editedNode } }
                : {}),
        }
    }

    private clearEdits(): void {
        this.editedMacros = new Map()
        this.editedTapDances = new Map()
        this.editedDefaults = {}
        this.editedHoldTaps = new Map()
        this.editedModMorphs = new Map()
        this.editedConditionalLayers = null
        this.editedAutocorrect = null
        this.editedNode = {}
    }

    /** Make `next` the draft while it is being saved, so an edit made meanwhile
     *  lands on top of it. Returns the undo for a save that failed. */
    private foldEdits(next: Snapshot): () => void {
        const {
            draft,
            editedMacros,
            editedTapDances,
            editedDefaults,
            editedHoldTaps,
            editedModMorphs,
            editedConditionalLayers,
            editedAutocorrect,
            editedNode,
        } = this
        this.draft = next
        this.clearEdits()
        return () => {
            this.draft = draft
            this.editedMacros = editedMacros
            this.editedTapDances = editedTapDances
            this.editedDefaults = editedDefaults
            this.editedHoldTaps = editedHoldTaps
            this.editedModMorphs = editedModMorphs
            this.editedConditionalLayers = editedConditionalLayers
            this.editedAutocorrect = editedAutocorrect
            this.editedNode = editedNode
        }
    }

    private seedLayersFromConfig(): void {
        const { layers } = lowerConfigToNeutral(this.base)
        this.nextLayerId = 0
        this.layers = layers.map((l) => ({
            id: this.nextLayerId++,
            name: l.name,
            keys: l.keys,
            ...this.encoderFiller(l.encoders),
            ...this.sliderFiller(l.sliders),
        }))
    }

    /** `sliders` sized to the device's sliders, null (as on the base layer)
     *  where the blob has none; nothing on a keyboard without sliders. A
     *  runtime layer always carries it then, so a cleared slot raises as none. */
    private sliderFiller(have: readonly (SliderAction | null)[] = []): {
        sliders?: (SliderAction | null)[]
    } {
        if (this.sliderCount === 0) return {}
        return {
            sliders: Array.from(
                { length: this.sliderCount },
                (_, i) => have[i] ?? null,
            ),
        }
    }

    /** `encoders` sized to the device's knobs, unbound where the blob has
     *  none; nothing on a keyboard without knobs. */
    private encoderFiller(have: readonly EncoderAction[] = []): {
        encoders?: EncoderAction[]
    } {
        if (this.encoderCount === 0) return {}
        const none = (): KeyAction =>
            buildRemapprKeyAction(
                REMAPPR_KIND_TRANSPARENT,
                [],
                this.layerNames(),
            )
        return {
            encoders: Array.from(
                { length: this.encoderCount },
                (_, i) => have[i] ?? { cw: none(), ccw: none() },
            ),
        }
    }

    /** One knob direction on one layer (0 = clockwise). Marks pending. */
    private setEncoder(
        layerId: number,
        encoderIdx: number,
        direction: 0 | 1,
        action: KeyAction,
    ): void {
        this.assertWritable()
        const idx = this.layerIndexById(layerId)
        if (idx < 0) throw new ProtocolError(`Unknown layer id: ${layerId}`)
        if (encoderIdx < 0 || encoderIdx >= this.encoderCount) {
            throw new ProtocolError(`Encoder out of range: ${encoderIdx}`)
        }
        const layer = this.layers[idx]
        const encoders = (
            layer.encoders ?? this.encoderFiller().encoders!
        ).slice()
        const built = buildRemapprKeyAction(
            action.kind,
            action.params,
            this.layerNames(),
            action.label?.modifiers,
            this.compositeName(action.kind, action.params),
        )
        const cur = encoders[encoderIdx]!
        encoders[encoderIdx] =
            direction === 0
                ? { cw: built, ccw: cur.ccw }
                : { cw: cur.cw, ccw: built }
        this.layers[idx] = { ...layer, encoders }
        this.markPending(true)
    }

    /** What slider `slot` does on one layer (null = as on the base layer).
     *  Marks pending. */
    private setSlider(
        layerId: number,
        slot: number,
        slider: SliderAction | null,
    ): void {
        this.assertWritable()
        const idx = this.layerIndexById(layerId)
        if (idx < 0) throw new ProtocolError(`Unknown layer id: ${layerId}`)
        if (slot < 0 || slot >= this.sliderCount) {
            throw new ProtocolError(`Slider out of range: ${slot}`)
        }
        const layer = this.layers[idx]
        const sliders = this.sliderFiller(layer.sliders).sliders!
        sliders[slot] = slider && this.builtSlider(slider)
        this.layers[idx] = { ...layer, sliders }
        this.markPending(true)
    }

    /** A slider's up / down built like any key action (so they raise). */
    private builtSlider(s: SliderAction): SliderAction {
        const build = (a: KeyAction): KeyAction =>
            buildRemapprKeyAction(
                a.kind,
                a.params,
                this.layerNames(),
                a.label?.modifiers,
                this.compositeName(a.kind, a.params),
            )
        return {
            ...s,
            ...(s.up ? { up: build(s.up) } : {}),
            ...(s.down ? { down: build(s.down) } : {}),
        }
    }

        private layerNames(): string[] {
        return this.layers.map((l) => l.name)
    }

    private layerIndexById(layerId: number): number {
        return this.layers.findIndex((l) => l.id === layerId)
    }

    private makeFiller(): KeyAction[] {
        return Array.from({ length: this.keyCount }, () =>
            buildRemapprKeyAction(
                REMAPPR_KIND_TRANSPARENT,
                [],
                this.layerNames(),
            ),
        )
    }

    private markPending(pending: boolean): void {
        this.draftRevision++
        if (this.pendingChanges !== pending) {
            this.pendingChanges = pending
            for (const cb of this.pendingChangesListeners) cb(pending)
        }
        for (const cb of [...this.editListeners]) cb()
    }

    /* ── lock (auth happens at connect → always unlocked) ───────────────── */

    async getLockState(): Promise<LockState> {
        return 'not-applicable'
    }

    async unlock(): Promise<void> {
        /* the control-auth handshake already ran during connect() */
    }

    onLockStateChanged(): () => void {
        return () => undefined
    }

    /* ── action catalog ─────────────────────────────────────────────────── */

    async listActionTypes(): Promise<ActionType[]> {
        return buildRemapprActionTypes(
            this.maxLayers,
            this.limits?.families ?? null,
            this.blePeer,
        )
    }

    buildKeyAction(kind: string, params: number[]): KeyAction {
        return buildRemapprKeyAction(
            kind,
            params,
            this.layerNames(),
            undefined,
            this.compositeName(kind, params),
        )
    }

    async listKeyCatalog(): Promise<KeyCatalog> {
        return filterCatalogByCodec(this.codec)
    }

    /* ── keymap read ────────────────────────────────────────────────────── */

    async getKeymap(): Promise<Keymap> {
        const names = this.layerNames()
        return {
            layers: this.layers.map((l) => ({
                id: l.id,
                name: l.name,
                keys: relabelLayer(l.keys, names),
                ...(l.encoders
                    ? {
                          encoders: l.encoders.map((e) => {
                              const [cw, ccw] = relabelLayer(
                                  [e.cw, e.ccw],
                                  names,
                              )
                              return { cw: cw!, ccw: ccw! }
                          }),
                      }
                    : {}),
                ...(l.sliders
                    ? { sliders: l.sliders.map((b) => b && relabelSlider(b, names)) }
                    : {}),
            })),
            availableLayers: Math.max(0, this.maxLayers - this.layers.length),
            activeLayoutId: this.activeLayoutId,
            layouts: this.layouts.map((l) => ({ ...l })),
        }
    }

    async getPhysicalLayouts(): Promise<{
        layouts: PhysicalLayout[]
        activeLayoutId: number
    }> {
        return {
            layouts: this.layouts.map((l) => ({ ...l })),
            activeLayoutId: this.activeLayoutId,
        }
    }

    /* ── keymap edits (in-memory; pushed on commit) ─────────────────────── */

    async setKey(
        layerId: number,
        position: number,
        action: KeyAction,
    ): Promise<void> {
        this.assertWritable()
        const idx = this.layerIndexById(layerId)
        if (idx < 0) throw new ProtocolError(`Unknown layer id: ${layerId}`)
        if (position < 0 || position >= this.keyCount) {
            throw new ProtocolError(`Position out of range: ${position}`)
        }
        const layer = this.layers[idx]
        const next = layer.keys.slice()
        next[position] = buildRemapprKeyAction(
            action.kind,
            action.params,
            this.layerNames(),
            action.label?.modifiers,
            // Persist the composite's real name in the buffer so relabelLayer
            // (getKeymap / layer ops) keeps it across a re-render (§24).
            this.compositeName(action.kind, action.params),
        )
        this.layers[idx] = { ...layer, keys: next }
        this.markPending(true)
    }

    async setKeys(updates: KeyUpdate[]): Promise<void> {
        for (const u of updates)
            await this.setKey(u.layerId, u.position, u.action)
    }

    async addLayer(): Promise<Layer> {
        this.assertWritable()
        if (this.layers.length >= this.maxLayers) {
            throw new ProtocolError('Max layers reached')
        }
        const layer: Layer = {
            id: this.nextLayerId++,
            name: `Layer ${this.layers.length}`,
            keys: this.makeFiller(),
            ...this.encoderFiller(),
            ...this.sliderFiller(),
        }
        this.layers.push(layer)
        this.markPending(true)
        return { ...layer, keys: relabelLayer(layer.keys, this.layerNames()) }
    }

    async removeLayer(layerId: number): Promise<void> {
        this.assertWritable()
        const idx = this.layerIndexById(layerId)
        if (idx < 0) throw new ProtocolError(`Unknown layer id: ${layerId}`)
        if (this.layers.length <= 1) {
            throw new ProtocolError('Cannot remove the only layer')
        }
        this.layers.splice(idx, 1)
        this.markPending(true)
    }

    async renameLayer(layerId: number, name: string): Promise<void> {
        this.assertWritable()
        const idx = this.layerIndexById(layerId)
        if (idx < 0) throw new ProtocolError(`Unknown layer id: ${layerId}`)
        this.layers[idx] = { ...this.layers[idx], name }
        this.markPending(true)
    }

    async moveLayer(startIndex: number, destIndex: number): Promise<void> {
        this.assertWritable()
        if (
            startIndex < 0 ||
            startIndex >= this.layers.length ||
            destIndex < 0 ||
            destIndex >= this.layers.length
        ) {
            throw new ProtocolError(
                `moveLayer indices out of range: ${startIndex} -> ${destIndex}`,
            )
        }
        const [moved] = this.layers.splice(startIndex, 1)
        this.layers.splice(destIndex, 0, moved)
        this.markPending(true)
    }

    async restoreLayer(layerId: number, atIndex: number): Promise<Layer> {
        this.assertWritable()
        const layer: Layer = {
            id: layerId,
            name: `Restored ${layerId}`,
            keys: this.makeFiller(),
        }
        const clamped = Math.max(0, Math.min(atIndex, this.layers.length))
        this.layers.splice(clamped, 0, layer)
        this.nextLayerId = Math.max(this.nextLayerId, layerId + 1)
        this.markPending(true)
        return { ...layer, keys: relabelLayer(layer.keys, this.layerNames()) }
    }

    async setActivePhysicalLayout(layoutId: number): Promise<Keymap> {
        if (!this.layouts.some((l) => l.id === layoutId)) {
            throw new ProtocolError(`Unknown layout id: ${layoutId}`)
        }
        this.activeLayoutId = layoutId
        return this.getKeymap()
    }

    /* ── commit / discard (sealed config push) ──────────────────────────── */

    /* ── config-blob defaults (§7.4.1 timing tail) ──────────────────────────
     * Remappr-specific: these settings live in the config blob, so the API is on
     * the concrete service, NOT the generic KeyboardService interface (ZMK / QMK
     * / Keychron have no config-blob defaults to leak onto). Edits stage into
     * `editedDefaults` and land on the next commit(), same as macro edits. */

    /** The active defaults with any pending edit applied — read path for a UI
     *  editor (device-truth defaults merged with unsaved staged changes). */
    getConfigDefaults(): ConfigDefaults {
        return { ...this.base.defaults, ...this.editedDefaults }
    }

    /** Stage a defaults patch, overlaid on the committed defaults at the next
     *  commit(). A key set to `undefined` drops its pending edit (reverts to the
     *  committed value); set 0 to force the firmware default. Marks pending so
     *  Save lights up; discard/reset clear it like any other edit. */
    setConfigDefaults(patch: Partial<ConfigDefaults>): void {
        this.assertWritable()
        for (const key of Object.keys(patch) as (keyof ConfigDefaults)[]) {
            const value = patch[key]
            if (value === undefined) delete this.editedDefaults[key]
            else this.editedDefaults[key] = value
        }
        this.markPending(true)
    }

    /* ── custom hold-tap / mod-morph defs (config-blob pools) ────────────────
     * Same concrete-only rationale as config defaults: these behavior-definition
     * pools live in the blob, so the setters are on RemapprKeyboardService, not
     * the generic KeyboardService interface. A patch merges onto the def at `idx`
     * and lands on the next commit(). */

    /** The custom hold-tap defs, device-truth merged with any staged edit. */
    getHoldTaps(): CanonHoldTapDef[] {
        return (this.base.holdTaps ?? []).map(
            (h, i) => this.editedHoldTaps.get(i) ?? h,
        )
    }

    /** Stage a patch onto the hold-tap def at `idx` (flavor / timing / flags),
     *  applied at the next commit(). Throws if `idx` is out of range. */
    setHoldTap(idx: number, patch: Partial<CanonHoldTapDef>): void {
        this.assertWritable()
        const cur = this.editedHoldTaps.get(idx) ?? this.base.holdTaps?.[idx]
        if (!cur)
            throw new ProtocolError(`no hold-tap definition at index ${idx}`)
        this.editedHoldTaps.set(idx, { ...cur, ...patch })
        this.markPending(true)
    }

    /** The mod-morph defs, device-truth merged with any staged edit. */
    getModMorphs(): CanonModMorph[] {
        return (this.base.modMorphs ?? []).map(
            (m, i) => this.editedModMorphs.get(i) ?? m,
        )
    }

    /** Stage a patch onto the mod-morph def at `idx` (mods / keepMods), applied
     *  at the next commit(). Throws if `idx` is out of range. */
    setModMorph(idx: number, patch: Partial<CanonModMorph>): void {
        this.assertWritable()
        const cur =
            this.editedModMorphs.get(idx) ?? this.base.modMorphs?.[idx]
        if (!cur)
            throw new ProtocolError(`no mod-morph definition at index ${idx}`)
        this.editedModMorphs.set(idx, { ...cur, ...patch })
        this.markPending(true)
    }

    /* ── conditional (tri-)layers (§44.3) ───────────────────────────────────
     * Same concrete-only rationale as the def pools, but a tri-layer set is a
     * variable-length, name-referenced list the user authors from scratch, so the
     * overlay is a whole-list replacement (add / remove / edit all route through
     * one setter) rather than a per-index patch. Lands on the next commit(). */

    /** The conditional (tri-)layers — device truth, or the staged list once edited.
     *  Returns a deep copy so a UI editor can mutate its working array freely. */
    getConditionalLayers(): CanonConditionalLayer[] {
        const src =
            this.editedConditionalLayers ?? this.base.conditionalLayers ?? []
        return src.map((c) => ({
            ifLayers: [...c.ifLayers],
            thenLayer: c.thenLayer,
        }))
    }

    /** Stage the full conditional-layer list, overlaid on the committed list at the
     *  next commit(). Pass the complete desired set — the editor owns add / remove /
     *  reorder; an empty list clears every tri-layer. Layer names resolve to indices
     *  at compile time, so an unknown ifLayers / thenLayer name throws on commit(),
     *  not here. Marks pending; discard reverts to device truth. */
    setConditionalLayers(list: CanonConditionalLayer[]): void {
        this.assertWritable()
        this.editedConditionalLayers = list.map((c) => ({
            ifLayers: [...c.ifLayers],
            thenLayer: c.thenLayer,
        }))
        this.markPending(true)
    }

    /* ── autocorrect dictionary (§5.2-E, TBL_AUTOCORRECT) ────────────────────
     * A blob-backed, whole-list surface like the tri-layers: the user authors the
     * pairs from scratch, so add / remove / edit all route through one setter and
     * land at the next commit(). */

    /** The autocorrect dictionary — device truth, or the staged list once edited.
     *  Returns a deep copy so a UI editor can mutate its working array freely. */
    getAutocorrect(): CanonAutocorrectEntry[] {
        const src = this.editedAutocorrect ?? this.base.autocorrect
        return (src?.entries ?? []).map((e) => ({ ...e }))
    }

    /** Stage the full dictionary, replacing the committed one at the next commit().
     *  An EMPTY list is meaningful and is staged as such: it emits an empty
     *  TBL_AUTOCORRECT, which tells the device to drop the dictionary it holds.
     *  Entries the device could never match (characters outside a-z 0-9 ' -, a
     *  typo past the 24-character history, a duplicate) throw at commit() from the
     *  encoder, not here. Marks pending; discard reverts to device truth. */
    setAutocorrect(entries: CanonAutocorrectEntry[]): void {
        this.assertWritable()
        this.editedAutocorrect = { entries: entries.map((e) => ({ ...e })) }
        this.markPending(true)
    }

    /* ── whole-node config (§N4b role / §N4c mode-A) ─────────────────────────
     * Node personality lives in the config blob (TBL_PERSONALITY role_flags +
     * fwd_mode, TBL_CLUSTER), so — like the timing defaults — the setter is on the
     * concrete service, patch-merged onto `config.node` and landed at the next
     * commit(). The cluster address map is authored whole (setNode({ cluster })). */

    /** The node config — device truth merged with any staged edit. Returns a copy
     *  (cluster rows + link-profile overrides cloned) so a UI editor can mutate its
     *  working arrays freely. */
    getNode(): ConfigNode {
        const merged: ConfigNode = { ...this.base.node, ...this.editedNode }
        return {
            ...merged,
            ...(merged.cluster
                ? { cluster: merged.cluster.map((n) => ({ ...n })) }
                : {}),
            ...(merged.linkProfile
                ? {
                      linkProfile: {
                          ...merged.linkProfile,
                          ...(merged.linkProfile.overrides
                              ? {
                                    overrides: merged.linkProfile.overrides.map(
                                        (o) => ({ ...o }),
                                    ),
                                }
                              : {}),
                      },
                  }
                : {}),
        }
    }

    /** Stage a node-config patch (role / forwardMode / cluster), applied at the
     *  next commit(). A key set to `undefined` drops its pending edit (reverts to
     *  the committed value), matching setConfigDefaults; `cluster` is replaced
     *  whole. A malformed cluster map is caught by the editor (clusterError), and
     *  unknown UIDs resolve on the firmware — not here. Marks pending; discard
     *  reverts to device truth. */
    setNode(patch: Partial<ConfigNode>): void {
        this.assertWritable()
        const edited = this.editedNode as Record<string, unknown>
        const p = patch as Record<string, unknown>
        for (const key of Object.keys(p)) {
            if (p[key] === undefined) delete edited[key]
            else edited[key] = p[key]
        }
        this.markPending(true)
    }

    /** Live GET_LINK_LIMITS (§8, N6): the firmware-owned per-knob min/max ranges,
     *  read fresh so the link-profile editor bounds its inputs to what this device
     *  actually accepts. A direct read (targetNode 0); a pre-N6 device answers
     *  ERR_UNSUPPORTED, which surfaces to the caller as a rejected promise. */
    async getLinkLimits(): Promise<LinkLimitKnob[]> {
        const reply = await this.rpc.callUniversalPlain(
            Namespace.COMMON,
            CommonVerb.GET_LINK_LIMITS,
        )
        return parseLinkLimits(reply.data)
    }

    /** Save every staged edit. One made while the save runs stays pending, on
     *  top of what was saved. */
    commit(): Promise<void> {
        return this.queued(() => this.save())
    }

    private async save(): Promise<void> {
        this.assertWritable()
        // Fold pending macro / tap-dance / defaults edits into the config the
        // layers raise onto, so a committed blob carries them (and their names).
        const next = raiseNeutralToConfig(this.layers, this.withEdits(this.base))
        checkNodeSettings(next.node ?? {}, this.config.node ?? {})
        this.checkSticks(next)
        const nextKeys = alignKeys(next, this.draft?.keys ?? this.committedKeys)
        const version = this.nextConfigVersion()
        const unfold = this.foldEdits({ doc: next, keys: nextKeys })
        const started = this.draftRevision
        let written: Awaited<ReturnType<typeof this.writeConfig>>
        try {
            written = await this.writeConfig(next, nextKeys, version)
        } catch (e) {
            // Edited meanwhile: the draft holds both, so it stays.
            if (this.draftRevision === started) unfold()
            throw e
        }
        const { blob, want, confirmed } = written
        const edited = this.draftRevision !== started

        this.committedKeys = nextKeys
        if (!edited) this.draft = null
        this.config = next
        this.configVersion = version
        this.deviceBlob = blob
        this.revisionBase = confirmed ? want : null
        this.privateCalls = null
        this.privateCallsState = 'idle'
        this.behaviorEditing.reset()
        this.markPending(edited)
        if (!confirmed) {
            throw new ProtocolError(
                'The device accepted the config but did not confirm it as the active one. ' +
                    'Reconnect to reload it before saving again.',
            )
        }
    }

    /** Compile `next`, check it and write it to the device. `confirmed` = the
     *  device then reports exactly it as its config. */
    private async writeConfig(
        next: ConfigKeymap,
        nextKeys: EntityKeys,
        version: number,
    ): Promise<{ blob: Uint8Array; want: RevisionRef; confirmed: boolean }> {
        // Guarded firmware binds the write to the revision the draft is based on
        // and carries hidden secrets on-device; null = legacy firmware.
        const revision = await readConfigRevision((c, a) => this.rpc.callPlain(c, a))
        this.guarded = revision !== null
        if (revision) this.assertBase(revision)
        const clusterKey = revision ? await this.clusterKeyPlan() : undefined
        const { blob, diagnostics } = buildRemapprBlob(next, {
            configVersion: version,
            ...this.nodeParts(),
            parts: await this.partsFor(next),
            tableLimits: compilerLimits(this.tableLimits),
            ...(this.deviceBlob ? { carryFrom: this.deviceBlob } : {}),
            ...(clusterKey ? { clusterKey } : {}),
            preserveRedacted: revision !== null,
            // Pre-limits firmware advertises nothing, so it runs no macro calls.
            limits: { featureBitmask: this.limits?.featureBitmask ?? 0 },
        })
        // An error-level diagnostic means the blob does not say what the user
        // asked for (e.g. a NONE placeholder for a binding that failed to lower).
        const errors = diagnostics.filter((d) => d.level === 'error')
        if (errors.length > 0) {
            throw new ProtocolError(
                `The config was not saved: ${errors.map((d) => d.message).join('; ')}`,
            )
        }
        // Check the padded size, which is what the device stores, before staging
        // anything: an oversize push fails mid-stream.
        const padded = padTo(blob, BLOB_ALIGN)
        const issues = preflightConfigBlob(padded, this.deviceCaps())
        if (issues.length > 0) {
            throw new ProtocolError(
                `The config was not saved: ${issues.map((i) => i.message).join('; ')}`,
            )
        }

        try {
            if (revision) await this.pushGuardedBlob(blob, padded, next, nextKeys)
            else await this.pushBlob(padded)
        } catch (e) {
            // The device may hold another version now (main firmware keeps a
            // config it failed to activate), so every later commit would hit
            // ERR_VERSION. Read the active version back before reporting.
            await this.resyncConfigVersion()
            throw e
        }

        // Commit confirmation: the device must now report exactly this config.
        const want = expectedRevision(blob)
        const after = revision
            ? await readConfigRevision((c, a) => this.rpc.callPlain(c, a)).catch(() => null)
            : null
        const confirmed = !revision || (after?.version === version && after.viewCrc === want.viewCrc)
        return { blob, want, confirmed }
    }

    /** CLUSTER.GET_INFO of this device, or null without the CLUSTER namespace. */
    private async clusterInfo(): Promise<ClusterInfo | null> {
        try {
            const r = await this.rpc.callUniversalPlain(Namespace.CLUSTER, ClusterVerb.GET_INFO)
            return r.status === Status.OK ? parseClusterInfo(r.data) : null
        } catch {
            return null
        }
    }

    /** What a guarded save does with the device's TBL_CLUSTER_SEC (F7 app
     *  mode): the coordinator keeps its key (the save binds the blanked
     *  read-back to it); a member drops its blank copy (its key is held outside
     *  the config, and a blank one would be refused). Undefined elsewhere: a
     *  blanked key then stops the save, as before. */
    private async clusterKeyPlan(): Promise<ClusterKeyPlan | undefined> {
        const frames = this.deviceBlob ? readBlobFrames(this.deviceBlob).frames : []
        if (!frames.some((f) => f.id === TableId.ClusterSec)) return undefined
        const info = await this.clusterInfo()
        if (!info?.keyApp) return undefined
        return info.isCoordinator ? 'keep' : 'drop'
    }

    async clusterKeyStatus(): Promise<ClusterKeyStatus | null> {
        const info = await this.clusterInfo()
        return info
            ? {
                  appMakes: info.keyApp,
                  held: info.keyHeld,
                  coordinator: info.isCoordinator,
                  nodes: info.memberCount,
              }
            : null
    }

    /** F7 app mode: write a new random cluster key into the coordinator's
     *  config; the coordinator hands it to every member. Saves the committed
     *  config only (unsaved edits stay a draft). Refused unless this device is
     *  an app-mode coordinator with guarded saves. The key is not kept. */
    rotateClusterKey(): Promise<void> {
        return this.queued(() => this.writeClusterKey())
    }

    private async writeClusterKey(): Promise<void> {
        this.assertWritable()
        const info = await this.clusterInfo()
        if (!info?.keyApp || !info.isCoordinator) {
            throw new ProtocolError('Only the coordinator of a cluster whose key the app makes can take a new key')
        }
        const revision = await readConfigRevision((c, a) => this.rpc.callPlain(c, a))
        if (!revision || !this.deviceBlob) {
            throw new ProtocolError('This firmware cannot take a cluster key from the app')
        }
        this.assertBase(revision)
        const key = crypto.getRandomValues(new Uint8Array(16))
        const version = this.nextConfigVersion()
        let blob: Uint8Array
        try {
            const built = buildRemapprBlob(this.config, {
                configVersion: version,
                ...this.nodeParts(),
                parts: await this.partsFor(this.config),
                tableLimits: compilerLimits(this.tableLimits),
                carryFrom: this.deviceBlob,
                clusterKey: key,
                preserveRedacted: true,
                limits: { featureBitmask: this.limits?.featureBitmask ?? 0 },
            })
            const errors = built.diagnostics.filter((d) => d.level === 'error')
            if (errors.length > 0) {
                throw new ProtocolError(`The cluster key was not set: ${errors.map((d) => d.message).join('; ')}`)
            }
            blob = built.blob
            const padded = padTo(blob, BLOB_ALIGN)
            try {
                await this.pushGuardedBlob(blob, padded, this.config, this.committedKeys)
            } catch (e) {
                await this.resyncConfigVersion()
                throw e
            }
        } finally {
            key.fill(0)
        }
        // Keep only what the device would read back: the key stays on the device.
        const view = viewOf(blob)
        blob.fill(0)
        const want = expectedRevision(view)
        const after = await readConfigRevision((c, a) => this.rpc.callPlain(c, a)).catch(() => null)
        this.configVersion = version
        this.deviceBlob = view
        if (after?.version !== version || after.viewCrc !== want.viewCrc) {
            this.revisionBase = null
            throw new ProtocolError(
                'The device took the new cluster key but did not confirm its config. Reconnect before saving again.',
            )
        }
        this.revisionBase = want
    }

    /** Refuse a save over a config other than the one the draft was read from. */
    private assertBase(revision: ConfigRevision): void {
        const base = this.revisionBase
        if (!base) {
            throw new ProtocolError(
                'The config was not saved: the last save was not confirmed. Reconnect to reload the device config.',
            )
        }
        const active = revision.hasActive ? revision : { version: 0, viewCrc: 0 }
        if (active.version !== base.version || active.viewCrc !== base.viewCrc) {
            throw new ConflictError(
                'The config was not saved: the device config changed since it was loaded. ' +
                    'Your changes are kept; reconnect to reload the device config.',
            )
        }
    }

    /** Guarded BEGIN + the secrets the device keeps + the old -> new macro map
     *  for calls inside them, then the chunks (preserve.ts). Throws before
     *  sending anything when a hidden secret would be lost. */
    private async pushGuardedBlob(
        blob: Uint8Array,
        padded: Uint8Array,
        next: ConfigKeymap,
        nextKeys: EntityKeys,
    ): Promise<void> {
        const { sources, macroMap } = privateMaps(
            { macros: this.config.macros ?? [], keys: this.committedKeys.macros },
            { macros: next.macros ?? [], keys: nextKeys.macros },
        )
        const entries: PreserveEntry[] = this.deviceBlob ? planPreserve(blob, this.deviceBlob, sources) : []
        if (!this.deviceBlob && sources.size > 0) {
            throw new ProtocolError('The config was not saved: the device config was not read')
        }
        await pushGuarded((c, a) => this.writeCall(c, a), padded, {
            base: this.revisionBase!,
            entries,
            ...(entries.some((e) => e.kind === 'privateMacro') ? { macroMap } : {}),
            chunk: this.sealedChunk,
        })
    }

    /** The device's described parts when `config` sets matrix timing (its
     *  MATRIX parts then hold it, compilers/remappr/matrix.ts) or a display
     *  part's settings (checked against what the part takes); undefined
     *  otherwise or without the PART namespace. */
    private async partsFor(
        config: ConfigKeymap,
    ): Promise<readonly SensorInfo[] | undefined> {
        const sensor = this.sensor
        if (!sensor) return undefined
        const matrix = MATRIX_FIELDS.some((f) => (config.defaults?.[f] ?? 0) > 0)
        const shown = config.node?.displays?.some((d) => d.settings)
        if (!matrix && !shown) return undefined
        this.partsRead ??= sensor.getSensors().catch((e: unknown) => {
            this.partsRead = null
            throw e
        })
        return this.partsRead
    }

    /** The version the next commit carries. The firmware refuses 0xFFFFFFFF. */
    private nextConfigVersion(): number {
        const version = this.configVersion + 1
        if (version >= 0xffffffff) {
            throw new ProtocolError(
                'The config was not saved: the device config version is exhausted',
            )
        }
        return version
    }

    /** The capacities preflight checks against; an unknown one is skipped. A
     *  device with no config store reports 0 and has no keyboard service. */
    private deviceCaps(): DeviceCaps {
        const max = this.limits?.maxConfigBytes ?? 0
        return max > 0 ? { maxConfigBytes: max } : {}
    }

    /** BEGIN, every CHUNK, VALIDATE, COMMIT. A failure before COMMIT rolls the
     *  staging back, so the device is not left with a half-written slot. */
    private async pushBlob(padded: Uint8Array): Promise<void> {
        await this.writeOk(Cmd.WRITE_CONFIG_BEGIN, undefined, 'WRITE_CONFIG_BEGIN')
        try {
            for (let off = 0; off < padded.length; off += this.sealedChunk) {
                const slice = padded.subarray(
                    off,
                    Math.min(off + this.sealedChunk, padded.length),
                )
                await this.writeOk(Cmd.WRITE_CONFIG_CHUNK, slice, 'WRITE_CONFIG_CHUNK')
            }
            await this.writeOk(Cmd.VALIDATE_CONFIG, undefined, 'VALIDATE_CONFIG')
        } catch (e) {
            // Best effort: the staging error is the one worth reporting.
            await this.writeCall(Cmd.ROLLBACK_CONFIG).catch(() => undefined)
            throw e
        }
        await this.writeOk(Cmd.COMMIT_CONFIG, undefined, 'COMMIT_CONFIG')
    }

    /** Re-read the active config version after a failed commit. If the read
     *  fails too, the version is left as it was: the commit error is what the
     *  caller sees, and the next connect reads the version afresh. */
    private async resyncConfigVersion(): Promise<void> {
        const r = await this.rpc.callPlain(Cmd.GET_DEVICE_INFO).catch(() => null)
        if (!r || r.status !== Status.OK) return
        const info = parseDeviceInfo(r.data)
        this.configVersion = info.hasActive ? info.configVersion : 0
    }

    /** A mutating verb: sealed through the §19 session the RPC holds (and
     *  re-handshaken once if the device dropped it), plaintext when the
     *  firmware advertises no auth (dev/no-auth build — the device accepts
     *  mutating verbs in the clear there). */
    private writeCall(cmd: number, arg?: Uint8Array) {
        return this.rpc.callWrite(cmd, arg)
    }

    private async writeOk(
        cmd: number,
        arg: Uint8Array | undefined,
        label: string,
    ): Promise<void> {
        const r = await this.writeCall(cmd, arg)
        if (r.status !== Status.OK) {
            throw refusedVerb(label, r.status)
        }
    }

    discardChanges(): Promise<void> {
        return this.queued(() => this.dropEdits())
    }

    private async dropEdits(): Promise<void> {
        // Abort any staging the device started, then drop the in-memory edits by
        // re-lowering from the last-known config (source of truth). A read-only
        // view never staged anything — just re-seed.
        if (!this.readOnly) {
            await this.writeCall(Cmd.ROLLBACK_CONFIG).catch(() => undefined)
        }
        this.clearEdits()
        this.draft = null
        this.seedLayersFromConfig()
        this.markPending(false)
        this.behaviorEditing.reset()
    }

    resetSettings(): Promise<void> {
        return this.queued(async () => {
            this.clearEdits()
            this.draft = null
            this.behaviorEditing.reset()
            this.seedLayersFromConfig()
            this.activeLayoutId = this.layouts[0]?.id ?? 0
            this.markPending(false)
        })
    }

    hasPendingChanges(): boolean {
        return this.pendingChanges
    }

    async refreshPendingChanges(): Promise<boolean> {
        return this.pendingChanges
    }

    onPendingChangesChanged(cb: PendingChangesHandler): () => void {
        this.pendingChangesListeners.add(cb)
        return () => this.pendingChangesListeners.delete(cb)
    }

    /* ── notifications / export / lifecycle ─────────────────────────────── */

    subscribe(cb: NotificationHandler): () => void {
        this.notificationListeners.add(cb)
        return () => this.notificationListeners.delete(cb)
    }

    async exportConfig(): Promise<ExportedFile[]> {
        const live = raiseNeutralToConfig(
            this.layers,
            this.withEdits(this.base),
        )
        return [
            {
                filename: `${this.deviceInfo.name || 'remappr'}.keymap.json`,
                mime: 'application/json',
                content: serializeKeymap(this.blocks ? withPlacedActions(live, this.blocks) : live),
            },
        ]
    }

    async getConfigSource(): Promise<string | null> {
        return serializeKeymap(this.config)
    }

    /** Firmware identity, update routes and slot state (COMMON.FW_GET_INFO). */
    async fwInfo(): Promise<FwInfo> {
        return getFwInfo(this.rpc)
    }

    onClosed(cb: ClosedHandler): () => void {
        if (this.closed) {
            cb()
            return () => undefined
        }
        this.closedListeners.add(cb)
        return () => this.closedListeners.delete(cb)
    }

    private fireClosed(reason?: unknown): void {
        if (this.closed) return
        this.closed = true
        for (const cb of this.closedListeners) cb(reason)
    }

    async disconnect(): Promise<void> {
        if (this.closed) return
        this.fireClosed()
        // A node view borrows the dongle's RPC; never tear down a shared transport
        // (its owner does). A service that owns its transport — a direct keyboard
        // OR the dongle itself — closes it here.
        if (!this.sharesTransport) {
            await this.rpc
                .close({ abortTransport: true })
                .catch(() => undefined)
        }
    }
}

/** A slider's up / down relabelled against the current layer names. */
function relabelSlider(s: SliderAction, names: string[]): SliderAction {
    const [up, down] = relabelLayer(
        [s.up, s.down].filter((a): a is KeyAction => !!a),
        names,
    )
    return {
        ...s,
        ...(s.up ? { up: up! } : {}),
        ...(s.down ? { down: (s.up ? down : up)! } : {}),
    }
}
