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
