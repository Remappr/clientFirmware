import { describe, expect, it } from 'vitest'
import type { Transport } from '../../transport'
import { remapprAdapter } from './adapter'
import {
    crc16Kermit,
    hasFlag,
    IdentityFlag,
    parseIdentity,
    readIdentity,
} from './deviceIdentity'
import { CommonVerb, Namespace, Status } from './protocol'

/** An identity block as firmware lib/identity encodes it. */
function block(fields: number[], major = 2, minor = 0): Uint8Array {
    const body = [0x52, 0x4d, 0x50, 0x52, major, minor, fields.length, ...fields]
    const crc = crc16Kermit(Uint8Array.from(body))
    return Uint8Array.from([...body, crc & 0xff, crc >> 8])
}

describe('parseIdentity', () => {
    it('matches the firmware CRC check value', () => {
        expect(crc16Kermit(new TextEncoder().encode('123456789'))).toBe(0x2189)
    })

    it('reads every known field, ignoring zero padding', () => {
        const id = parseIdentity(
            Uint8Array.from([
                ...block([
                    0x01, 1, 4, // personality dongle
                    0x02, 2, 0x10, 0x01, // factory-config + dev-usb-ids
                    0x03, 4, 0x03, 0, 0, 0x01, // hw_caps
                    0x04, 8, 1, 2, 3, 4, 5, 6, 7, 8, // uid
                    0x05, 8, 0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11, // cluster
                    0x06, 4, 0, 1, 1, 0, // fw version
                    0x08, 4, 0xd4, 0xc3, 0xb2, 0xa1, // config version
                ]),
                0,
                0,
                0,
            ]),
        )
        expect(id).not.toBeNull()
        expect(id!.protoMajor).toBe(2)
        expect(id!.personality).toBe(4)
        expect(hasFlag(id!, IdentityFlag.FACTORY_CONFIG)).toBe(true)
        expect(hasFlag(id!, IdentityFlag.DEV_USB_IDS)).toBe(true)
        expect(hasFlag(id!, IdentityFlag.AUTH_REQUIRED)).toBe(false)
        expect(id!.hwCaps).toBe(0x01000003n)
        expect(Array.from(id!.uid!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
        expect(id!.clusterId).toBe(0x1122334455667788n)
        expect(id!.fwVersion).toEqual([0, 1, 1, 0])
        expect(id!.configVersion).toBe(0xa1b2c3d4)
    })

    it('keeps unknown field types by number', () => {
        const id = parseIdentity(block([0x01, 1, 1, 0x7e, 2, 9, 9]))
        expect(Array.from(id!.unknown.get(0x7e)!)).toEqual([9, 9])
    })

    it('rejects foreign or damaged blocks', () => {
        const good = block([0x01, 1, 1])
        expect(parseIdentity(good)).not.toBeNull()
        expect(parseIdentity(Uint8Array.from([0x58, ...good.slice(1)]))).toBeNull()
        const badCrc = good.slice()
        badCrc[badCrc.length - 1] ^= 0xff
        expect(parseIdentity(badCrc)).toBeNull()
        expect(parseIdentity(good.slice(0, 8))).toBeNull()
        expect(parseIdentity(block([0x01, 5, 1]))).toBeNull()
    })
})

describe('identity gate (HID)', () => {
    /** A transport that fails the test if anything is written to it. */
    function hid(opts: { vid?: number; feature?: Uint8Array | 'throws' }): Transport {
        return {
            label: 'gate-fake',
            abortController: new AbortController(),
            readable: new ReadableStream<Uint8Array>(),
            writable: new WritableStream<Uint8Array>({
                write: () => {
                    throw new Error('wrote to a device that never proved it is Remappr')
                },
            }),
            ...(opts.vid === undefined ? {} : { vid: opts.vid, pid: 1 }),
            ...(opts.feature === undefined
                ? {}
                : {
                      feature: {
                          send: async () => {},
                          receive: async () => {
                              if (opts.feature === 'throws') throw new Error('no report')
                              return opts.feature as Uint8Array
                          },
                      },
                  }),
        }
    }

    it('refuses a foreign device on any VID without writing', async () => {
        for (const t of [
            hid({ vid: 0x046d, feature: Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]) }),
            hid({ vid: 0x046d, feature: 'throws' }),
            hid({ vid: 0x046d }),
        ]) {
            const probe = await remapprAdapter.canHandle(t, { transportKind: 'hid' })
            expect(probe.ok).toBe(false)
        }
    })
})

