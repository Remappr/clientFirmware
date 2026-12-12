import { describe, expect, it } from 'vitest'

import { getFwInfo, parseFwInfo } from './fwInfo'
import { Status } from './protocol'
import type { RemapprRpc } from './rpc'

// The same records as control_cli's test_fw_info_pages_and_enter_bootloader.
const RECS = Uint8Array.from([
    1, 1, 1,
    3, 4, ...new TextEncoder().encode('u5a5'),
    4, 4, 0, 0, 1, 0,
    5, 8, 0, 2, 0x07, 4, 0x83, 0x04, 0x11, 0xdf,
    0x7e, 1, 9,
    6, 32, ...Array.from({ length: 32 }, (_, i) => i),
    7, 5, ...new TextEncoder().encode('local'),
])

describe('FW_GET_INFO', () => {
    it('parses every record and skips an unknown one', () => {
        expect(parseFwInfo(RECS)).toEqual({
            imageClass: 'keyboard',
            board: 'u5a5',
            versions: [{ image: 0, version: '0.1.0' }],
            routes: [{ index: 0, kind: 'usb-dfuse', software: true, manual: 'boot-pin-at-reset', usbId: { vid: 0x0483, pid: 0xdf11 } }],
            hwHash: Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(''),
            source: 'local',
        })
    })

    it('reads the pages', async () => {
        const rpc = {
            callUniversalPlain: async (_ns: number, _verb: number, arg: Uint8Array) => {
                const off = arg[0] | (arg[1] << 8)
                return { status: Status.OK, data: Uint8Array.from([RECS.length, 0, ...RECS.subarray(off, off + 10)]) }
            },
        } as unknown as RemapprRpc
        expect((await getFwInfo(rpc)).source).toBe('local')
    })
})
