import { describe, expect, it } from 'vitest'

import { checkFwImageIdentity, getFwInfo, parseFwInfo } from './fwInfo'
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
            routes: [{ index: 0, kind: 'usb-dfuse', software: true, manual: 'boot-pin-at-reset', usbId: { vid: 0x0483, pid: 0xdf11 }, checked: false, reverts: false }],
            hwHash: Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join(''),
            source: 'local',
        })
    })

    it('parses the phase 2 records: the slot route, the slots and the update settings', () => {
        const recs = Uint8Array.from([
            5, 8, 1, 7, 0x18, 0, 0, 0, 0, 0,
            8, 14, 0, 1, 2, 3, 0, 1, 2, 4, 0, 0x0a, 0x00, 0x40, 0x1d, 0x00,
            9, 5, 30, 0, 0x02, 0xff, 0x06,
        ])
        expect(parseFwInfo(recs)).toEqual({
            versions: [],
            routes: [{ index: 1, kind: 'remappr-slot', software: false, checked: true, reverts: true }],
            slots: { running: '1.2.3', slot1: '1.2.4', confirmed: false, test: true, pending: false, maxImage: 0x1d4000 },
            update: { confirmWindowS: 30, confirmChecks: ['app'], defaults: ['confirmChecks', 'bootloaderRoute'] },
        })
    })

    it('ties a bootloader serial (record 0x0a) to its route', () => {
        const recs = Uint8Array.from([
            5, 8, 0, 2, 0x05, 4, 0x83, 0x04, 0x11, 0xdf,
            10, 13, 0, ...new TextEncoder().encode('203731583936'),
        ])
        expect(parseFwInfo(recs).routes[0].bootSerial).toBe('203731583936')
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

describe('HW_ID and the image pre-flight check', () => {
    it('parses HW_ID (0x0B)', () => {
        const id = new TextEncoder().encode('acme/k1/main@2')
        expect(parseFwInfo(Uint8Array.from([0x0b, id.length, ...id])).hwId).toBe('acme/k1/main@2')
    })

    const hash = 'ab'.repeat(32)
    const dev = { versions: [], routes: [], hwId: 'acme/k1/main', board: 'nucleo', hwHash: hash }

    it('accepts the same hardware id and hash', () => {
        expect(checkFwImageIdentity(dev, { hwId: 'acme/k1/main', hwHashPrefix: hash.slice(0, 16) })).toEqual({ ok: true })
    })

    it('refuses another product or side by hardware id', () => {
        const r = checkFwImageIdentity(dev, { hwId: 'acme/k1/right' })
        expect(r.ok).toBe(false)
        expect(r.error).toContain('acme/k1/right')
    })

    it('falls back to board on firmware without HW_ID', () => {
        const old = { versions: [], routes: [], board: 'nucleo' }
        expect(checkFwImageIdentity(old, { board: 'nucleo' }).ok).toBe(true)
        expect(checkFwImageIdentity(old, { board: 'promicro' }).ok).toBe(false)
        expect(checkFwImageIdentity(old, { hwId: 'acme/k1/main' }).ok).toBe(false)
    })

    it('warns, but allows, when the hardware hash differs', () => {
        const r = checkFwImageIdentity(dev, { hwId: 'acme/k1/main', hwHashPrefix: '00'.repeat(8) })
        expect(r).toEqual({ ok: true, warning: 'Image hardware pinout/config differs from running firmware' })
    })

    it('stays quiet when either side lacks a hash', () => {
        expect(checkFwImageIdentity({ ...dev, hwHash: undefined }, { hwId: 'acme/k1/main', hwHashPrefix: '00'.repeat(8) })).toEqual({ ok: true })
        expect(checkFwImageIdentity(dev, { hwId: 'acme/k1/main' })).toEqual({ ok: true })
    })
})