describe('remapprAdapter.identify', () => {
    it('gives the UID as hex from a Feature report, null for anything else', () => {
        const report = block([0x01, 1, 1, 0x04, 8, 0xde, 0xad, 0xbe, 0xef, 0, 1, 2, 3])
        expect(remapprAdapter.identify?.(report)).toEqual({ uid: 'deadbeef00010203' })
        const withVersion = block([0x04, 8, 0xde, 0xad, 0xbe, 0xef, 0, 1, 2, 3, 0x08, 4, 7, 1, 0, 0])
        expect(remapprAdapter.identify?.(withVersion)).toEqual({ uid: 'deadbeef00010203', configVersion: 263 })
        expect(remapprAdapter.identify?.(block([0x01, 1, 1]))).toBeNull()
        expect(remapprAdapter.identify?.(Uint8Array.of(1, 2, 3))).toBeNull()
    })
})

describe('dongle nodes (field 0x09)', () => {
    it('lists each node, skips a short field, and identify() names them', () => {
        const report = block([
            0x01, 1, 4,
            0x04, 8, 0xd0, 0, 0, 0, 0, 0, 0, 1,
            0x09, 10, 1, 2, 3, 4, 5, 6, 7, 8, 1, 0b11,
            0x09, 10, 9, 9, 9, 9, 9, 9, 9, 9, 2, 0,
            0x09, 3, 1, 2, 3,
        ])
        expect(parseIdentity(report)?.nodes?.map((n) => n.personality)).toEqual([1, 2])
        expect(remapprAdapter.identify?.(report)).toEqual({
            uid: 'd000000000000001',
            nodes: [
                { uid: '0102030405060708', kind: 'keyboard', online: true, secured: true },
                { uid: '0909090909090909', kind: 'mouse', online: false, secured: false },
            ],
        })
    })

    it('marks a cluster member (state bit 2)', () => {
        const report = block([
            0x01, 1, 1,
            0x04, 8, 0xd0, 0, 0, 0, 0, 0, 0, 1,
            0x09, 10, 5, 5, 5, 5, 5, 5, 5, 5, 1, 0b111,
        ])
        expect(remapprAdapter.identify?.(report)).toEqual({
            uid: 'd000000000000001',
            nodes: [
                { uid: '0505050505050505', kind: 'keyboard', online: true, secured: true, member: true },
            ],
        })
    })
})

describe('dongle node short-id', () => {
    it('reads it from the 12-byte field, none from the 10-byte one', () => {
        const report = block([
            0x09, 12, 1, 2, 3, 4, 5, 6, 7, 8, 1, 0b11, 0x02, 0x01,
            0x09, 10, 9, 9, 9, 9, 9, 9, 9, 9, 2, 0,
        ])
        expect(parseIdentity(report)?.nodes?.map((n) => n.shortId)).toEqual([
            0x0102,
            undefined,
        ])
    })
})

describe('readIdentity (GET_IDENTITY)', () => {
    it('asks COMMON GET_IDENTITY on the target and parses the reply', async () => {
        const calls: unknown[][] = []
        const rpc = {
            callUniversalPlain: async (...a: unknown[]) => {
                calls.push(a)
                return { status: Status.OK, data: block([0x01, 1, 2]) }
            },
        }
        const id = await readIdentity(rpc as never, 7)
        expect(id?.personality).toBe(2)
        expect(calls[0][0]).toBe(Namespace.COMMON)
        expect(calls[0][1]).toBe(CommonVerb.GET_IDENTITY)
        expect((calls[0][3] as { targetNode: number }).targetNode).toBe(7)
    })

    it('is null on older firmware or a bad block', async () => {
        const answer = (status: number, data: Uint8Array) => ({
            callUniversalPlain: async () => ({ status, data }),
        })
        expect(await readIdentity(answer(Status.ERR_CMD, new Uint8Array()) as never)).toBeNull()
        expect(await readIdentity(answer(Status.OK, Uint8Array.of(1, 2, 3)) as never)).toBeNull()
        const throws = { callUniversalPlain: async () => Promise.reject(new Error('timeout')) }
        expect(await readIdentity(throws as never)).toBeNull()
    })
})
