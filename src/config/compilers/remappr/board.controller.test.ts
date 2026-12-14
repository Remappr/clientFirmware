// pattern-check: skip — tests for the catalog lookups board-gen makes (boards plan step 5).
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { getBuiltinCatalog, getCompiler, parseKeymap, resolveCatalogController } from '../../index'
import type { ConfigKeymap } from '../../types'

const DIR = join(dirname(fileURLToPath(import.meta.url)), '__golden__')
const golden = (name: string): ConfigKeymap => parseKeymap(readFileSync(join(DIR, `${name}.json`), 'utf8'))
const clone = (c: ConfigKeymap): ConfigKeymap => structuredClone(c)
const compile = (c: ConfigKeymap) => getCompiler('remappr-board').compile(c)
const overlay = (c: ConfigKeymap): string => String(compile(c).files.find((f) => f.filename.endsWith('.overlay'))?.content)
const images = (c: ConfigKeymap) =>
    JSON.parse(String(compile(c).files.find((f) => f.filename === 'build.json')?.content)).images

describe('catalog controllers', () => {
    const cat = getBuiltinCatalog()

    it('resolves a bare id, a full target and a variant target', () => {
        expect(resolveCatalogController(cat, 'promicro_nrf52840')?.target).toBe('promicro_nrf52840/nrf52840/uf2')
        expect(resolveCatalogController(cat, 'promicro_nrf52840/nrf52840/uf2')?.data.id).toBe('promicro_nrf52840')
        expect(resolveCatalogController(cat, 'nrf52840dongle/nrf52840')?.data.id).toBe('nrf52840dongle')
        expect(resolveCatalogController(cat, 'nucleo_u5a5zj_q')?.soc?.usb?.speed).toBe('high')
        const swd = resolveCatalogController(cat, 'promicro_nrf52840/nrf52840')!
        expect([swd.target, swd.data.update?.bootloader]).toEqual(['promicro_nrf52840/nrf52840', 'none'])
        expect(resolveCatalogController(cat, 'no_such_board')).toBeUndefined()
    })

    it('builds a bare catalog id for its Zephyr target, with its bootloader', () => {
        const c = clone(golden('promicro_uf2'))
        c.board = { ...c.board, controller: 'promicro_nrf52840' }
        expect(images(c)[0].board).toBe('promicro_nrf52840/nrf52840/uf2')
        expect(overlay(c)).toContain('routes = <&adafruit_nrf52>;')
        // The SWD variant has no bootloader: no route, MCUboot as the firmware likes.
        c.board.controller = 'promicro_nrf52840/nrf52840'
        expect(overlay(c)).not.toContain('fw-update')
    })

    it('resolves header labels from the controller\'s pins', () => {
        const c = clone(golden('promicro_uf2'))
        c.board = { ...c.board, matrix: { ...c.board?.matrix, rows: ['D4'], cols: ['5'] } }
        const o = overlay(c)
        expect(o).toContain('<&gpio0 22 ') // D4 = P0.22
        expect(o).toContain('<&gpio0 24 ') // 5 = P0.24
    })
})
