// pattern-check: skip — test wiring: board-gen's derived build gates and capacities.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getCompiler, parseKeymap } from '../../index'
import type { ConfigKeymap } from '../../types'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const golden = (name: string): ConfigKeymap => parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const compile = (c: ConfigKeymap) => getCompiler('remappr-board').compile(c)
const conf = (c: ConfigKeymap): string => String(compile(c).files.find((f) => f.filename.endsWith('.conf'))?.content ?? '')
const snippets = (c: ConfigKeymap): string[] =>
    JSON.parse(String(compile(c).files.find((f) => f.filename === 'build.json')!.content)).images[0].snippets
const errors = (c: ConfigKeymap) => compile(c).diagnostics.filter((d) => d.level === 'error').map((d) => d.message)

/** A config edited as v1 JSON (the parser fills the defaults back in). */
const edit = (name: string, f: (raw: Record<string, any>) => void): ConfigKeymap => {
    const raw = JSON.parse(readFileSync(join(DIR, `${name}.json`), 'utf8'))
    f(raw)
    return parseKeymap(JSON.stringify(raw))
}

describe('derived build gates (device JSON v2 phase 2)', () => {
    it('writes nothing for a config the default image already runs', () => {
        expect(conf(golden('promicro_uf2'))).not.toContain('derived by board-gen')
        expect(conf(golden('pointer'))).not.toContain('derived by board-gen')
    })

    it('turns on the USB mouse interface when a keyboard keymap drives the pointer', () => {
        expect(snippets(golden('promicro_uf2'))).not.toContain('remappr-hid-mouse')
        const c = edit('promicro_uf2', (r) => (r.layers[0].bindings[1] = { type: 'mouse_key', button: 'left' }))
        expect(errors(c)).toEqual([])
        expect(snippets(c)).toContain('remappr-hid-mouse')
    })

    it('turns it on when board.usb.interfaces names it, and refuses a pointer keymap that leaves it out', () => {
        const on = edit('promicro_uf2', (r) => (r.board.usb = { interfaces: ['keyboard', 'mouse', 'control'] }))
        expect(snippets(on)).toContain('remappr-hid-mouse')
        const off = edit('promicro_uf2', (r) => {
            r.board.usb = { interfaces: ['keyboard', 'control'] }
            r.layers[0].bindings[1] = { type: 'mouse_key', button: 'left' }
        })
        expect(errors(off).join('\n')).toMatch(/leaves out "mouse"/)
    })

    it('turns on the rule tables, behaviors and pools a mouse keymap uses past the standard engine', () => {
        const c = edit('pointer', (r) => {
            r.tapDances = [{ id: 'td', taps: [{ count: 1, action: 'A' }, { count: 2, action: 'B' }] }]
            r.layers[0].bindings[0] = { type: 'tap_dance', ref: 'td' }
            r.combos = Array.from({ length: 10 }, (_, i) => ({ name: `c${i}`, keys: [0, 1], action: 'C', layers: [] }))
            r.layers.push(...['l1', 'l2', 'l3', 'l4', 'l5'].map((name) => ({ name, bindings: ['A', 'B'] })))
        })
        const text = conf(c)
        expect(text).toContain('CONFIG_REMAPPR_BH_MULTITAP=y')
        expect(text).toContain('CONFIG_REMAPPR_BEHAVIOR_COMBOS=y')
        expect(text).toContain('CONFIG_REMAPPR_NODE_ENGINE_CFG_COMBOS=10')
        expect(text).toContain('CONFIG_REMAPPR_NODE_ENGINE_LAYERS=6')
        expect(text).not.toContain('REMAPPR_KB_CFG')
        expect(text).not.toContain('CONFIG_REMAPPR_BH_KEY=')
    })

    it('turns on the autocorrect matcher when the config has a dictionary', () => {
        const c = edit('promicro_uf2', (r) => (r.autocorrect = { entries: [{ typo: 'teh', correction: 'the' }] }))
        expect(conf(c)).toContain('CONFIG_REMAPPR_AUTOCORRECT=y')
    })
})
