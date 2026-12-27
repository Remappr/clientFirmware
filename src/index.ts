export type {
    ActionSlot,
    ActionSlotKind,
    ActionType,
    AdapterNotification,
    AltRepeatKeyEntry,
    AltRepeatKeyOptions,
    ComboEntry,
    DeviceInfo,
    DynamicEntryCounts,
    EncoderAction,
    EncoderSlot,
    SliderSlot,
    ExportedFile,
    KeyAction,
    HoldTapLabelData,
    KeyLabel,
    KeyOverrideEntry,
    KeyOverrideOptions,
    KeyUpdate,
    Keymap,
    Layer,
    LockKind,
    LockState,
    MacroAction,
    MacroPlayMode,
    PhysicalLayout,
    PhysicalLayoutKey,
    TapDanceEntry,
    TransportKind,
    UnlockOptions,
    UnlockProgress,
} from './types'

export { isUnlocked } from './types'
export { describeMacro, heldAtEnd } from './macroText'

// Device-controls vocabulary (mice, gamepads, flight sticks, generic HID): the
// model a ControlsApi serves. Also importable as `@firmware/devices`.
export type * from './devices/types'

export type {
    Capabilities,
    ClusterApi,
    ClusterDiag,
    ClusterPeer,
    DeviceConfigApi,
    DeviceConfigDraft,
    DeviceConfigSnapshot,
    DynamicEntriesApi,
    ConnectNotice,
    ControlsApi,
    ControlsLayoutApi,
    EncoderApi,
    HsvColor,
    IndicatorConfig,
    KeyboardService,
    MacroApi,
    MotionConfig,
    MouseMotionApi,
    MembersApi,
    ClusterKeyStatus,
    MemberLink,
    MemberView,
    NodesApi,
    NodeButtonLayer,
    NodeButtonMapApi,
    NodeView,
    NodeClusterRole,
    RateLimits,
    ReportRateApi,
    RgbApi,
    RoleEvent,
    SensorApi,
    SensorProcedureStatus,
    SensorProcedureStep,
    SensorReading,
    WirelessApi,
    WirelessLpm,
    WirelessStatus,
    WirelessTransport,
} from './service'

// Behavior CRUD over one canonical draft (optional KeyboardService.behaviorEditing).
export type {
    AltRepeatPair,
    BehaviorCollection,
    BehaviorCollectionInfo,
    BehaviorCollectionValues,
    BehaviorDiagnostic,
    BehaviorEditingApi,
    BehaviorEditingChange,
    BehaviorEntity,
    BehaviorLimit,
    BehaviorOperation,
    DefinitionCollection,
    DeletionPreview,
    EntityId,
    EntityRef,
    UsageLocation,
    UsageSite,
} from './behaviorEditing'

// Firmware-neutral config-blob editing facade. An adapter opts in by
// implementing ConfigEditingApi; the app probes with supportsConfigEditing()
// and gates its config editors on that — never on a firmware name.
export {
    supportsConfigEditing,
    type ConfigEditingApi,
    type LinkLimitKnob,
} from './configEditing'

export type {
    BleDiscovery,
    Discovery,
    FirmwareAdapter,
    HidDiscovery,
    ListedIdentity,
    ListedNode,
    Probe,
    ProbeHint,
} from './adapter'
export { hidFiltersOf } from './adapter'
export { failoverLink, mergeByUid, type MergedLink } from './linkMerge'

// Firmware-neutral sideload facade. An adapter declares the sources it accepts
// and parses them itself; the app renders one affordance per declared format and
// never imports a per-firmware parser.
export type {
    SideloadApi,
    SideloadFormat,
    SideloadKind,
    SideloadResult,
    SideloadStatus,
} from './sideload'

export type { Transport } from './transport'
export { parseVidPidFromLabel, readTransportIds } from './transport'

export {
    FirmwareError,
    LockedError,
    ProtocolError,
    TransportError,
    UnsupportedError,
} from './errors'

// Re-exported transport error: thrown by every transport factory when
// the user cancels a system picker (web-serial / web-bluetooth / native
// equivalents). Surfaced from @firmware so the renderer never needs to
// import @firmware/zmk for it.
export { UserCancelledError } from '@zmkfirmware/zmk-studio-ts-client/transport/errors'

export {
    resolveBindingLabels,
    type ResolvedBindingPosition,
    type ResolvedHoldTapDescriptor,
} from './labels'

export { getAdapters, pickAdapter, registerAdapter } from './registry'

// One-call bootstrap for every built-in firmware (adapters + compilers). Apps
// call this at boot instead of importing each firmware barrel by hand.
export { registerBuiltinFirmwares } from './builtins'

// Mock / demo entry point. The adapter is registered (id 'mock') but only
// matches a sentinel transport label; `connectMock()` bypasses pickAdapter so
// the Try Demo flow is independent of probe ordering.
export {
    connectMock,
    connectMockWithConfig,
    MOCK_TRANSPORT_LABEL,
} from './clients/mock/adapter'
export type { MockServiceOptions } from './clients/mock/service'
// Try Demo's device list (keyboards, macro pad, mouse, gamepad, flight stick,
// generic gamepad): the app lists these and connects by id.
export {
    connectDemoDevice,
    connectMockDeviceWithModel,
    DEMO_DEVICES,
    demoDeviceModel,
    demoDevicePreview,
    type DemoDevice,
    type DemoDeviceId,
    type DemoDevicePreview,
} from './clients/mock/devices/demoDevices'
export {
    type IdentityApi,
    type IdentitySource,
    activeLayoutSource,
    createIdentity,
    layoutIdentifier,
    nameIdentifier,
    usbIdentifier,
} from './identity'
