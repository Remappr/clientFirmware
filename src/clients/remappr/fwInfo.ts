// COMMON.FW_GET_INFO (firmware update plan, phases 1a, 1c, 2, 3): the image
// class, unit id, board, versions, update routes and their bootloaders' USB
// serials, build identity, slot state and update settings, as a list of
// {u8 type, u8 len, bytes} records read in pages. Mirrors control_cli fw-info.
import { CommonVerb, Namespace, Status, statusName } from './protocol'
import type { RemapprRpc } from './rpc'

const REC = {
    CLASS: 1,
    UNIT_ID: 2,
    BOARD: 3,
    VERSION: 4,
    ROUTE: 5,
    HW_HASH: 6,
    SOURCE: 7,
    SLOT: 8,
    UPDATE: 9,
    BOOT_SERIAL: 10,
    HW_ID: 11,
} as const

export const FW_CLASSES = ['sim', 'keyboard', 'mouse', 'joystick', 'dongle', 'coproc'] as const
/** The fw-route `kind` enum, wire value = index + 1. */
export const FW_ROUTE_KINDS = [
    'usb-dfu',
    'usb-dfuse',
    'uf2',
    'nordic-dfu',
    'mcuboot-serial',
    'wb32-dfu',
    'remappr-slot',
] as const
/** fw-route `manual-entry`, wire value = index + 1 (0 = none). */
export const FW_MANUAL_ENTRY = ['button', 'reset-button', 'double-tap-reset', 'boot-pin-at-reset', 'key-at-plug'] as const

export interface FwRoute {
    index: number
    kind: string
    software: boolean
    manual?: string
    usbId?: { vid: number; pid: number }
    /** The device checks the image's signature (remappr-slot, MCUboot's usb-dfu). */
    checked: boolean
    /** An image that is not confirmed reverts by itself (remappr-slot only). */
    reverts: boolean
    /** The USB serial this route's bootloader shows (BOOT_SERIAL), which ties a
     *  bootloader on USB to this unit. */
    bootSerial?: string
}

/** MCUboot's slots (remappr-slot route only). */
export interface FwSlots {
    running: string
    /** Slot 1's image version, absent when slot 1 holds none. */
    slot1?: string
    confirmed: boolean
    /** Running a test image: it reverts unless confirmed. */
    test: boolean
    /** Slot 1 swaps in on the next reset. */
    pending: boolean
    /** Largest image FW_BEGIN takes, bytes. */
    maxImage: number
}

/** The TBL_UPDATE values in force; `defaults` names the fields not set by the config. */
export interface FwUpdateSettings {
    confirmWindowS: number
    confirmChecks: ('usb' | 'app')[]
    /** undefined: the first route software can enter. */
    bootloaderRoute?: number
    defaults: ('confirmWindowS' | 'confirmChecks' | 'bootloaderRoute')[]
}

