// pattern-check: skip — pure codec for the firmware's identity Feature report (one parser + field table), no abstraction family.
// The identity block a Remappr device answers on its control interface's
// Feature report (no report id): how a host recognises the device by reading
// alone, with no VID/PID (firmware lib/identity, wire_constants.h
// REMAPPR_WIRE_ID_*).
//
//   magic "RMPR" | u8 proto major | u8 proto minor | u8 fields length |
//   fields (u8 type | u8 len | value) | u16 CRC-16/Kermit, LE
//
// Unknown field types are skipped, so newer firmware never breaks this parser.

import { CommonVerb, Namespace, Status } from './protocol'
import { RELAY_READ_RETRIES, type RemapprRpc } from './rpc'

export const IDENTITY_MAGIC = [0x52, 0x4d, 0x50, 0x52] as const // "RMPR"
const HDR_LEN = 7
const CRC_LEN = 2
/** Bytes to request: the largest block fits (a dongle listing its nodes sends
 *  up to 140 B); a device answers its own report size. */
export const IDENTITY_READ_LEN = 256
/** One node field: uid[8] | personality | state | u16 LE short_id. The first
 *  dongle images send it without the short_id. */
const NODE_LEN = 12
const NODE_MIN_LEN = 10

/** State bits of a node field (wire_constants.h REMAPPR_WIRE_IDN_*). */
export const NodeState = {
    ONLINE: 0,
    SECURED: 1,
    /** A cluster member, reached through a coordinator's CLUSTER.RELAY: the
     *  listing device's own, or (on a dongle) one of its nodes'. */
    MEMBER: 2,
} as const

/** A node a relaying device reaches, from its identity: a dongle's bonded
 *  node, or a cluster member (NodeState.MEMBER). */
export interface IdentityNode {
    uid: Uint8Array
    personality: number
    /** Bit n = 1 << NodeState.* */
    state: number
    /** Its relay address (LIST_NODES short-id); absent from older dongles. */
    shortId?: number
}

export const IdentityFlag = {
    AUTH_REQUIRED: 0,
    CONFIG_LOCKED: 1,
    BOOTLOADER: 2,
    SAFE_MODE: 3,
    FACTORY_CONFIG: 4,
    LINK_BUSY: 5,
    COORDINATOR: 6,
    RELAYS: 7,
    DEV_USB_IDS: 8,
} as const

export interface DeviceIdentity {
    protoMajor: number
    protoMinor: number
    personality?: number
    /** Bit n = 1 << IdentityFlag.*; bigint so the set can grow past 32 bits. */
    flags?: bigint
    hwCaps?: bigint
    uid?: Uint8Array
    clusterId?: bigint
    fwVersion?: readonly [number, number, number, number]
    board?: Uint8Array
    configVersion?: number
    /** The nodes a dongle relays to, in field order (field 0x09, repeated). */
    nodes?: IdentityNode[]
    /** Field types this parser does not know, kept by number. */
    unknown: Map<number, Uint8Array>
}

const le = (v: Uint8Array): bigint =>
    v.reduceRight((acc, b) => (acc << 8n) | BigInt(b), 0n)

type Setter = (id: DeviceIdentity, v: Uint8Array) => void

/** One row per field type (wire_constants.h REMAPPR_WIRE_ID_*). */
const FIELDS: ReadonlyMap<number, Setter> = new Map<number, Setter>([
    [0x01, (id, v) => (id.personality = v[0] ?? 0)],
    [0x02, (id, v) => (id.flags = le(v))],
    [0x03, (id, v) => (id.hwCaps = le(v))],
    [0x04, (id, v) => (id.uid = v)],
    [0x05, (id, v) => (id.clusterId = le(v))],
    [
        0x06,
        (id, v) => (id.fwVersion = [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0]),
    ],
    [0x07, (id, v) => (id.board = v)],
    [0x08, (id, v) => (id.configVersion = Number(le(v.subarray(0, 4))))],
    [0x09, (id, v) => (id.nodes ??= []).push(...nodeOf(v))],
])

/** A node field as a one-entry list, empty when it is too short. */
function nodeOf(v: Uint8Array): IdentityNode[] {
    if (v.length < NODE_MIN_LEN) return []
    const node: IdentityNode = { uid: v.slice(0, 8), personality: v[8], state: v[9] }
    if (v.length >= NODE_LEN) node.shortId = v[10] | (v[11] << 8)
    return [node]
}

/** CRC-16/CCITT (Kermit), = firmware remappr_crc16_ccitt. */
export function crc16Kermit(data: Uint8Array): number {
    let crc = 0
    for (const b of data) {
        crc ^= b
        for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0x8408 : crc >>> 1
    }
    return crc
}

/** The identity in @p block, or null when it is not a valid Remappr identity
 *  (wrong magic, truncated, bad CRC, a field overrunning its block). Trailing
 *  zero padding after the CRC is ignored. Treat every field as untrusted. */
export function parseIdentity(block: Uint8Array): DeviceIdentity | null {
    if (block.length < HDR_LEN + CRC_LEN) return null
    if (IDENTITY_MAGIC.some((m, i) => block[i] !== m)) return null
    const end = HDR_LEN + block[6]
    if (end + CRC_LEN > block.length) return null
    const crc = block[end] | (block[end + 1] << 8)
    if (crc16Kermit(block.subarray(0, end)) !== crc) return null

    const id: DeviceIdentity = {
        protoMajor: block[4],
        protoMinor: block[5],
        unknown: new Map(),
    }
    for (let o = HDR_LEN; o + 2 <= end; ) {
        const type = block[o]
        const len = block[o + 1]
        if (o + 2 + len > end) return null
        const value = block.slice(o + 2, o + 2 + len)
        const set = FIELDS.get(type)
        if (set) set(id, value)
        else id.unknown.set(type, value)
        o += 2 + len
    }
    return id
}

const hex = (b: Uint8Array): string =>
    Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** The uid as the hex string hosts key a device by; undefined without one. */
export const uidHex = (id: Pick<DeviceIdentity, 'uid'> | null): string | undefined =>
    id?.uid?.length ? hex(id.uid) : undefined

export const hasFlag = (id: DeviceIdentity, bit: number): boolean =>
    ((id.flags ?? 0n) >> BigInt(bit)) & 1n ? true : false

/** The device's identity over the control protocol (GET_IDENTITY): for BLE,
 *  relayed nodes and anywhere the USB Feature report is not at hand. Null when
 *  the firmware predates the verb or answers no valid block. */
export async function readIdentity(
    rpc: Pick<RemapprRpc, 'callUniversalPlain'>,
    targetNode = 0,
): Promise<DeviceIdentity | null> {
    try {
        const r = await rpc.callUniversalPlain(Namespace.COMMON, CommonVerb.GET_IDENTITY, undefined, {
            targetNode,
            retries: RELAY_READ_RETRIES,
        })
        return r.status === Status.OK ? parseIdentity(r.data) : null
    } catch {
        return null
    }
}
