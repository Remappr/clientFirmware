import { describe, expect, it } from 'vitest'
import { failoverLink, mergeByUid } from './linkMerge'

interface L {
    id: string
    uid?: string
    rank: number
}
const merge = (ls: L[]) =>
    mergeByUid(ls, (l) => l.uid, (l) => l.rank).map((m) => [m.primary.id, ...m.others.map((o) => o.id)])

describe('mergeByUid', () => {
    it('merges links of one uid, best rank leading, in first-seen order', () => {
        expect(
            merge([
                { id: 'ble-a', uid: 'aa', rank: 1 },
                { id: 'usb-b', uid: 'bb', rank: 0 },
                { id: 'usb-a', uid: 'aa', rank: 0 },
                { id: 'dongle-a', uid: 'aa', rank: 2 },
            ]),
        ).toEqual([['usb-a', 'ble-a', 'dongle-a'], ['usb-b']])
    })

    it('keeps links without a uid on their own, in place', () => {
        expect(
            merge([
                { id: 'via', rank: 0 },
                { id: 'usb-a', uid: 'aa', rank: 0 },
                { id: 'old', rank: 0 },
                { id: 'ble-a', uid: 'aa', rank: 1 },
            ]),
        ).toEqual([['via'], ['usb-a', 'ble-a'], ['old']])
    })

    it('handles links that are strings themselves', () => {
        const m = mergeByUid(['x', 'y'], () => undefined, () => 0)
        expect(m.map((g) => g.primary)).toEqual(['x', 'y'])
    })
})

describe('failoverLink', () => {
    const links: L[] = [
        { id: 'usb-a', uid: 'aa', rank: 0 },
        { id: 'dongle-a', uid: 'aa', rank: 2 },
        { id: 'usb-b', uid: 'bb', rank: 0 },
        { id: 'ble-a', uid: 'aa', rank: 1 },
    ]
    const pick = (uid: string, dropped: string) =>
        failoverLink(links, uid, (l) => l.uid, (l) => l.rank, (l) => l.id === dropped)?.id

    it('picks the best other link of the same device', () => {
        expect(pick('aa', 'usb-a')).toBe('ble-a')
        expect(pick('aa', 'ble-a')).toBe('usb-a')
    })

    it('finds nothing when the device has no other link', () => {
        expect(pick('bb', 'usb-b')).toBeUndefined()
        expect(pick('cc', 'x')).toBeUndefined()
    })

    it('ignores links without a uid and keeps list order on ties', () => {
        const ls: L[] = [
            { id: 'plain', rank: 0 },
            { id: 'ble-1', uid: 'aa', rank: 1 },
            { id: 'ble-2', uid: 'aa', rank: 1 },
        ]
        expect(failoverLink(ls, 'aa', (l) => l.uid, (l) => l.rank, () => false)?.id).toBe('ble-1')
    })
})