export interface FwInfo {
    imageClass?: string
    unitId?: string
    board?: string
    /** The image's hardware id (`<maker>/<device>/<node>[@rev]`); absent on
     *  firmware from before HW_ID, which only has `board`. */
    hwId?: string
    /** Per image: 0 main, 1 coprocessor. */
    versions: { image: number; version: string }[]
    routes: FwRoute[]
    /** Hardware hash, hex; absent on a build from a hand-written overlay. */
    hwHash?: string
    source?: string
    slots?: FwSlots
    update?: FwUpdateSettings
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const ascii = (b: Uint8Array): string => new TextDecoder().decode(b)
const ver = (b: Uint8Array, o: number): string => `${b[o]}.${b[o + 1]}.${b[o + 2] | (b[o + 3] << 8)}`

/** The record list; unknown types are skipped, as the format allows. */
export function parseFwInfo(recs: Uint8Array): FwInfo {
    const out: FwInfo = { versions: [], routes: [] }
    const serials = new Map<number, string>()
    for (let o = 0; o + 2 <= recs.length; o += 2 + recs[o + 1]) {
        const v = recs.subarray(o + 2, o + 2 + recs[o + 1])
        switch (recs[o]) {
            case REC.CLASS:
                out.imageClass = FW_CLASSES[v[0]] ?? String(v[0])
                break
            case REC.UNIT_ID:
                out.unitId = hex(v)
                break
            case REC.BOARD:
                out.board = ascii(v)
                break
            case REC.HW_ID:
                out.hwId = ascii(v)
                break
            case REC.VERSION:
                out.versions.push({ image: v[0], version: `${v[1]}.${v[2]}.${v[3]}` })
                break
            case REC.ROUTE: {
                const flags = v[2]
                out.routes.push({
                    index: v[0],
                    kind: FW_ROUTE_KINDS[v[1] - 1] ?? String(v[1]),
                    software: (flags & 1) !== 0,
                    ...(flags & 2 ? { manual: FW_MANUAL_ENTRY[v[3] - 1] ?? String(v[3]) } : {}),
                    ...(flags & 4 ? { usbId: { vid: v[4] | (v[5] << 8), pid: v[6] | (v[7] << 8) } } : {}),
                    checked: (flags & 8) !== 0,
                    reverts: (flags & 16) !== 0,
                })
                break
            }
            case REC.HW_HASH:
                out.hwHash = hex(v)
                break
            case REC.SOURCE:
                out.source = ascii(v)
                break
            case REC.SLOT: {
                const f = v[9]
                out.slots = {
                    running: ver(v, 1),
                    ...(f & 8 ? { slot1: ver(v, 5) } : {}),
                    confirmed: (f & 1) !== 0,
                    test: (f & 2) !== 0,
                    pending: (f & 4) !== 0,
                    maxImage: (v[10] | (v[11] << 8) | (v[12] << 16) | (v[13] << 24)) >>> 0,
                }
                break
            }
            case REC.BOOT_SERIAL:
                serials.set(v[0], ascii(v.subarray(1)))
                break
            case REC.UPDATE: {
                const fields = ['confirmWindowS', 'confirmChecks', 'bootloaderRoute'] as const
                out.update = {
                    confirmWindowS: v[0] | (v[1] << 8),
                    confirmChecks: (['usb', 'app'] as const).filter((_, i) => v[2] & (1 << i)),
                    ...(v[3] !== 0xff ? { bootloaderRoute: v[3] } : {}),
                    defaults: fields.filter((_, i) => v[4] & (1 << i)),
                }
                break
            }
        }
    }
    for (const r of out.routes) {
        const sn = serials.get(r.index)
        if (sn !== undefined) r.bootSerial = sn
    }
    return out
}

/** Read every page of FW_GET_INFO and parse it. */
export async function getFwInfo(rpc: RemapprRpc): Promise<FwInfo> {
    const all: number[] = []
    let total = Infinity
    while (all.length < total) {
        const arg = new Uint8Array([all.length & 0xff, all.length >> 8])
        const reply = await rpc.callUniversalPlain(Namespace.COMMON, CommonVerb.FW_GET_INFO, arg)
        if (reply.status !== Status.OK) throw new Error(`FW_GET_INFO → ${statusName(reply.status)}`)
        const d = reply.data
        total = d[0] | (d[1] << 8)
        if (d.length <= 2 && all.length < total) throw new Error('FW_GET_INFO: empty page')
        all.push(...d.subarray(2))
    }
    return parseFwInfo(Uint8Array.from(all.slice(0, total)))
}

export interface FwImageIdentity {
    ok: boolean
    error?: string
    warning?: string
}

/**
 * Pre-flight before FW_BEGIN: may this image go on this device? The hardware
 * id (the board target on firmware that has no HW_ID yet) must match; a
 * differing hardware hash (the image's TLV 0xA2, its first 8 bytes as 16 hex
 * characters) only warns, since a pinout change is a deliberate update.
 */
export function checkFwImageIdentity(
    deviceInfo: FwInfo,
    candidate: { hwId?: string; board?: string; hwHashPrefix?: string },
): FwImageIdentity {
    const have = deviceInfo.hwId ?? deviceInfo.board
    const want = candidate.hwId ?? candidate.board
    if (have !== undefined && want !== undefined && have !== want) {
        return { ok: false, error: `This image is for "${want}", but the device is "${have}"` }
    }
    const a = deviceInfo.hwHash?.slice(0, 16).toLowerCase()
    const b = candidate.hwHashPrefix?.slice(0, 16).toLowerCase()
    if (a && b && a !== b) {
        return { ok: true, warning: 'Image hardware pinout/config differs from running firmware' }
    }
    return { ok: true }
}
