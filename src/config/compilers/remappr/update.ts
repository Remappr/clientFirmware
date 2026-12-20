// Firmware update settings (`node.update`) <-> TBL_UPDATE (id 27). Shared by
// the keymap compiler (index.ts) and its decoder (decode.ts). Byte layout
// mirrors firmware lib/config_blob/include/remappr/config_blob.h.
import type { ConfigUpdateSettings } from '../../types'
import { ByteReader } from './decode'
import {
    UPDATE_ROUTE_DEFAULT,
    UpdateCheck,
    UpdateSet,
    type UpdateTableRecord,
} from './blobWriter'

/** Settings -> TBL_UPDATE record, or undefined when they set nothing (no table
 *  already means the firmware defaults). */
export function updateRecord(s: ConfigUpdateSettings): UpdateTableRecord | undefined {
    let set = 0
    if (s.confirmWindowS !== undefined) set |= UpdateSet.confirmS
    if (s.confirmChecks !== undefined) set |= UpdateSet.checks
    if (s.bootloaderRoute !== undefined) set |= UpdateSet.route
    if (set === 0) return undefined
    return {
        set,
        confirmS: s.confirmWindowS ?? 0,
        checks: (s.confirmChecks ?? []).reduce((acc, c) => acc | UpdateCheck[c], 0),
        route: s.bootloaderRoute ?? UPDATE_ROUTE_DEFAULT,
    }
}

/** TBL_UPDATE payload at @p start -> settings, keeping only the fields the set
 *  mask names. The caller checks the frame holds UPDATE_TBL_LEN bytes. */
export function readUpdate(bytes: Uint8Array, start: number): ConfigUpdateSettings {
    const r = new ByteReader(bytes)
    r.seek(start)
    const set = r.u8()
    const confirmS = r.u16()
    const checks = r.u8()
    const route = r.u8()
    const out: ConfigUpdateSettings = {}
    if (set & UpdateSet.confirmS) out.confirmWindowS = confirmS
    if (set & UpdateSet.checks)
        out.confirmChecks = (['usb', 'app'] as const).filter((c) => checks & UpdateCheck[c])
    if (set & UpdateSet.route && route !== UPDATE_ROUTE_DEFAULT) out.bootloaderRoute = route
    return out
}
