// Pattern check: Facade (Tier 1) — extended — buildNodesApi backs the
// `service.nodes` facade (sibling of keyTest/wireless/rgb): list() maps the
// DONGLE roster to firmware-neutral NodeViews; open() gives a mouse or a
// joystick the same service it has on its own transport, every call relayed
// to its short-id (they hold no §19 session, so their changes go plaintext),
// and a keyboard its RemapprKeyboardService over relayRpc (read-only when the
// node wants a sealed session, which the relay does not carry yet). The
// dongle's RPC is shared; node views never tear it down.
import type {
    KeyboardService,
    NodeClusterRole,
    NodesApi,
    NodeView,
} from '../../service'
import type { DeviceKind } from '../../devices/types'
import type { DeviceInfo } from '../../types'
import { Personality } from '../../config/compilers/remappr/blobWriter'

import { loadDeviceConfig } from './configRead'
import { deviceKind } from './deviceKind'
import {
    buildJoystickService,
    buildMouseService,
    type DeviceSite,
} from './deviceServices'
import { discover, type DiscoveryResult } from './discovery'
import {
    changeChannels,
    clearAllBonds,
    forgetNode,
    getLinkStats,
    getPipeTable,
    listNodes,
    openPairWindow,
    setDongleNkro,
    unpairRadio,
    type ChannelChange,
    type LinkStats,
    type PipeTable,
} from './nodes'
import { Cap, Cmd, parseCapabilities, Status } from './protocol'
import type { DeviceInfo as RawDeviceInfo, NodeRecord } from './protocol'
import { buildClusterApi } from './clusterView'
import type { RemapprRpc } from './rpc'
import { RemapprKeyboardService } from './service'
import { hasFlag, IdentityFlag, readIdentity, uidHex } from './deviceIdentity'
import { relayRpc } from './relayRpc'

/** "0x0007"-style short-id, for labels and node device names. */
const hexId = (shortId: number): string =>
    `0x${shortId.toString(16).padStart(4, '0')}`

/** The roster's byte is the node's personality (role.h), as RUCP §5.9 says.
 *  Only node personalities name a kind: a dongle (4) or a recovery image (3)
 *  is never a node, and a config tool reads 0. Dongles before the joystick
 *  radio leg wrote the radio device type here, which agrees for keyboard (1)
 *  and mouse (2), the only nodes they could pair. */
export const KIND_BY_NODE_PERSONALITY: Readonly<Partial<Record<number, DeviceKind>>> = {
    [Personality.keyboard]: 'keyboard',
    [Personality.mouse]: 'mouse',
    [Personality.joystick]: 'joystick',
}

/** The word a node goes by in the roster and in its device name; a node of no
 *  known kind is a "Node". */
const KIND_NAME: Readonly<Record<DeviceKind, string>> = {
    keyboard: 'Keyboard',
    mouse: 'Mouse',
    joystick: 'Joystick',
    dongle: 'Dongle',
}

/** §5 election-role bits (firmware enum remappr_node_role, node_election.h).
 *  A node may hold several; the first match in CLUSTER_ROLE_BITS names it. */
const ROLE_STANDALONE_MAIN = 0x01
const ROLE_CLUSTER_MAIN = 0x02
const ROLE_FOLLOWER = 0x04

const CLUSTER_ROLE_BITS: ReadonlyArray<readonly [number, NodeClusterRole]> = [
    [ROLE_CLUSTER_MAIN, 'coordinator'],
    [ROLE_FOLLOWER, 'follower'],
    [ROLE_STANDALONE_MAIN, 'standalone'],
]

/** The node's cluster role from its §5 role byte; undefined when it holds
 *  none of the three (0 = it never reported one). */
function clusterRoleOf(nodeRole: number): NodeClusterRole | undefined {
    return CLUSTER_ROLE_BITS.find(([bit]) => (nodeRole & bit) !== 0)?.[1]
}

