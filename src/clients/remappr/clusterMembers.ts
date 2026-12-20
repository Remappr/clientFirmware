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
import type { KeyboardService, MembersApi, MemberView } from '../../service'
import type { DeviceInfo } from '../../types'

import { buildKeyboardService } from './keyboardBuild'
import { deviceKind } from './deviceKind'
import { buildJoystickService, buildMouseService, type DeviceSite } from './deviceServices'
import { hasFlag, IdentityFlag, readIdentity, uidHex } from './deviceIdentity'
import { discover } from './discovery'
import { listNodes } from './nodes'
import {
    Cap,
    ClusterLink,
    Cmd,
    ClusterVerb,
    type ClusterMember,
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

function toMemberView(m: ClusterMember, via: number): MemberView {
    const kind = memberKind(m.functionBits)
    return {
        uid: uidHex(m)!,
        shortId: m.shortId,
        via,
        ...(kind ? { kind } : {}),
        side: m.side,
        firmwareVersion: m.fw.join('.'),
        ...(m.battery === null ? {} : { battery: { level: m.battery, charging: false } }),
    }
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
export function buildMembersApi(rpc: RemapprRpc, opts: { viaNodes?: boolean } = {}): MembersApi {
    const list = async (): Promise<MemberView[]> => {
        if (!opts.viaNodes) return (await listMembers(rpc)).map((m) => toMemberView(m, 0))
        const views: MemberView[] = []
        for (const n of await listNodes(rpc)) {
            if (!n.secured) continue
            const members = await listMembers(rpc, n.shortId).catch(() => [])
            views.push(...members.map((m) => toMemberView(m, n.shortId)))
        }
        return views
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
    }
}
