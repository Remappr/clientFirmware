// Pattern check: Adapter (Tier 1) — extended — remapprAdapter implements the
// FirmwareAdapter contract (probe-cache + control-auth handshake + connect),
// sibling of keychronAdapter / mockAdapter. canHandle probes GET_DEVICE_INFO and
// caches the open RPC; connect consumes it, runs the §19 auth handshake, reads +
// decodes the active config, fetches geometry, and builds the keyboard service.
import type {
    Discovery,
    FirmwareAdapter,
    ListedNode,
    Probe,
    ProbeHint,
} from '../../adapter'
import { TransportError } from '../../errors'
import type { KeyboardService } from '../../service'
import { readTransportIds, type Transport } from '../../transport'
import type { DeviceKind } from '../../devices/types'
import type { DeviceInfo } from '../../types'
import { loadOrCreateIdentity, RemapprSession } from './auth'
import { loadDeviceConfig, makeKeylessConfig } from './configRead'
import { buildDeviceConfigApi } from './deviceConfig'
import { deviceKind, isRecovery, RECOVERY_READ_ONLY } from './deviceKind'
import {
    buildJoystickService,
    buildMouseService,
    hasConfigStore,
    type DeviceSite,
} from './deviceServices'
import { discoverCapabilities } from './capabilities'
import { discover, type DiscoveryResult } from './discovery'
import {
    IDENTITY_READ_LEN,
    NodeState,
    parseIdentity,
    readIdentity,
    uidHex,
    type IdentityNode,
} from './deviceIdentity'
import { KIND_BY_NODE_PERSONALITY } from './nodeView'
import { warmRemapprIdentity } from './identity'
import { buildClusterApi } from './clusterView'
import { buildMembersApi } from './clusterMembers'
import { buildNodesApi } from './nodeView'
import { buildSensorApi, servesSensor } from './sensor'
import { buildHostValuesApi, servesHost } from './hostValues'
import { buildScreensApi } from './screens'
import { buildUnicodeApi } from './unicodeView'
import {
    BLE_CONTROL_CHAR_UUID,
    BLE_SERVICE_UUID,
    Cap,
    Cmd,
    type DeviceInfo as RawDeviceInfo,
    DongleVerb,
    Namespace,
    parseCapabilities,
    Role,
    Status,
    statusName,
    USB_USAGE,
    USB_USAGE_LEGACY,
    USB_USAGE_PAGE,
    USB_USAGE_PAGE_LEGACY,
    USB_VID,
} from './protocol'
import { createRemapprRpc, type RemapprRpc } from './rpc'
import { RemapprKeyboardService } from './service'

const PROBE_TIMEOUT_MS = 1000

const REMAPPR_DISCOVERY: Discovery = {
    // Any VID: the board maker owns it. The usage pair plus the identity read
    // in identityGate prove the device before anything is written. The legacy
    // page is shared by many vendors, so it stays on the dev VID only.
    hid: [
        {
            usagePage: USB_USAGE_PAGE,
            usage: USB_USAGE,
            identityReport: { reportId: 0, length: IDENTITY_READ_LEN },
        },
        { vendorIds: [USB_VID], usagePage: USB_USAGE_PAGE_LEGACY, usage: USB_USAGE_LEGACY },
    ],
    ble: {
        serviceUuid: BLE_SERVICE_UUID,
        charUuid: BLE_CONTROL_CHAR_UUID,
    },
    // This app's primary firmware: it must win the single-filter Electron HID
    // path (usage page 0xFF52) regardless of chunk load order.
    priority: 100,
}

interface ProbedRemappr {
    rpc: RemapprRpc
    discovery: DiscoveryResult
    deviceInfo: DeviceInfo
    /** GET_CAPABILITIES bitmask, or null when the firmware predates the verb
     *  (capability unknown — assume features like auth are present). */
    capBits: number | null
    /** What the device is (see deviceKind): a dongle hub, a mouse (no keymap,
     *  a device document config and live motion controls) or a keyboard. */
    kind: DeviceKind
}

const probedSessions = new WeakMap<Transport, ProbedRemappr>()

const DEVICE_NAMES: Readonly<Record<DeviceKind, string>> = {
    keyboard: 'Remappr Keyboard',
    dongle: 'Remappr Dongle',
    mouse: 'Remappr Mouse',
    joystick: 'Remappr Joystick',
}

