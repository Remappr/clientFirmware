// pattern-check: skip vitest cases, no production logic
//
// Behavior-editing plan v3 §3: one usage report, measured from the compiled
// records, set against the device's GET_TABLE_LIMITS (or firmware defaults).

import { describe, expect, it } from 'vitest'
import { parseKeymap } from '../index'
import { buildRemapprBlob, measureRemapprUsage } from '../compilers/remappr'
import { TableId } from '../compilers/remappr/blobWriter'
import {
    formatUsage,
    Resource,
    type ResourceUsage,
    type TableLimit,
} from '../compilers/remappr/usage'
import type { ConfigKeymap } from '../types'

const kb = (n: number): string =>
    `"keyboard": { "id": "t", "name": "T", "keys": [${Array.from(
        { length: n },
        (_, i) => `{"x":${i},"y":0}`,
    ).join(',')}] }`

const doc = (body: string, keys = 4): ConfigKeymap =>
    parseKeymap(`{
        "schemaVersion": 1, "kind": "remappr.keymap",
        "meta": { "name": "U", "target": "zmk" }, ${kb(keys)},
        ${body}
    }`)

const layers4 = `"layers": [
    { "name": "L0", "bindings": ["A", "B", "C", "D"] },
    { "name": "L1", "bindings": ["A", "B", "C", "D"] },
    { "name": "L2", "bindings": ["A", "B", "C", "D"] },
    { "name": "L3", "bindings": ["A", "B", "C", "D"] }
]`

const combo4 = doc(`${layers4},
    "combos": [{ "name": "c", "keys": [0, 1, 2], "action": "X",
                 "layers": ["L0", "L1", "L2", "L3"] }]`)

const find = (rs: readonly ResourceUsage[], table: number, resource: number) =>
    rs.find((r) => r.table === table && r.resource === resource)!

const lim = (table: number, resource: number, max: number): TableLimit => ({
    table,
    resource,
    unit: 'count',
    kind: 'pool',
    max,
})

