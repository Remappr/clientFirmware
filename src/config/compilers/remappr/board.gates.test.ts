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

describe('board build settings (device JSON v2 phase 2)', () => {
    it('writes radio tuning on the images that build it, and refuses it elsewhere', () => {
        const c = edit('promicro_uf2', (r) => {
            r.communication = { wireless: { protocols: ['esb', 'ble'] } }
            r.board.radio = { txPowerDbm: 4, autoPair: false }
            r.board.ble = { appearance: 'keyboard', hosts: 3 }
            r.board.usb = { maxPowerMa: 100 }
        })
        expect(errors(c)).toEqual([])
        const text = conf(c)
        for (const line of [
            'CONFIG_REMAPPR_ESB_TX_POWER_DBM=4',
            'CONFIG_REMAPPR_RADIO_AUTOPAIR=n',
            'CONFIG_BT_DEVICE_APPEARANCE=961',
            'CONFIG_REMAPPR_PROFILE_SLOT_COUNT=3',
            'CONFIG_REMAPPR_USBD_MAX_POWER=50',
        ])
            expect(text).toContain(line)
        const wrong = edit('promicro_uf2', (r) => (r.board = { ...r.board, radio: { rateCapHz: 1000, gamepad: true }, ble: { hosts: 2 } }))
        expect(errors(wrong).join('\n')).toMatch(/rateCapHz is a mouse's[\s\S]*gamepad is a dongle's[\s\S]*board\.ble needs "ble"/)
    })

    it('writes safe-mode timing on a keyboard with a safe-boot button only', () => {
        const ok = edit('remappr_bench14', (r) => (r.board.update = { ...r.board.update, safeMode: { threshold: 5, markGoodMs: 10000 } }))
        expect(conf(ok)).toContain('CONFIG_REMAPPR_SAFE_MODE_THRESHOLD=5\nCONFIG_REMAPPR_SAFE_MODE_MARK_GOOD_MS=10000')
        const no = edit('promicro_uf2', (r) => (r.board.update = { safeMode: { threshold: 5 } }))
        expect(errors(no).join()).toMatch(/safe-boot button/)
    })

    it('builds node.security in, and refuses what the firmware cannot do yet', () => {
        const c = edit('split_u5', (r) => {
            r.node = { ...r.node, security: { hostAuth: true, clusterId: 7, clusterIdLock: true } }
        })
        expect(errors(c)).toEqual([])
        expect(conf(c)).toContain('CONFIG_REMAPPR_CONTROL_AUTH_SVC=y\nCONFIG_REMAPPR_CLUSTER_ID=0x7\nCONFIG_REMAPPR_CLUSTER_ID_LOCK=y')
        const device = edit('promicro_uf2', (r) => (r.node = { ...r.node, security: { clusterKey: 'device' } }))
        expect(errors(device).join()).toMatch(/clusterKey "device" signs the failover election/)
        const elect = (key: 'device' | 'off' | 'app' | undefined) =>
            edit('split_u5', (r) => {
                r.communication = { nodeBus: { role: 'main', transport: 'usart', bus: 'uart1', failover: 'election' } }
                r.node = { ...r.node, security: key ? { clusterKey: key } : {} }
            })
        expect(errors(elect('device'))).toEqual([])
        expect(conf(elect('device'))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_DEVICE=y')
        expect(conf(elect('device'))).not.toContain('CLUSTER_KEY_APP')
        // App mode (the default) with an election: the app's key, handed on.
        expect(conf(elect('app'))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_APP=y')
        expect(conf(elect(undefined))).toContain('CONFIG_REMAPPR_CLUSTER_KEY_APP=y')
        expect(conf(elect('off'))).not.toContain('CLUSTER_KEY')
        const off = compile(elect('off')).diagnostics
        expect(off.filter((d) => d.level === 'error')).toEqual([])
        expect(off.some((d) => d.level === 'warn' && /not signed/.test(d.message))).toBe(true)
        const lone = edit('promicro_uf2', (r) => (r.node = { ...r.node, security: { clusterId: 7 } }))
        expect(errors(lone).join()).toMatch(/cluster member/)
    })
})