/** Map the raw 16-byte GET_DEVICE_INFO record onto the client DeviceInfo. */
function toClientDeviceInfo(
    raw: RawDeviceInfo,
    transport: Transport,
    kind: DeviceKind,
): DeviceInfo {
    const ids = readTransportIds(transport)
    return {
        name: DEVICE_NAMES[kind],
        firmware: 'remappr',
        firmwareVersion: `${raw.fwMajor}.${raw.fwMinor}.${raw.fwPatch}`,
        vid: ids.vid,
        pid: ids.pid,
    }
}

/** Detect a dongle that does NOT self-identify via COMMON discovery (older
 *  firmware serves only the DONGLE namespace). A LIST_NODES probe that answers OK
 *  marks it a dongle; synthesize a minimal discovery result with role = DONGLE.
 *  Throws when the device is not a dongle (the caller then reports "not Remappr").*/
async function probeDongleFallback(rpc: RemapprRpc): Promise<DiscoveryResult> {
    const r = await rpc.callUniversalPlain(Namespace.DONGLE, DongleVerb.LIST_NODES)
    if (r.status !== Status.OK) {
        throw new TransportError('not a Remappr dongle (LIST_NODES refused)')
    }
    return {
        protoMax: 2,
        role: Role.DONGLE,
        deviceInfo: {
            protoMin: 1,
            protoMax: 2,
            schemaVersion: 0,
            fwMajor: 0,
            fwMinor: 0,
            fwPatch: 0,
            hwRev: 0,
            hasActive: false,
            configVersion: 0,
        },
    }
}

// pattern-check: skip — builds the two keyless service variants this adapter
// constructs; plain construction, no new abstraction.
/** The dongle's own service: its node roster and its settings. No §19 session;
 *  it owns its transport and rejects keymap edits. */
function buildDongleService(
    rpc: RemapprRpc,
    probed: ProbedRemappr,
): RemapprKeyboardService {
    const { discovery, deviceInfo } = probed
    const device = hasConfigStore(discovery)
        ? buildDeviceConfigApi(rpc, {
              personality: 'dongle',
              name: deviceInfo.name,
              writable: true,
              maxUnsealedChunk: discovery.limits?.maxUnsealedChunk,
          })
        : undefined
    return new RemapprKeyboardService({
        rpc,
        deviceInfo,
        config: makeKeylessConfig(deviceInfo.name),
        configVersion: discovery.deviceInfo.configVersion,
        layouts: [],
        activeLayoutId: 0,
        maxLayers: 0,
        limits: discovery.limits,
        readOnly: true,
        kind: 'dongle',
        device,
        nodes: buildNodesApi(rpc),
        members: buildMembersApi(rpc, { viaNodes: true }),
    })
}

/** Where a mouse or a joystick on its own transport talks: its own RPC, which
 *  the service closes on disconnect. */
function ownSite(rpc: RemapprRpc, probed: ProbedRemappr): DeviceSite {
    return {
        rpc,
        discovery: probed.discovery,
        deviceInfo: probed.deviceInfo,
        targetNode: 0,
        closeTransport: () =>
            rpc.close({ abortTransport: true }).catch(() => undefined),
    }
}

/** Open an RPC and negotiate the device. Returns null (releasing the stream
 *  locks) when the transport is not a Remappr node. */
/** Over HID, prove the device is Remappr by READING its identity Feature
 *  report before the first write (usb-ids plan §7.3): a foreign device on the
 *  same usage pair is left untouched. A device without one (legacy beta image)
 *  is only trusted on the dev VID. */
async function identityGate(
    transport: Transport,
    hint?: ProbeHint,
): Promise<string | null> {
    if (hint?.transportKind !== 'hid') return null
    if (transport.feature) {
        try {
            const block = await transport.feature.receive(0, IDENTITY_READ_LEN)
            if (parseIdentity(block)) return null
        } catch {
            /* no Feature report: a legacy image, or not Remappr */
        }
    }
    return readTransportIds(transport).vid === USB_VID
        ? null
        : 'no Remappr identity on this HID interface'
}

