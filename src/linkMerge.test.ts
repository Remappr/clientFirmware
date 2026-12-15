import { describe, expect, it } from 'vitest'
import { mergeByUid } from './linkMerge'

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
