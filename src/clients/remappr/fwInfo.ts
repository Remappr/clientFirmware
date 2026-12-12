// COMMON.FW_GET_INFO (firmware update plan, phases 1a + 1c): the image class,
// unit id, board, versions, update routes and build identity, as a list of
// {u8 type, u8 len, bytes} records read in pages. Mirrors control_cli fw-info.
import { CommonVerb, Namespace, Status, statusName } from './protocol'
import type { RemapprRpc } from './rpc'

const REC = { CLASS: 1, UNIT_ID: 2, BOARD: 3, VERSION: 4, ROUTE: 5, HW_HASH: 6, SOURCE: 7 } as const

export const FW_CLASSES = ['sim', 'keyboard', 'mouse', 'joystick', 'dongle', 'coproc'] as const
/** The fw-route `kind` enum, wire value = index + 1. */
export const FW_ROUTE_KINDS = ['usb-dfu', 'usb-dfuse', 'uf2', 'nordic-dfu', 'mcuboot-serial', 'wb32-dfu'] as const
/** fw-route `manual-entry`, wire value = index + 1 (0 = none). */
export const FW_MANUAL_ENTRY = ['button', 'reset-button', 'double-tap-reset', 'boot-pin-at-reset', 'key-at-plug'] as const

export interface FwRoute {
    index: number
    kind: string
    software: boolean
    manual?: string
    usbId?: { vid: number; pid: number }
}

export interface FwInfo {
    imageClass?: string
    unitId?: string
    board?: string
    /** Per image: 0 main, 1 coprocessor. */
    versions: { image: number; version: string }[]
    routes: FwRoute[]
    /** Hardware hash, hex; absent on a build from a hand-written overlay. */
    hwHash?: string
    source?: string
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const ascii = (b: Uint8Array): string => new TextDecoder().decode(b)

/** The record list; unknown types are skipped, as the format allows. */
export function parseFwInfo(recs: Uint8Array): FwInfo {
    const out: FwInfo = { versions: [], routes: [] }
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
                })
                break
            }
            case REC.HW_HASH:
                out.hwHash = hex(v)
                break
            case REC.SOURCE:
                out.source = ascii(v)
                break
        }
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