describe('usage report', () => {
    it('counts a three-key combo on four layers as 4 records and 12 positions', () => {
        const { usage } = measureRemapprUsage(combo4)
        expect(formatUsage(find(usage.resources, TableId.Combo, Resource.Primary))).toBe(
            '4/32 combo records (one per layer)',
        )
        expect(formatUsage(find(usage.resources, TableId.Combo, Resource.Children))).toBe(
            '12/128 combo key slots',
        )
        expect(usage.fits).toBe(true)
    })

    it('reports the final bytes and table versions of the blob it measures', () => {
        const { blob, usage } = buildRemapprBlob(combo4, { configVersion: 1 })
        expect(usage.bytes).toBe(blob.length)
        expect(find(usage.resources, 0, Resource.Primary).used).toBe(blob.length)
        expect(usage.tableVersions[TableId.Combo]).toBe(1)
    })

    it('uses the device limit over the default and says what is short', () => {
        const r = buildRemapprBlob(combo4, {
            configVersion: 1,
            tableLimits: {
                complete: false,
                records: [lim(TableId.Combo, Resource.Children, 10)],
            },
        })
        const pos = find(r.usage.resources, TableId.Combo, Resource.Children)
        expect(pos).toMatchObject({ used: 12, max: 10, source: 'device' })
        expect(r.usage.fits).toBe(false)
        expect(r.diagnostics.find((d) => d.level === 'error')).toMatchObject({
            required: 12,
            available: 10,
            table: TableId.Combo,
            resource: Resource.Children,
        })
    })

    it('treats zero as a real limit and the exact fit as fitting', () => {
        const exact = buildRemapprBlob(combo4, {
            configVersion: 1,
            tableLimits: {
                complete: false,
                records: [lim(TableId.Combo, Resource.Primary, 4)],
            },
        })
        expect(exact.usage.fits).toBe(true)
        const zero = buildRemapprBlob(combo4, {
            configVersion: 1,
            tableLimits: {
                complete: false,
                records: [lim(TableId.Combo, Resource.Primary, 0)],
            },
        })
        expect(zero.usage.fits).toBe(false)
    })

    it('refuses a rule table a complete listing leaves out, not a partial one', () => {
        const cfg = doc(`${layers4}, "altRepeat": [{ "a": 4, "b": 5 }]`)
        const records = [lim(TableId.Combo, Resource.Primary, 32)]
        const partial = buildRemapprBlob(cfg, {
            configVersion: 1,
            tableLimits: { complete: false, records },
        })
        expect(partial.diagnostics.filter((d) => d.level === 'error')).toEqual([])
        const complete = buildRemapprBlob(cfg, {
            configVersion: 1,
            tableLimits: { complete: true, records },
        })
        expect(complete.diagnostics.find((d) => d.level === 'error')?.message).toMatch(
            /no AltRepeat table/,
        )
    })

    it('refuses a table version newer than the device reads', () => {
        const cfg = doc(`${layers4}, "altRepeat": []`)
        const r = buildRemapprBlob(cfg, {
            configVersion: 1,
            tableLimits: {
                complete: false,
                records: [
                    {
                        ...lim(TableId.AltRepeat, Resource.FormatVersion, 0),
                        kind: 'constraint',
                    },
                ],
            },
        })
        expect(r.diagnostics.find((d) => d.level === 'error')?.message).toMatch(/reads up to 0/)
    })

    it('names the largest macro and counts unbound definitions in the behavior pool', () => {
        const cfg = doc(`${layers4},
            "macros": [
                { "id": "short", "steps": [{ "type": "tap", "key": "A" }] },
                { "id": "long", "steps": [{ "type": "tap", "key": "A" }, { "type": "tap", "key": "B" }] }
            ],
            "tapDances": [{ "id": "td", "taps": [{ "count": 1, "action": "Z" }] }]`)
        const { usage } = measureRemapprUsage(cfg, {
            tableLimits: {
                complete: false,
                records: [lim(TableId.Macro, Resource.PerItemChildren, 1)],
            },
        })
        expect(find(usage.resources, TableId.Macro, Resource.PerItemChildren)).toMatchObject({
            used: 2,
            max: 1,
            entity: 'macros:long',
        })
        expect(find(usage.resources, TableId.Macro, Resource.Children).used).toBe(3)
        // A, B, C, D + the unbound tap dance's record.
        expect(find(usage.resources, TableId.Behavior, Resource.Primary).used).toBe(5)
        expect(find(usage.resources, TableId.Subs, Resource.Primary).used).toBe(1)
        expect(find(usage.resources, TableId.DefDir, Resource.Primary).used).toBe(1)
    })

    it('enforces a device-reported macro call depth as an error', () => {
        const cfg = doc(`${layers4},
            "macros": [
                { "id": "a", "steps": [{ "type": "call", "macro": "b" }] },
                { "id": "b", "steps": [{ "type": "tap", "key": "B" }] }
            ]`)
        const r = buildRemapprBlob(cfg, {
            configVersion: 1,
            tableLimits: {
                complete: false,
                records: [lim(TableId.Macro, Resource.Depth, 0)],
            },
        })
        expect(r.diagnostics.find((d) => d.level === 'error')).toMatchObject({
            entity: 'macros:a',
            required: 1,
            available: 0,
        })
    })
})

describe('rule validation', () => {
    it('flags a conditional layer that requires itself and a rule loop', () => {
        const cfg = doc(`${layers4}, "conditionalLayers": [
            { "ifLayers": ["L0", "L1"], "thenLayer": "L1" },
            { "ifLayers": ["L1", "L2"], "thenLayer": "L3" },
            { "ifLayers": ["L3"], "thenLayer": "L2" }
        ]`)
        const d = buildRemapprBlob(cfg, { configVersion: 1 }).diagnostics
        expect(d.filter((x) => x.level === 'error').map((x) => x.message)).toEqual([
            'conditional layer "L1" requires itself',
        ])
        expect(d.filter((x) => x.level === 'warn').map((x) => x.entity)).toEqual([
            'conditionalLayers:1',
            'conditionalLayers:2',
        ])
    })

    it('flags a repeated leader sequence and a combo naming a key twice', () => {
        const cfg = doc(`${layers4},
            "leaderSequences": [
                { "sequence": ["A", "B"], "action": "X" },
                { "sequence": ["A", "B"], "action": "Y" }
            ],
            "combos": [{ "name": "c", "keys": [1, 1], "action": "X" }]`)
        const msgs = buildRemapprBlob(cfg, { configVersion: 1 })
            .diagnostics.filter((x) => x.level === 'error')
            .map((x) => x.message)
        expect(msgs).toEqual([
            'a combo names the same key twice',
            'leader sequence 1 repeats sequence 0',
        ])
    })
})
