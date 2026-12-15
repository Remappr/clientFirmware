// Pattern check: no GoF pattern (-) — rejected — one paged read loop plus lookups
// over its result; plain async control flow like geometry.ts.
//
// KEYBOARD.GET_TABLE_LIMITS (behavior-editing plan v3 §3): every limit a device
// enforces, keyed by blob table ID and resource ID. A failed or unsupported read
// is "limits unknown", never "no limits": only a complete, consistent listing
// proves a table or resource absent, and zero is a real limit.

import { type DiscoveryResult, verbServed } from './discovery'
import { readPaged } from './pagedRead'
import {
    buildTableLimitsArg,
    KeyboardVerb,
    LimitResource,
    Namespace,
    parseTableLimitsPage,
    TABLE_LIMITS_VERSION,
    type TableLimitRecord,
} from './protocol'
import type { RemapprRpc } from './rpc'

/** Why a limits listing is unknown. `unsupported` is permanent for this build;
 *  `failed` and `inconsistent` are worth a retry. */
export type LimitsUnknownReason = 'namespace' | 'unsupported' | 'version' | 'inconsistent' | 'failed'

export type TableLimitsResult =
    | { status: 'known'; version: number; records: TableLimitRecord[]; skipped: number }
    | { status: 'unknown'; reason: LimitsUnknownReason; detail: string }

const unknown = (reason: LimitsUnknownReason, detail: string): TableLimitsResult => ({
    status: 'unknown',
    reason,
    detail,
})

/** Page through GET_TABLE_LIMITS. `discovery`, when given, saves a request on
 *  a device that does not serve the verb. */
export async function readTableLimits(
    rpc: RemapprRpc,
    opts: { targetNode?: number; discovery?: DiscoveryResult } = {},
): Promise<TableLimitsResult> {
    if (opts.discovery) {
        const served = verbServed(opts.discovery, Namespace.KEYBOARD, KeyboardVerb.GET_TABLE_LIMITS)
        if (served === 'no') return unknown('unsupported', 'the device does not list GET_TABLE_LIMITS')
    }
    let skipped = 0
    let version = TABLE_LIMITS_VERSION
    const r = await readPaged<TableLimitRecord>(
        rpc,
        KeyboardVerb.GET_TABLE_LIMITS,
        opts.targetNode ?? 0,
        buildTableLimitsArg,
        (data) => {
            const p = parseTableLimitsPage(data)
            skipped += p.skipped
            version = p.version
            return { total: p.total, start: p.start, count: p.count, items: p.records }
        },
        (rec) => `limit table ${rec.table} resource ${rec.resource}`,
    )
    if (r.ok) return { status: 'known', version, records: r.items, skipped }
    // parseTableLimitsPage names a schema it does not read "table limits version N".
    return unknown(r.detail.startsWith('table limits version') ? 'version' : r.reason, r.detail)
}

/** The maximum for (table, resource), or undefined when unknown or not listed.
 *  Zero is returned as zero. */
export function limitOf(
    res: TableLimitsResult | undefined,
    table: number,
    resource: number = LimitResource.PRIMARY,
): number | undefined {
    if (res?.status !== 'known') return undefined
    return res.records.find((r) => r.table === table && r.resource === resource)?.max
}

/** Every record for a table, primary first. Empty when unknown or unlisted. */
export function limitsOfTable(res: TableLimitsResult | undefined, table: number): TableLimitRecord[] {
    if (res?.status !== 'known') return []
    return res.records
        .filter((r) => r.table === table)
        .sort((a, b) => a.resource - b.resource)
}

/** Whether the device lists a table (some have only per-item constraints). 'no' only on a
 *  complete listing; an unknown listing proves nothing. */
export function tableListed(
    res: TableLimitsResult | undefined,
    table: number,
): 'yes' | 'no' | 'unknown' {
    if (res?.status !== 'known') return 'unknown'
    if (res.skipped && !res.records.some((r) => r.table === table)) return 'unknown'
    return res.records.some((r) => r.table === table)
        ? 'yes'
        : 'no'
}
