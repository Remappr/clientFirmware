import type { Transport } from './transport'
import type { KeyboardService } from './service'
import type { DeviceInfo, TransportKind } from './types'
import type { DeviceKind } from './devices/types'

export interface BleDiscovery {
    serviceUuid: string
    charUuid: string
}

export interface HidDiscovery {
    vendorIds?: number[]
    usagePage?: number
    usage?: number
    /** A Feature report the host reads (never writes) from a matching
     *  interface while listing, handed to the adapter's identify(). */
    identityReport?: { reportId: number; length: number }
}

/** Who a listed device is, from what identify() read before connecting. */
export interface ListedIdentity {
    /** Stable per physical device across transports and replugs (hex). */
    uid: string
    /** The config_version its active config reports, when it tells one. */
    configVersion?: number
    /** The devices this one relays to (a dongle's bonded nodes), when its
     *  identity lists them: each a device of its own, opened through this one. */
    nodes?: ListedNode[]
}

/** A device reached through another one (a node behind a dongle). */
export interface ListedNode {
    /** Its identity uid (hex), the same its own USB or BLE link reports. */
    uid: string
    /** What it is, when the firmware's personality names a kind. */
    kind?: DeviceKind
    /** Heard by the relaying device now. */
    online: boolean
    /** Online with its secure session up: it can be opened now. */
    secured: boolean
    /** A cluster member, reached through a coordinator's relay (the listing
     *  device, or one of its nodes), not bonded to the listing device. */
    member?: boolean
}

export interface Discovery {
    ble?: BleDiscovery
    /** One HID filter, or several when the firmware answers on more than one
     *  usage pair (e.g. a new pair plus a legacy one). Read it via hidFiltersOf. */
    hid?: HidDiscovery | readonly HidDiscovery[]
    serial?: Record<string, never>
    /** Ordering weight when a host can only apply ONE discovery filter (the
     *  Electron HID path). Highest wins; default 0. Client registration order is
     *  nondeterministic under lazy chunk loading, so an adapter that must own
     *  the filter declares it here rather than relying on import order.
     *  Also the HID probe tie-break between equally specific adapters: a
     *  protocol superset (Vial over VIA) declares a higher weight so it is asked
     *  before the base protocol that would also accept the device. */
    priority?: number
}

/** An adapter's HID filters as a list (empty when it declares none). */
export function hidFiltersOf(discovery: Discovery | undefined): readonly HidDiscovery[] {
    const hid = discovery?.hid
    if (hid === undefined) return []
    return Array.isArray(hid) ? (hid as readonly HidDiscovery[]) : [hid as HidDiscovery]
}

export type Probe =
    | { ok: true; deviceInfo: DeviceInfo }
    | { ok: false; reason?: string }

export interface ProbeHint {
    transportKind: TransportKind
}

/** UI grouping for the connection settings: several adapters can belong to one
 *  family (qmk, qmk-vial, keychron-… are all "QMK"), and the user picks a family
 *  rather than an individual adapter. Declared by the adapter so the app builds
 *  the picker from the registry instead of a hardcoded list of firmware names. */
export interface AdapterCategoryInfo {
    /** Stable id persisted in user settings, e.g. `'qmk'`. */
    readonly id: string
    /** Display name, e.g. `'QMK'`. Adapters sharing an id must agree on it. */
    readonly label: string
    /** Ordering in the picker; lower first, default 0. */
    readonly order?: number
    /** True when adapters in this family can look a board up in an online
     *  layout registry, so the app offers the auto-load-layout setting. */
    readonly layoutRegistry?: boolean
}

export interface FirmwareAdapter {
    readonly id: string
    readonly displayName: string
    readonly discovery: Discovery
    /** Which family this adapter appears under in the connection settings.
     *  Adapters that omit it are not offered as a user-selectable family. */
    readonly category?: AdapterCategoryInfo

    /** Optional one-time host-side warmup, awaited once after the adapter
     *  registers and before any connect. For anything a client must pull from
     *  the host before it can talk to a device — e.g. reading a persisted bonded
     *  identity out of the host secret store. Idempotent: it may be awaited more
     *  than once. Keeps such setup inside the client instead of making the app
     *  call a named firmware's init. */
    prepare?(): Promise<void>

    /** The device behind a Feature report its HID filter's identityReport
     *  named (read before any connect), or null when it is not this
     *  firmware's. Optional: adapters without one list devices as before. */
    identify?(report: Uint8Array): ListedIdentity | null
    canHandle(transport: Transport, hint?: ProbeHint): Promise<Probe>

    connect(transport: Transport, signal: AbortSignal): Promise<KeyboardService>
}
