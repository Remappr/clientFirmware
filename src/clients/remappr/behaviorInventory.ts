// Pattern check: no GoF pattern (-) — rejected — one paged read loop plus lookups
// over its result; plain async control flow like geometry.ts.
//
// KEYBOARD.GET_BEHAVIORS (behavior-editing plan v3 §2): the behaviors an image
// builds and the ones the active keymap uses that the image lacks. BUILT, USED
// and MISSING are separate facts. A used-but-absent ID stays in the list so it
// can be repaired; a missing name is valid (images may leave names out). A
// failed read is "inventory unknown", never an empty list.

import { type DiscoveryResult, verbServed } from './discovery'
import {
    type BehaviorEntry,
    BEHAVIOR_OUTPUT_NAMES,
    buildBehaviorsArg,
    KeyboardVerb,
    Namespace,
    parseBehaviorPage,
} from './protocol'
import { readPaged } from './pagedRead'
import type { RemapprRpc } from './rpc'

export type InventoryUnknownReason = 'namespace' | 'unsupported' | 'inconsistent' | 'failed'

export type BehaviorInventoryResult =
    | {
          status: 'known'
          entries: BehaviorEntry[]
          /** Keys bound to a behavior the image lacks (saturating u16). */
          inertCells: number
      }
    | { status: 'unknown'; reason: InventoryUnknownReason; detail: string }

const unknown = (reason: InventoryUnknownReason, detail: string): BehaviorInventoryResult => ({
    status: 'unknown',
    reason,
    detail,
})

export async function readBehaviorInventory(
    rpc: RemapprRpc,
    opts: { targetNode?: number; discovery?: DiscoveryResult } = {},
): Promise<BehaviorInventoryResult> {
    if (opts.discovery) {
        const served = verbServed(opts.discovery, Namespace.KEYBOARD, KeyboardVerb.GET_BEHAVIORS)
        if (served === 'no') {
            return unknown('namespace', 'this node does not serve KEYBOARD.GET_BEHAVIORS')
        }
    }
    let inertCells = 0
    const r = await readPaged<BehaviorEntry>(
        rpc,
        KeyboardVerb.GET_BEHAVIORS,
        opts.targetNode ?? 0,
        buildBehaviorsArg,
        (data) => {
            const p = parseBehaviorPage(data)
            inertCells = p.inertCells
            return { total: p.total, start: p.start, count: p.count, items: p.entries }
        },
        (e) => `behavior ${e.id}`,
    )
    if (!r.ok) return unknown(r.reason, r.detail)
    if (r.items.length !== r.total) return unknown('inconsistent', 'entry count does not match total')
    return { status: 'known', entries: r.items, inertCells }
}

/** What the inventory says about behavior `id`:
 *  - `built`: the image has it
 *  - `missing`: the keymap uses it but the image lacks it (its keys do nothing)
 *  - `absent`: neither built nor used (only on a known inventory)
 *  - `unknown`: the inventory could not be read */
export function installedState(
    inv: BehaviorInventoryResult | undefined,
    id: number,
): 'built' | 'missing' | 'absent' | 'unknown' {
    if (inv?.status !== 'known') return 'unknown'
    const e = inv.entries.find((x) => x.id === id)
    if (!e) return 'absent'
    return e.built ? 'built' : 'missing'
}

/** Entries the active keymap binds that the image lacks. */
export function usedButMissing(inv: BehaviorInventoryResult | undefined): BehaviorEntry[] {
    return inv?.status === 'known' ? inv.entries.filter((e) => e.used && !e.built) : []
}

/** Host outputs some built behavior reports as missing: those routes are not
 *  installed. An output no built behavior needs is not listed (unknown, not
 *  proven present). */
export function outputsMissing(
    inv: BehaviorInventoryResult | undefined,
): Set<(typeof BEHAVIOR_OUTPUT_NAMES)[number]> {
    const out = new Set<(typeof BEHAVIOR_OUTPUT_NAMES)[number]>()
    if (inv?.status !== 'known') return out
    for (const e of inv.entries) for (const m of e.missing) out.add(m)
    return out
}
