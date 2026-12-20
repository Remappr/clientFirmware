// pattern-check: skip — one pure grouping function, no abstraction family.
// One entry per physical device across transports (usb-ids plan §12, Q16):
// links that report the same uid merge, the best-ranked one leads; links with
// no uid stay on their own, so devices without an identity list as before.

export interface MergedLink<T> {
    /** The link to connect over (lowest rank wins; list order breaks ties). */
    primary: T
    /** The same device's other links, best first. */
    others: T[]
}

export function mergeByUid<T>(
    links: readonly T[],
    uidOf: (link: T) => string | undefined,
    rankOf: (link: T) => number,
): MergedLink<T>[] {
    const groups = new Map<string, T[]>()
    // List order: a uid group appears where its first link was.
    const order: ({ uid: string } | { link: T })[] = []
    for (const link of links) {
        const uid = uidOf(link)
        const g = uid ? groups.get(uid) : undefined
        if (!uid) order.push({ link })
        else if (g) g.push(link)
        else {
            groups.set(uid, [link])
            order.push({ uid })
        }
    }
    return order.map((o) => {
        if ('link' in o) return { primary: o.link, others: [] }
        const sorted = [...groups.get(o.uid)!].sort((x, y) => rankOf(x) - rankOf(y))
        return { primary: sorted[0], others: sorted.slice(1) }
    })
}

/** The link to fail over to when the device `uid` lost its active link
 *  (usb-ids plan §12, Q18): its best-ranked other link still listed, or
 *  undefined when it has none, so the caller closes the device as before.
 *  `isDropped` names the link that went away (it may still be listed for a
 *  moment, e.g. a bonded BLE device). Ties keep list order. */
export function failoverLink<T>(
    links: readonly T[],
    uid: string,
    uidOf: (link: T) => string | undefined,
    rankOf: (link: T) => number,
    isDropped: (link: T) => boolean,
): T | undefined {
    let best: T | undefined
    for (const link of links) {
        if (uidOf(link) !== uid || isDropped(link)) continue
        if (best === undefined || rankOf(link) < rankOf(best)) best = link
    }
    return best
}
