// Pattern check: no GoF pattern (-) — rejected — the keyboard service assembly
// moved out of adapter.connect so a keyboard behind the dongle (nodeView, over
// relayRpc) gets the same service as one on its own transport; one function.
import type { KeyboardService, MembersApi, NodesApi } from '../../service'
import type { DeviceInfo } from '../../types'
import { discoverCapabilities } from './capabilities'
import { buildClusterApi } from './clusterView'
import { loadDeviceConfig } from './configRead'
import { axesOf } from './deviceServices'
import { type DiscoveryResult, servesNamespace, verbServed } from './discovery'
import { buildHostValuesApi, servesHost } from './hostValues'
import { buildJoystickApi, servesJoystick } from './joystick'
import { joystickApi, joystickInputs } from './joystickControls'
import { buildMouseMotionApi } from './mouse'
import { Cap, Cmd, Namespace } from './protocol'
import { buildReportRateApi } from './reportRate'
import type { RemapprRpc } from './rpc'
import { buildScreensApi } from './screens'
import { buildSensorApi, servesSensor } from './sensor'
import { RemapprKeyboardService } from './service'
import { buildUnicodeApi } from './unicodeView'

export interface KeyboardBuild {
    discovery: DiscoveryResult
    deviceInfo: DeviceInfo
    /** GET_CAPABILITIES bits; null on firmware that predates the verb. */
    capBits: number | null
    /** Open it read-only for this reason (a recovery image, a node that
     *  wants a session the transport cannot carry). */
    readOnlyReason?: string
    /** The nodes it relays to (a dongle-capable image); none for a node. */
    nodes?: NodesApi
    /** Its cluster members (a coordinator); none for a member view. */
    members?: MembersApi
    /** The RPC belongs to someone else (the dongle's): never close it. */
    sharesTransport?: boolean
}

/** A Remappr keyboard's service over `rpc`: its config loaded, and the
 *  facades its firmware advertises. */
export async function buildKeyboardService(
    rpc: RemapprRpc,
    b: KeyboardBuild,
): Promise<KeyboardService> {
    const { discovery, capBits } = b
    const writable = b.readOnlyReason === undefined
    const loaded = await loadDeviceConfig(rpc, discovery)
    const snapshot = writable
        ? await discoverCapabilities(rpc, { discovery, revision: loaded.configVersion })
        : undefined
    // Its parts (the battery part above all) where it serves SENSOR.
    const sensor = servesSensor(discovery) ? buildSensorApi(rpc, { writable }) : undefined
    // A keymap this client cannot read makes the whole view read-only.
    const live = writable && !loaded.unreadable
    // Its pointer and gamepad, by the namespaces it LISTS: the pointer function
    // bit is set for mouse keys too, and firmware without a list has neither.
    const pointer = servesNamespace(discovery, Namespace.MOUSE)
    const gamepad = servesJoystick(discovery)
    const rated = verbServed(discovery, Namespace.COMMON, Cmd.GET_RATE_LIMITS) === 'yes'
    const has = (cap: number): boolean => capBits !== null && (capBits & cap) !== 0

    return new RemapprKeyboardService({
        rpc,
        deviceInfo: b.deviceInfo,
        config: loaded.config,
        configVersion: loaded.configVersion,
        layouts: loaded.layouts,
        activeLayoutId: loaded.activeLayoutId,
        maxLayers: loaded.maxLayers,
        // A config this client could not decode is never offered for saving:
        // the placeholder would overwrite the real one.
        ...(b.readOnlyReason !== undefined
            ? { readOnlyReason: b.readOnlyReason }
            : loaded.unreadable
              ? { readOnlyReason: loaded.unreadable }
              : {}),
        ...(loaded.deviceBlob ? { deviceBlob: loaded.deviceBlob } : {}),
        limits: discovery.limits,
        ...(snapshot?.limits.status === 'known' && snapshot.limits.skipped === 0
            ? { tableLimits: snapshot.limits.records }
            : {}),
        ...(snapshot?.behaviors.status === 'known'
            ? {
                  builtBehaviorIds: new Set(
                      snapshot.behaviors.entries.filter((e) => e.built).map((e) => e.id),
                  ),
              }
            : {}),
        ...(discovery.blePeer ? { blePeer: true } : {}),
        hwCaps: discovery.personality?.hwCaps,
        sensor,
        ...(pointer ? { motion: buildMouseMotionApi(rpc, { writable: live }) } : {}),
        ...(gamepad
            ? {
                  joystick: joystickApi(
                      buildJoystickApi(rpc, {
                          writable: live,
                          ...(sensor ? { axes: { layout: axesOf(rpc, 0), sensor } } : {}),
                      }),
                      joystickInputs(loaded.inputs),
                  ),
              }
            : {}),
        ...(rated ? { reportRate: buildReportRateApi(rpc, { writable: live }) } : {}),
        // A firmware that draws screens from its config serves the host values
        // they show.
        ...(servesHost(discovery)
            ? { hostValues: buildHostValuesApi(rpc), screens: buildScreensApi(sensor) }
            : {}),
        ...(b.nodes ? { nodes: b.nodes } : {}),
        ...(b.members ? { members: b.members } : {}),
        // Cluster diagnostics only where the firmware wired a source and said so.
        cluster: has(Cap.CLUSTER_DIAG) ? buildClusterApi(rpc) : undefined,
        // §5.2-E: only where the firmware wired unicode ops and said so.
        unicode: writable && has(Cap.UNICODE) ? buildUnicodeApi(rpc) : undefined,
        ...(b.sharesTransport ? { sharesTransport: true } : {}),
    })
}