async function probeRemappr(transport: Transport): Promise<ProbedRemappr | null> {
    const rpc = createRemapprRpc(transport)
    try {
        let discovery: DiscoveryResult
        let universal = true
        try {
            discovery = await discover(rpc)
            universal = discovery.protoMax >= 2
        } catch {
            universal = false
            // Not a self-identifying device. It may still be a dongle running
            // older firmware that serves only the DONGLE namespace — last resort,
            // probe LIST_NODES (throws here when it is not a dongle either).
            discovery = await probeDongleFallback(rpc)
        }
        const kind = deviceKind(discovery)

        // GET_CAPABILITIES is a keyboard verb on the legacy path; a dongle drops
        // it (and would cost a probe-timeout), and a mouse has no use for it.
        let capBits: number | null = null
        if (kind === 'keyboard') {
            try {
                const caps = await rpc.callPlain(
                    Cmd.GET_CAPABILITIES,
                    undefined,
                    PROBE_TIMEOUT_MS,
                )
                if (caps.status === Status.OK)
                    capBits = parseCapabilities(caps.data)
            } catch {
                /* capabilities are optional on older firmware */
            }
        }
        // Who the device is, on every transport (BLE has no read before
        // connecting). Universal firmware without the verb answers ERR_CMD at
        // once; a legacy or DONGLE-only image is not asked (it may drop it).
        const uid = universal ? uidHex(await readIdentity(rpc)) : undefined
        const deviceInfo = toClientDeviceInfo(discovery.deviceInfo, transport, kind)
        return {
            rpc,
            discovery,
            deviceInfo: uid ? { ...deviceInfo, uid } : deviceInfo,
            capBits,
            kind,
        }
    } catch {
        await rpc.close({ abortTransport: true }).catch(() => undefined)
        return null
    }
}

/** Run the §19 control-auth handshake (plaintext BEGIN/FINISH) over the RPC. */
export async function establishSession(rpc: RemapprRpc): Promise<RemapprSession> {
    const session = new RemapprSession(loadOrCreateIdentity())
    const begin = await rpc.callPlain(Cmd.CONTROL_AUTH_BEGIN)
    if (begin.status !== Status.OK || begin.data.length < 32) {
        throw new TransportError(`auth BEGIN failed: ${statusName(begin.status)}`)
    }
    session.derive(begin.data.subarray(0, 32))
    const finish = await rpc.callPlain(Cmd.CONTROL_AUTH_FINISH, session.hostPub)
    if (finish.status !== Status.OK) {
        throw new TransportError(`auth FINISH failed: ${statusName(finish.status)}`)
    }
    session.resetCounters()
    return session
}

/** A dongle's node field as the neutral listed node. */
function listedNode(n: IdentityNode): ListedNode {
    const kind = KIND_BY_NODE_PERSONALITY[n.personality]
    return {
        uid: uidHex(n)!,
        ...(kind ? { kind } : {}),
        online: (n.state & (1 << NodeState.ONLINE)) !== 0,
        secured: (n.state & (1 << NodeState.SECURED)) !== 0,
        ...((n.state & (1 << NodeState.MEMBER)) !== 0 ? { member: true } : {}),
    }
}

