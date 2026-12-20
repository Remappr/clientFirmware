// Pattern check: Facade (Tier 1) — extended — buildMembersApi backs
// `service.members` (sibling of `service.nodes`); a member view runs on
// relayRpc with the member's short-id, every call nested in CLUSTER.RELAY.
//
// Universal device model §7.3/§7.4: an app attached to the coordinator (or to
// the dongle the coordinator is bonded to) reaches a member through the
// coordinator's CLUSTER.RELAY. The relay carries universal (0xE2) frames only,
// so the legacy flat verbs go as the same commands in the COMMON namespace. A
// member takes a write as on its own USB: in plaintext when its control auth
// is off. A sealed frame (auth on) does not fit the relay's 51-byte room, so
// such a member opens read-only.
import type { KeyboardService, MemberLink, MembersApi, MemberView } from '../../service'
import type { DeviceInfo } from '../../types'

import { buildKeyboardService } from './keyboardBuild'
import { deviceKind } from './deviceKind'
import { buildJoystickService, buildMouseService, type DeviceSite } from './deviceServices'
import { hasFlag, IdentityFlag, readIdentity, uidHex } from './deviceIdentity'
import { discover, readNodeManifest } from './discovery'
import { listNodes } from './nodes'
import {
    Cap,
    ClusterLink,
    Cmd,
    ClusterVerb,
    CLUSTER_FORGET_PEER,
    type ClusterMember,
    type Manifest,
    Namespace,
    parseCapabilities,
    parseClusterMembers,
    Status,
    statusName,
} from './protocol'
import { relayRpc } from './relayRpc'
import { RELAY_READ_RETRIES, type RemapprRpc } from './rpc'

/** Why a member whose control auth is on opens read-only. */
export const SEALED_MEMBER_REASON =
    'This device only takes changes over a secured link, which its cluster link cannot carry yet. Connect it over USB to edit it.'

/** Every member the coordinator at `targetNode` lists (GET_MEMBERS, paged),
 *  without the coordinator itself. Empty when it serves no CLUSTER namespace. */
export async function listMembers(rpc: RemapprRpc, targetNode = 0): Promise<ClusterMember[]> {
    const out: ClusterMember[] = []
    for (let start = 0; ; ) {
        const r = await rpc.callUniversalPlain(
            Namespace.CLUSTER,
            ClusterVerb.GET_MEMBERS,
            Uint8Array.of(start),
            targetNode ? { targetNode, retries: RELAY_READ_RETRIES } : {},
        )
        if (r.status !== Status.OK) {
            if (start === 0) return [] // no cluster here
            throw new Error(`GET_MEMBERS → ${statusName(r.status)}`)
        }
        const page = parseClusterMembers(r.data)
        out.push(...page.members)
        start += page.members.length
        if (page.members.length === 0 || start >= page.total) break
    }
    return out.filter((m) => m.link !== ClusterLink.SELF)
}

/** What a member is, from the host functions it serves (firmware function.h). */
const FN_KEYS = 0x07 // keyboard | consumer | system control
const FN_POINTER = 0x08
const FN_GAMEPAD = 0x10

function memberKind(fn: number): MemberView['kind'] {
    if (fn & FN_KEYS) return 'keyboard'
    if (fn & FN_POINTER) return 'mouse'
    if (fn & FN_GAMEPAD) return 'joystick'
    return undefined
}

const LINK: Readonly<Record<number, MemberLink>> = {
    [ClusterLink.NODE_BUS]: 'wired',
    [ClusterLink.ESB_PEER]: 'esb',
    [ClusterLink.BLE_PEER]: 'ble',
}

/** What a coordinator's manifest says it can do to its roster. */
export interface CoordinatorCaps {
    rekey: boolean
    forget: boolean
}

export function coordinatorCaps(manifest: Manifest | undefined): CoordinatorCaps {
    const verbs = manifest?.namespaces.find((n) => n.namespace === Namespace.CLUSTER)?.verbs ?? []
    const has = (verb: number) => verbs.some((v) => v.verb === verb)
    return { rekey: has(ClusterVerb.REKEY), forget: has(ClusterVerb.FORGET) }
}

function toMemberView(m: ClusterMember, via: number, caps: CoordinatorCaps): MemberView {
    const kind = memberKind(m.functionBits)
    const link = LINK[m.link]
    return {
        uid: uidHex(m)!,
        shortId: m.shortId,
        via,
        ...(kind ? { kind } : {}),
        side: m.side,
        firmwareVersion: m.fw.join('.'),
        ...(m.battery === null ? {} : { battery: { level: m.battery, charging: false } }),
        ...(link ? { link } : {}),
        rekeyable: caps.rekey,
        forgettable: caps.forget,
    }
}

/** FORGET's refusals, worded for the user. */
function forgetError(status: number): Error {
    if (status === Status.ERR_STATE)
        return new Error(
            'This member is still connected by cable or through another member: disconnect it first. Only the cluster coordinator can remove members.',
        )
    if (status === Status.ERR_ARG) return new Error('The coordinator has no such member')
    return new Error(`CLUSTER.FORGET → ${statusName(status)}`)
}

