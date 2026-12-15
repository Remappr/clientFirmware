// Pattern check: no GoF pattern (-) — rejected — one shared read loop for the
// KEYBOARD paged verbs (GET_BEHAVIORS, GET_TABLE_LIMITS, GET_OP_SUPPORT); plain
// async control flow like geometry.ts.

import { Namespace, Status } from './protocol'
import { type RemapprRpc, RELAY_READ_RETRIES } from './rpc'

/** Why a paged read produced no listing. `unsupported` is permanent for this
 *  build (ERR_CMD); `failed` and `inconsistent` are worth a retry. */
export type PagedUnknownReason = 'unsupported' | 'inconsistent' | 'failed'

export interface PageShape<T> {
    total: number
    start: number
    count: number
    items: T[]
}

export type PagedResult<T> =
    | { ok: true; items: T[]; total: number }
    | { ok: false; reason: PagedUnknownReason; detail: string }

const MAX_PAGES = 64

/** Read every page of KEYBOARD verb `verb`, asking for each `start` with
 *  `buildArg`. A short, truncated, duplicate, drifting or non-advancing page
 *  makes the whole read `inconsistent`; the caller never sees a partial list. */
export async function readPaged<T>(
    rpc: RemapprRpc,
    verb: number,
    targetNode: number,
    buildArg: (start: number) => Uint8Array,
    parse: (data: Uint8Array) => PageShape<T>,
    keyOf: (item: T) => string,
): Promise<PagedResult<T>> {
    const items: T[] = []
    const seen = new Set<string>()
    let total = -1
    let start = 0
    const fail = (reason: PagedUnknownReason, detail: string): PagedResult<T> => ({
        ok: false,
        reason,
        detail,
    })
    for (let page = 0; page < MAX_PAGES; page++) {
        let reply
        try {
            reply = await rpc.callUniversalPlain(Namespace.KEYBOARD, verb, buildArg(start), {
                targetNode,
                retries: RELAY_READ_RETRIES,
            })
        } catch (e) {
            return fail('failed', e instanceof Error ? e.message : String(e))
        }
        if (reply.status === Status.ERR_CMD) return fail('unsupported', 'verb not served by this image')
        if (reply.status !== Status.OK) return fail('failed', `status ${reply.status}`)
        let p: PageShape<T>
        try {
            p = parse(reply.data)
        } catch (e) {
            return fail('inconsistent', e instanceof Error ? e.message : String(e))
        }
        if (p.start !== start) return fail('inconsistent', `asked ${start}, got page at ${p.start}`)
        if (total >= 0 && p.total !== total) return fail('inconsistent', 'total changed between pages')
        total = p.total
        for (const item of p.items) {
            const k = keyOf(item)
            if (seen.has(k)) return fail('inconsistent', `duplicate ${k}`)
            seen.add(k)
            items.push(item)
        }
        start += p.count
        if (start >= total) return { ok: true, items, total }
        if (p.count === 0) return fail('inconsistent', 'a page made no progress')
    }
    return fail('inconsistent', 'too many pages')
}