/** The device_id tail, or undefined when the bond pre-dates it (all zero). */
function deviceIdOf(tail: string): string | undefined {
    return /^0*$/.test(tail) ? undefined : tail
}

/** Map a wire node record onto the firmware-neutral UI view. */
function toNodeView(r: NodeRecord): NodeView {
    const kind = KIND_BY_NODE_PERSONALITY[r.personality]
    const clusterRole = clusterRoleOf(r.nodeRole)
    const deviceId = deviceIdOf(r.deviceIdTail)
    return {
        id: r.shortId,
        label: `${kind ? KIND_NAME[kind] : 'Node'} ${hexId(r.shortId)}`,
        personality: r.personality,
        ...(kind ? { kind } : {}),
        online: r.online,
        secured: r.secured,
        ...(deviceId ? { deviceId } : {}),
        bonded: r.bonded,
        rssi: r.rssi,
        hopCount: r.hopCount,
        isMaster: r.master,
        nodeRole: r.nodeRole,
        ...(clusterRole ? { clusterRole } : {}),
        ...(r.battery === null
            ? {}
            : { battery: { level: r.battery, charging: r.charging } }),
    }
}

/** Build the client DeviceInfo for a behind-dongle node. The node has no
 *  transport of its own, so vid/pid are 0 (it's reached through the dongle). */
function nodeDeviceInfo(
    shortId: number,
    raw: RawDeviceInfo,
    what = 'Node',
    uid?: string,
): DeviceInfo {
    return {
        name: `Remappr ${what} ${hexId(shortId)}`,
        firmware: 'remappr',
        firmwareVersion: `${raw.fwMajor}.${raw.fwMinor}.${raw.fwPatch}`,
        vid: 0,
        pid: 0,
        ...(uid ? { uid } : {}),
    }
}

/** A mouse or joystick behind the dongle: the same service as on its own
 *  transport, every call addressed to the node's short-id. It borrows the
 *  dongle's RPC, so it never closes it. */
function nodeSite(
    rpc: RemapprRpc,
    id: number,
    discovery: DiscoveryResult,
    uid: string | undefined,
): DeviceSite {
    const kind = KIND_NAME[deviceKind(discovery)]
    return {
        rpc,
        discovery,
        deviceInfo: nodeDeviceInfo(id, discovery.deviceInfo, kind, uid),
        targetNode: id,
    }
}

type NodeViewOpener = (
    rpc: RemapprRpc,
    id: number,
    discovery: DiscoveryResult,
    uid: string | undefined,
) => Promise<KeyboardService>

/** Why a keyboard behind the dongle that wants a sealed session opens read-only. */
export const SEALED_RELAY_REASON =
    'This keyboard only takes changes over a secured link, which the dongle cannot carry yet. Connect it over USB to edit it.'

/** Node kinds with their own view; any other node opens as a keymap. */
const VIEW_BY_KIND: Readonly<Partial<Record<DeviceKind, NodeViewOpener>>> = {
    mouse: (rpc, id, discovery, uid) =>
        buildMouseService(nodeSite(rpc, id, discovery, uid)),
    joystick: (rpc, id, discovery, uid) =>
        buildJoystickService(nodeSite(rpc, id, discovery, uid)),
}

/**
 * The `nodes` facade for a Remappr device. On a dongle, `list()` returns the
 * bonded roster and `open(id)` yields a view of one node; on a
 * directly-attached keyboard the roster is empty and `open` rejects.
 */