/** The client DeviceInfo for a member: no transport of its own. */
function memberDeviceInfo(m: MemberView, fw: string, uid?: string): DeviceInfo {
    const what = m.kind ? m.kind[0].toUpperCase() + m.kind.slice(1) : 'Device'
    return {
        name: `Remappr ${what} (member 0x${m.shortId.toString(16).padStart(2, '0')})`,
        firmware: 'remappr',
        firmwareVersion: fw,
        vid: 0,
        pid: 0,
        ...(uid ? { uid } : {}),
    }
}

/** Open member `m`: the service its kind has on its own transport, every call
 *  nested in CLUSTER.RELAY. The view borrows the coordinator's RPC. */
async function openMember(rpc: RemapprRpc, m: MemberView): Promise<KeyboardService> {
    const relayed = relayRpc(rpc, m.via, m.shortId)
    const discovery = await discover(relayed)
    const identity = await readIdentity(relayed)
    const uid = uidHex(identity) ?? m.uid
    const raw = discovery.deviceInfo
    const deviceInfo = memberDeviceInfo(m, `${raw.fwMajor}.${raw.fwMinor}.${raw.fwPatch}`, uid)
    const kind = deviceKind(discovery)
    if (kind === 'mouse' || kind === 'joystick') {
        const site: DeviceSite = { rpc: relayed, discovery, deviceInfo, targetNode: 0 }
        return kind === 'mouse' ? buildMouseService(site) : buildJoystickService(site)
    }
    const caps = await relayed
        .callPlain(Cmd.GET_CAPABILITIES)
        .then((r) => (r.status === Status.OK ? parseCapabilities(r.data) : null))
        .catch(() => null)
    // Edits ride the relay in plaintext; firmware that wants a §19 session for
    // them (or predates saying so) stays read-only, as a dongle node does.
    const sealed =
        caps === null ||
        (caps & Cap.AUTH) !== 0 ||
        (identity !== null && hasFlag(identity, IdentityFlag.AUTH_REQUIRED))
    return buildKeyboardService(relayed, {
        discovery,
        deviceInfo,
        capBits: caps,
        ...(sealed ? { readOnlyReason: SEALED_MEMBER_REASON } : {}),
        // Disconnecting the view must not close the coordinator (or dongle).
        sharesTransport: true,
    })
}

/**
 * The `members` facade. On a coordinator, its own members; on a dongle
 * (`viaNodes`), the members of every secured node that coordinates a cluster.
 * One relayed read at a time: a relay serves one request.
 */
export function buildMembersApi(
    rpc: RemapprRpc,
    opts: { viaNodes?: boolean; /** The attached device's, from its discovery. */ manifest?: Manifest } = {},
): MembersApi {
    const capabilities = async (via = 0): Promise<CoordinatorCaps> =>
        coordinatorCaps(via === 0 && opts.manifest ? opts.manifest : await readNodeManifest(rpc, via))
    // One manifest read per coordinator that has members.
    const views = async (via: number, members: ClusterMember[]): Promise<MemberView[]> => {
        if (members.length === 0) return []
        const caps = await capabilities(via)
        return members.map((m) => toMemberView(m, via, caps))
    }
    const list = async (): Promise<MemberView[]> => {
        if (!opts.viaNodes) return views(0, await listMembers(rpc))
        const out: MemberView[] = []
        for (const n of await listNodes(rpc)) {
            if (!n.secured) continue
            out.push(...(await views(n.shortId, await listMembers(rpc, n.shortId).catch(() => []))))
        }
        return out
    }

    async function forget(shortId: number, via = 0): Promise<void> {
        if (!Number.isInteger(shortId) || shortId < 0 || shortId > 0xffff)
            throw new Error(`member short-id ${shortId} out of range`)
        const r = await rpc.callMutation(
            Namespace.CLUSTER,
            ClusterVerb.FORGET,
            Uint8Array.of(shortId & 0xff, shortId >> 8),
            via ? { targetNode: via } : undefined,
        )
        if (r.status !== Status.OK) throw forgetError(r.status)
    }

    return {
        list,
        async open(uid: string): Promise<KeyboardService> {
            const m = (await list()).find((v) => v.uid === uid)
            if (!m) throw new Error('No cluster member with this id is connected')
            return openMember(rpc, m)
        },
        async rekey(via = 0): Promise<void> {
            const r = await rpc.callMutation(
                Namespace.CLUSTER,
                ClusterVerb.REKEY,
                undefined,
                via ? { targetNode: via } : undefined,
            )
            if (r.status !== Status.OK) throw new Error(`CLUSTER.REKEY → ${statusName(r.status)}`)
        },
        forget,
        forgetPeer: (via = 0): Promise<void> => forget(CLUSTER_FORGET_PEER, via),
        capabilities,
    }
}
