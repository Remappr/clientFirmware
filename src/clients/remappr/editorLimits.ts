// Pattern check: no GoF pattern — translate compact wire codes once at the adapter boundary.
import type { BehaviorCollection } from '../../behaviorEditing'
import { BehaviorType as B } from '../../config/compilers/remappr/blobWriter'
import type { TableLimits } from '../../config/compilers/remappr/usage'
import type { BehaviorFamilies, TableLimitRecord } from './protocol'

const units = ['count', 'bytes', 'depth'] as const
const kinds = ['pool', 'per-item', 'constraint'] as const

export function compilerLimits(records?: readonly TableLimitRecord[]): TableLimits | undefined {
    if (!records) return undefined
    return {
        complete: true,
        records: records.map((r) => ({ ...r, unit: units[r.unit], kind: kinds[r.kind] })),
    }
}

export const collectionTables: Partial<Record<BehaviorCollection, number>> = {
    combos: 5, macros: 6, conditionalLayers: 13, keyOverrides: 14, leaderSequences: 15,
    autocorrect: 24, altRepeat: 33,
}

const owners: Partial<Record<BehaviorCollection, readonly number[]>> = {
    macros: [B.Macro],
    tapDances: [B.TapDance],
    modMorphs: [B.ModMorph],
    holdTaps: [B.ModTap, B.LayerTap],
    leaderSequences: [B.Leader],
    altRepeat: [B.AltRepeat],
}

const familyOf: Partial<Record<BehaviorCollection, keyof BehaviorFamilies>> = {
    macros: 'macros', tapDances: 'sequences', leaderSequences: 'sequences',
    holdTaps: 'tapHold', combos: 'combos', conditionalLayers: 'conditionals',
    keyOverrides: 'keyOverrides',
}

/** An inventory can include used-but-absent IDs. Only built IDs belong in this set.
 * Autocorrect dictionaries have no pool record in the v1 listing. */
export function collectionAvailable(
    c: BehaviorCollection,
    built: ReadonlySet<number> | undefined,
    records: readonly TableLimitRecord[] | undefined,
    families?: BehaviorFamilies | null,
): boolean | undefined {
    const ids = owners[c]
    if (built && ids && !ids.some((id) => built.has(id))) return false
    const table = collectionTables[c]
    if (records && table !== undefined && c !== 'autocorrect')
        return records.some((r) => r.table === table)
    if (c === 'altRepeat') return false
    if (built && ids) return true
    const family = familyOf[c]
    return family ? families?.[family] : undefined
}