export function buildNodesApi(rpc: RemapprRpc): NodesApi {
    // Node uids read through the relay, by short-id and device_id tail (a
    // re-pair can hand the short-id to another node). Only answers are kept:
    // a node without the verb is asked again on the next list.
    const uids = new Map<string, string>()
    const uidKey = (r: NodeRecord): string => `${r.shortId}:${r.deviceIdTail}`
    const nodeUid = async (r: NodeRecord): Promise<string | undefined> => {
        const known = uids.get(uidKey(r))
        if (known || !r.online) return known
        const uid = uidHex(await readIdentity(rpc, r.shortId))
        if (uid) uids.set(uidKey(r), uid)
        return uid
    }

    return {
        async list(): Promise<NodeView[]> {
            const records = await listNodes(rpc)
            if (records.length === 0) return []
            // The dongle's own identity names its nodes by short-id: one local
            // read instead of a relayed one per node (older dongles: relayed).
            const own = await readIdentity(rpc).catch(() => null)
            for (const n of own?.nodes ?? []) {
                const r = records.find((x) => x.shortId === n.shortId)
                const uid = uidHex(n)
                if (r && uid) uids.set(uidKey(r), uid)
            }
            const views: NodeView[] = []
            // One relayed read at a time: the relay serves one request.
            for (const r of records) {
                const uid = await nodeUid(r)
                views.push(uid ? { ...toNodeView(r), uid } : toNodeView(r))
            }
            return views
        },

        async open(id: number): Promise<KeyboardService> {
            // Relayed discovery + config read, all addressed by the node short-id
            // (§6.2 universal COMMON relay). HW-proven read path.
            const discovery = await discover(rpc, { targetNode: id })
            const identity = await readIdentity(rpc, id)
            const uid = uidHex(identity)
            const openView = VIEW_BY_KIND[deviceKind(discovery)]
            if (openView) return openView(rpc, id, discovery, uid)
            const loaded = await loadDeviceConfig(rpc, discovery, {
                targetNode: id,
            })
            // Unknown kinds open as a keymap too; only a node that says it is a
            // keyboard is named one.
            const what =
                discovery.personality?.personality === Personality.keyboard
                    ? KIND_NAME.keyboard
                    : undefined

            // Edits ride the relay in plaintext; a node that wants a sealed
            // session for them (§19 auth on) stays read-only.
            const sealed =
                !!identity && hasFlag(identity, IdentityFlag.AUTH_REQUIRED)

            const relayed = relayRpc(rpc, id)
            // Cluster status where the node advertises it (Cap.CLUSTER_DIAG),
            // read through the relay like the rest.
            const caps = await relayed
                .callPlain(Cmd.GET_CAPABILITIES)
                .then((r) => (r.status === Status.OK ? parseCapabilities(r.data) : 0))
                .catch(() => 0)

            return new RemapprKeyboardService({
                rpc: relayed,
                ...((caps & Cap.CLUSTER_DIAG) !== 0
                    ? { cluster: buildClusterApi(relayed) }
                    : {}),
                deviceInfo: nodeDeviceInfo(id, discovery.deviceInfo, what, uid),
                config: loaded.config,
                configVersion: loaded.configVersion,
                layouts: loaded.layouts,
                activeLayoutId: loaded.activeLayoutId,
                maxLayers: loaded.maxLayers,
                limits: discovery.limits,
                ...(sealed ? { readOnlyReason: SEALED_RELAY_REASON } : {}),
                // The view borrows the dongle's RPC: disconnecting it must not
                // close the dongle.
                sharesTransport: true,
            })
        },

        openPairWindow(open = true): Promise<boolean> {
            return openPairWindow(rpc, open)
        },

        forgetNode(id: number): Promise<void> {
            return forgetNode(rpc, id)
        },

        unpairRadio(id: number): Promise<void> {
            return unpairRadio(rpc, id)
        },

        clearAllBonds(): Promise<number> {
            return clearAllBonds(rpc)
        },

        setNkro(enabled?: boolean): Promise<boolean> {
            return setDongleNkro(rpc, enabled)
        },

        getLinkStats(): Promise<LinkStats> {
            return getLinkStats(rpc)
        },

        changeChannels(channels?: number[]): Promise<ChannelChange> {
            return changeChannels(
                rpc,
                channels ? { kind: 'list', channels } : { kind: 'bad' },
            )
        },

        getPipeTable(): Promise<PipeTable> {
            return getPipeTable(rpc)
        },
    }
}
