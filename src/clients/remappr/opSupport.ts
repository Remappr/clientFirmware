// Pattern check: no GoF pattern (-) — rejected — one paged read over readPaged
// plus lookups; plain functions.
//
// KEYBOARD.GET_OP_SUPPORT (behavior-editing plan v3 §2): which concrete
// operations this build can run when a behavior's generic handler is not
// enough. Firmware v1 lists every peripheral kind (haptic, audio, joystick,
// MIDI, ...), available or not. Unsupported or failed means "operations
// unknown", never "everything available" or "nothing available".

import { type DiscoveryResult, verbServed } from './discovery'
import { readPaged } from './pagedRead'
import {
    buildTableLimitsArg,
    KeyboardVerb,
    Namespace,
    OpDomain,
    type OpSupportRecord,
    parseOpSupportPage,
    PERIPHERAL_KINDS,
} from './protocol'
import type { RemapprRpc } from './rpc'

export type OpSupportResult =
    | { status: 'known'; records: OpSupportRecord[] }
    | { status: 'unknown'; reason: 'namespace' | 'unsupported' | 'inconsistent' | 'failed'; detail: string }

export async function readOpSupport(
    rpc: RemapprRpc,
    opts: { targetNode?: number; discovery?: DiscoveryResult } = {},
): Promise<OpSupportResult> {
    if (opts.discovery && verbServed(opts.discovery, Namespace.KEYBOARD, KeyboardVerb.GET_OP_SUPPORT) === 'no') {
        return { status: 'unknown', reason: 'unsupported', detail: 'the device does not list GET_OP_SUPPORT' }
    }
    const r = await readPaged<OpSupportRecord>(
        rpc,
        KeyboardVerb.GET_OP_SUPPORT,
        opts.targetNode ?? 0,
        buildTableLimitsArg,
        (data) => {
            const p = parseOpSupportPage(data)
            return { total: p.total, start: p.start, count: p.count, items: p.records }
        },
        (rec) => `op ${rec.domain}:${rec.op}`,
    )
    if (!r.ok) return { status: 'unknown', reason: r.reason, detail: r.detail }
    return { status: 'known', records: r.items }
}

/** Whether peripheral kind `kind` (a PERIPHERAL_KINDS name) is available:
 *  'unknown' when the listing is unknown or lacks the kind. */
export function peripheralAvailable(
    ops: OpSupportResult | undefined,
    kind: (typeof PERIPHERAL_KINDS)[number],
): 'yes' | 'no' | 'unknown' {
    if (ops?.status !== 'known') return 'unknown'
    const op = PERIPHERAL_KINDS.indexOf(kind)
    const rec = ops.records.find((r) => r.domain === OpDomain.PERIPHERAL && r.op === op)
    return rec ? (rec.available ? 'yes' : 'no') : 'unknown'
}