export const remapprAdapter: FirmwareAdapter = {
    id: 'remappr',
    displayName: 'Remappr',
    discovery: REMAPPR_DISCOVERY,
    category: { id: 'remappr', label: 'Remappr', order: 30 },

    // Warm the persisted §19 host identity before the first handshake — a
    // regenerated identity is rejected by an already-bonded node (ERR_AUTH).
    prepare: warmRemapprIdentity,

    identify(report: Uint8Array) {
        const id = parseIdentity(report)
        const uid = uidHex(id)
        if (!id || !uid) return null
        return {
            uid,
            ...(id.configVersion === undefined ? {} : { configVersion: id.configVersion }),
            ...(id.nodes ? { nodes: id.nodes.map(listedNode) } : {}),
        }
    },

    async canHandle(transport: Transport, hint?: ProbeHint): Promise<Probe> {
        if (hint && hint.transportKind === 'serial') {
            return { ok: false, reason: 'remappr requires HID or BLE transport' }
        }
        const cached = probedSessions.get(transport)
        if (cached) return { ok: true, deviceInfo: cached.deviceInfo }

        const refused = await identityGate(transport, hint)
        if (refused) return { ok: false, reason: refused }
        const probed = await probeRemappr(transport)
        if (!probed) return { ok: false, reason: 'not a Remappr device' }
        probedSessions.set(transport, probed)
        return { ok: true, deviceInfo: probed.deviceInfo }
    },

    async connect(
        transport: Transport,
        signal: AbortSignal,
    ): Promise<KeyboardService> {
        let probed = probedSessions.get(transport) ?? null
        if (probed) {
            probedSessions.delete(transport)
        } else {
            probed = await probeRemappr(transport)
            if (!probed) {
                throw new TransportError('Remappr probe failed during connect')
            }
        }
        const { rpc, discovery, deviceInfo, kind, capBits } = probed

        if (signal.aborted) {
            await rpc.close({ abortTransport: true }).catch(() => undefined)
            throw signal.reason ?? new Error('aborted')
        }
        signal.addEventListener(
            'abort',
            () => {
                rpc.close({ abortTransport: true }).catch(() => undefined)
            },
            { once: true },
        )

        try {
            // A dongle, a mouse or a joystick has no auth session and no keymap
            // (§7.2): skip the §19 handshake and keymap load. The dongle
            // surfaces its node roster, the mouse its motion controls, the
            // joystick its axes and calibration, each its own settings.
            if (kind === 'dongle') return buildDongleService(rpc, probed)
            if (kind === 'mouse') return await buildMouseService(ownSite(rpc, probed))
            if (kind === 'joystick') {
                return await buildJoystickService(ownSite(rpc, probed))
            }

            // §19 is capability-gated: a dev/no-auth firmware (CAP_AUTH clear)
            // takes plaintext writes, so skip the handshake entirely there. A
            // null capBits means the firmware predates GET_CAPABILITIES —
            // assume auth is present (the pre-capability behavior).
            // The RPC seals every mutation with it from here on, and runs the
            // handshake again if the device drops the session (ERR_AUTH). A
            // recovery image is read-only: it needs no session.
            const recovery = isRecovery(discovery)
            if (!recovery && (capBits === null || (capBits & Cap.AUTH) !== 0)) {
                rpc.bindSession({
                    session: await establishSession(rpc),
                    renew: () => establishSession(rpc),
                })
            }

            const loaded = await loadDeviceConfig(rpc, discovery)
            const snapshot = recovery ? undefined : await discoverCapabilities(rpc, {
                discovery,
                revision: loaded.configVersion,
            })
            // Its parts (the battery part above all) where it serves SENSOR.
            const sensor = servesSensor(discovery)
                ? buildSensorApi(rpc, { writable: !recovery })
                : undefined

            return new RemapprKeyboardService({
                rpc,
                deviceInfo,
                config: loaded.config,
                configVersion: loaded.configVersion,
                layouts: loaded.layouts,
                activeLayoutId: loaded.activeLayoutId,
                maxLayers: loaded.maxLayers,
                // A config this client could not decode is never offered for
                // saving: the placeholder would overwrite the real one.
                ...(recovery
                    ? { readOnlyReason: RECOVERY_READ_ONLY }
                    : loaded.unreadable
                      ? { readOnlyReason: loaded.unreadable }
                      : {}),
                ...(loaded.deviceBlob ? { deviceBlob: loaded.deviceBlob } : {}),
                limits: discovery.limits,
                ...(snapshot?.limits.status === 'known' && snapshot.limits.skipped === 0
                    ? { tableLimits: snapshot.limits.records }
                    : {}),
                ...(snapshot?.behaviors.status === 'known'
                    ? { builtBehaviorIds: new Set(snapshot.behaviors.entries.filter((b) => b.built).map((b) => b.id)) }
                    : {}),
                ...(discovery.blePeer ? { blePeer: true } : {}),
                hwCaps: discovery.personality?.hwCaps,
                sensor,
                // A firmware that draws screens from its config serves the
                // host values they show.
                ...(servesHost(discovery)
                    ? {
                          hostValues: buildHostValuesApi(rpc),
                          screens: buildScreensApi(sensor),
                      }
                    : {}),
                // A dongle relays to bonded nodes; a direct keyboard returns an
                // empty roster. Read-only views today (relayed-write HW-pending).
                nodes: buildNodesApi(rpc),
                // Its cluster members, reached through its CLUSTER.RELAY.
                members: buildMembersApi(rpc),
                // Cluster diagnostics only when the firmware wired a source and
                // advertised it (Cap.CLUSTER_DIAG). A null capBits means a
                // pre-capability firmware with no cluster diagnostics → omit.
                cluster:
                    capBits !== null && (capBits & Cap.CLUSTER_DIAG) !== 0
                        ? buildClusterApi(rpc)
                        : undefined,
                // §5.2-E: only where the firmware wired unicode ops and said so
                // (Cap.UNICODE). The verbs answer ERR_CMD otherwise, and a null
                // capBits is a firmware that predates them entirely → omit.
                unicode:
                    !recovery && capBits !== null && (capBits & Cap.UNICODE) !== 0
                        ? buildUnicodeApi(rpc)
                        : undefined,
            })
        } catch (err) {
            await rpc.close({ abortTransport: true }).catch(() => undefined)
            throw err
        }
    },
}
