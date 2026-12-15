// pattern-check: skip — consistency tests over the generated catalog data.
import { describe, expect, it } from 'vitest'
import {
    BEHAVIOR_CATALOG as C,
    behaviorsOfTable,
    catalogById,
    catalogByName,
    catalogTables,
    resolveAlias,
    tableByKey,
} from './behaviorCatalog'

describe('behavior catalog', () => {
    it('has unique frozen ids and names, and valid fields', () => {
        expect(new Set(C.behaviors.map((b) => b.id)).size).toBe(C.behaviors.length)
        expect(new Set(C.behaviors.map((b) => b.name)).size).toBe(C.behaviors.length)
        for (const b of C.behaviors) {
            expect(b.id).toBeGreaterThanOrEqual(0)
            expect(b.id).toBeLessThanOrEqual(0xbf)
            expect(b.summary).not.toBe('')
            expect(b.params.length).toBeLessThanOrEqual(2)
            for (const p of b.params) expect(p.type in C.paramMax).toBe(true)
            for (const o of b.requires) expect(C.outputs).toContain(o)
            if (b.family !== 'core') expect(C.families).toContain(b.family)
        }
    })
    it('looks behaviors up by id and by token with or without &', () => {
        expect(catalogById(0x02)?.name).toBe('key')
        expect(catalogByName('&key')?.id).toBe(0x02)
        expect(catalogByName('macro')?.id).toBe(11)
        expect(catalogById(0x7e)).toBeUndefined()
    })
    it('resolves every alias to a real, non-alias target', () => {
        const aliases = C.behaviors.filter((b) => b.alias)
        expect(aliases.length).toBeGreaterThan(0)
        for (const a of aliases) {
            const { target, fixed } = resolveAlias(a)
            expect(target.alias).toBeUndefined()
            expect(target.name).toBe(a.alias!.target)
            expect(fixed).toEqual(a.alias!.fixed)
            expect(a.id).toBeGreaterThanOrEqual(0x80)
        }
        expect(resolveAlias(catalogByName('key')!).target.name).toBe('key')
    })
    it('names every rule table once, with a primary limit, and links owners to them', () => {
        expect(new Set(C.tables.map((t) => t.key)).size).toBe(C.tables.length)
        for (const t of catalogTables()) {
            expect(t.resources.includes(0)).toBe(t.listed) // only a listed table has a primary limit
            expect(t.resources.every((r) => Object.values(C.resources).includes(r))).toBe(true)
        }
        for (const b of C.behaviors) if (b.table) expect(tableByKey(b.table)).toBeDefined()
        expect(behaviorsOfTable('macros').map((b) => b.name)).toEqual(['macro'])
        expect(behaviorsOfTable('leaderSequences').map((b) => b.name)).toEqual(['leader'])
        expect(catalogByName('macro')!.editor).toBe('definition')
    })
    it('covers the collections the editor offers', () => {
        const keys = C.tables.filter((t) => t.editor === 'collection').map((t) => t.key)
        for (const k of [
            'macros', 'tapDances', 'holdTaps', 'modMorphs', 'combos', 'keyOverrides',
            'leaderSequences', 'conditionalLayers', 'autocorrect', 'altRepeat',
        ]) expect(keys).toContain(k)
    })
})
