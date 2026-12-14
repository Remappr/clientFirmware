// pattern-check: skip — tests for the board-source merger, schema gate, path guard and identity class.
import { describe, expect, it } from 'vitest'

import { emitIdentity } from '../../compilers/remappr/boardUpdate'
import {
    assertSafeRelativePath,
    createMemoryBoardSource,
    getBuiltinCatalog,
    loadCatalog,
    preloadControllerFiles,
    readCatalogFile,
    socFacts,
} from '../index'
import type { SourceClass } from '../types'

const CTRL = 'controllers/nordic/nrf52840dk/controller.json'
const controller = (over: object = {}) =>
    JSON.stringify({ schema: 1, id: 'nrf52840dk', name: 'nRF52840 DK', soc: 'nrf52840', target: 'nrf52840dk/nrf52840', ...over })
const index = (over: object = {}) =>
    JSON.stringify({
        schema: 1,
        controllers: [{ id: 'nrf52840dk', name: 'nRF52840 DK', soc: 'nrf52840', path: CTRL }],
        ...over,
    })

/** A fake private repo overriding the global nrf52840dk with its own memory map. */
const acme = createMemoryBoardSource({
    id: 'acme',
    kind: 'github',
    commitSha: 'a'.repeat(40),
    files: {
        'index.json': index({
            devices: [{ id: 'acme/k1', name: 'K1', controller: 'nrf52840dk', path: 'devices/acme/k1/device.json' }],
        }),
        [CTRL]: controller({ update: { flashmaps: { default: 'flashmap/acme.overlay' } } }),
        'devices/acme/k1/device.json': '{"meta":{"name":"K1"}}',
    },
})
const builtin = createMemoryBoardSource({
    id: 'remappr',
    files: {
        'index.json': index({
            socs: [{ id: 'nrf52840', family: 'nrf52', path: 'socs/nordic/nrf52/nrf52840.json' }],
        }),
        [CTRL]: controller(),
        'socs/nordic/nrf52/nrf52840.json': JSON.stringify({ schema: 1, id: 'nrf52840', family: 'nrf52' }),
    },
})

describe('loadCatalog', () => {
    it('merges in priority order, first source wins, clash names both', async () => {
        const { catalog, warnings, errors } = await loadCatalog([acme, builtin])
        expect(errors).toEqual([])
        expect(catalog.resolve('controllers', 'nrf52840dk')).toMatchObject({
            sourceId: 'acme',
            sourceClass: 'private',
            commitSha: 'a'.repeat(40),
        })
        expect(catalog.resolve('socs', 'nrf52840')?.sourceId).toBe('remappr')
        expect(catalog.resolve('devices', 'acme/k1')?.entry.controller).toBe('nrf52840dk')
        expect(warnings).toHaveLength(1)
        expect(warnings[0]).toMatchObject({ kind: 'controllers', id: 'nrf52840dk', winner: 'acme', shadowed: 'remappr' })
        expect(warnings[0].message).toContain('"acme"')
        expect(warnings[0].message).toContain('"remappr"')
    })

    it('reaches a shadowed entry as <source>:<id>', async () => {
        const { catalog } = await loadCatalog([acme, builtin])
        expect(catalog.resolve('controllers', 'remappr:nrf52840dk')).toMatchObject({ sourceId: 'remappr', sourceClass: 'official' })
        expect(catalog.resolve('controllers', 'acme:nrf52840dk')?.sourceId).toBe('acme')
        expect(catalog.resolve('controllers', 'nobody:nrf52840dk')).toBeUndefined()
        expect(catalog.resolve('socs', 'acme:nrf52840')).toBeUndefined()
    })

    it('reads the file from the winning source, or the named one', async () => {
        const { catalog } = await loadCatalog([acme, builtin])
        const own = await readCatalogFile(catalog, 'controllers', 'nrf52840dk')
        expect(own.data.update?.flashmaps).toEqual({ default: 'flashmap/acme.overlay' })
        const global = await readCatalogFile(catalog, 'controllers', 'remappr:nrf52840dk')
        expect(global.data.update).toBeUndefined()
        expect((await readCatalogFile(catalog, 'devices', 'acme/k1')).data).toEqual({ meta: { name: 'K1' } })
        await expect(readCatalogFile(catalog, 'parts', 'ws2812b')).rejects.toThrow('no part "ws2812b"')
    })

    it('is read-only', async () => {
        const { catalog } = await loadCatalog([builtin])
        expect(Object.isFrozen(catalog)).toBe(true)
        expect(Object.isFrozen(catalog.resolve('controllers', 'nrf52840dk')!.entry)).toBe(true)
    })

    it('refuses an unknown schema version, naming the one it reads, and keeps the others', async () => {
        const future = createMemoryBoardSource({ id: 'future', files: { 'index.json': index({ schema: 2 }) } })
        const { catalog, errors } = await loadCatalog([future, builtin])
        expect(errors).toEqual([
            { sourceId: 'future', message: 'future:index.json: schema 2 is not supported (this client reads schema 1)' },
        ])
        expect(catalog.sources.map((s) => s.id)).toEqual(['remappr'])
        expect(catalog.resolve('controllers', 'nrf52840dk')?.sourceId).toBe('remappr')
    })

    it('refuses an unknown schema version in a lazily read file', async () => {
        const src = createMemoryBoardSource({ id: 'x', files: { 'index.json': index(), [CTRL]: controller({ schema: 3 }) } })
        const { catalog } = await loadCatalog([src])
        await expect(readCatalogFile(catalog, 'controllers', 'nrf52840dk')).rejects.toThrow(
            `x:${CTRL}: schema 3 is not supported (this client reads schema 1)`,
        )
    })

    it('rejects a file whose id is not the index row', async () => {
        const src = createMemoryBoardSource({ id: 'x', files: { 'index.json': index(), [CTRL]: controller({ id: 'other' }) } })
        const { catalog } = await loadCatalog([src])
        await expect(readCatalogFile(catalog, 'controllers', 'nrf52840dk')).rejects.toThrow('id "other"')
    })

    it('rejects bad indexes: traversal, duplicate ids, duplicate or ":" source ids', async () => {
        const mk = (id: string, idx: string) => createMemoryBoardSource({ id, files: { 'index.json': idx } })
        const { errors } = await loadCatalog([
            mk('evil', index({ controllers: [{ id: 'x', name: 'x', soc: 's', path: '../etc/passwd' }] })),
            mk('dup', index({ parts: [{ id: 'p', path: 'a.json' }, { id: 'p', path: 'b.json' }] })),
            mk('a:b', index()),
            builtin,
            builtin,
        ])
        expect(errors.map((e) => e.sourceId)).toEqual(['evil', 'dup', 'a:b', 'remappr'])
        expect(errors[0].message).toContain('".." leaves the source')
        expect(errors[1].message).toContain('"p" is listed twice')
        expect(errors[3].message).toContain('used twice')
    })

    it('rejects a controller flashmap that leaves the source', async () => {
        const src = createMemoryBoardSource({
            id: 'x',
            files: { 'index.json': index(), [CTRL]: controller({ update: { flashmaps: { default: '/abs/map.overlay' } } }) },
        })
        const { catalog } = await loadCatalog([src])
        await expect(readCatalogFile(catalog, 'controllers', 'nrf52840dk')).rejects.toThrow('absolute')
    })
})

describe('synchronous reads (what board-gen uses)', () => {
    it('reads a held source at once; an async-only one only after readCatalogFile', async () => {
        const { catalog } = await loadCatalog([builtin])
        expect(catalog.file('controllers', 'nrf52840dk')?.data.target).toBe('nrf52840dk/nrf52840')
        const remote = { ...acme, id: 'remote', readSync: undefined }
        const { catalog: c2 } = await loadCatalog([remote])
        expect(c2.file('controllers', 'nrf52840dk')).toBeUndefined()
        await readCatalogFile(c2, 'controllers', 'nrf52840dk')
        expect(c2.file('controllers', 'nrf52840dk')?.filePath).toBe(CTRL)
        expect(c2.text('remote', 'controllers/nordic/nrf52840dk/flashmap/acme.overlay')).toBeUndefined()
    })

    it('preloads a controller\'s memory maps for an async-only source', async () => {
        const files = { 'controllers/nordic/nrf52840dk/flashmap/acme.overlay': '/* acme */' }
        const src = createMemoryBoardSource({ id: 'remote', files: { ...files, 'index.json': index(), [CTRL]: controller({ update: { flashmaps: { default: 'flashmap/acme.overlay' } } }) } })
        const { catalog } = await loadCatalog([{ ...src, readSync: undefined }])
        await preloadControllerFiles(catalog, 'nrf52840dk')
        expect(catalog.text('remote', 'controllers/nordic/nrf52840dk/flashmap/acme.overlay')).toBe('/* acme */')
    })
})

describe('the built-in catalog', () => {
    it('is the bundled boards repo, read at once', () => {
        const cat = getBuiltinCatalog()
        expect(cat.sources.map((s) => [s.id, s.sourceClass])).toEqual([['remappr', 'official']])
        // index.json names a controller by its folder.
        expect(cat.file('controllers', 'nucleo_u5a5zj_q')?.filePath).toBe('controllers/st/nucleo_u5a5zj_q/controller.json')
        expect(socFacts(cat, 'stm32u575')?.family?.hasUsart).toBe(true)
        expect(getBuiltinCatalog()).toBe(cat)
    })
})

describe('assertSafeRelativePath', () => {
    it.each([
        ['../etc/passwd', '".." leaves'],
        ['controllers/../../x', '".." leaves'],
        ['/abs/path', 'absolute'],
        ['a\\b', 'backslash'],
        ['..\\x', 'backslash'],
        ['C:/x', 'drive letter'],
        ['a\0b', 'null byte'],
        ['', 'empty'],
    ])('rejects %j', (p, why) => {
        expect(() => assertSafeRelativePath(p)).toThrow(why)
    })

    it('passes a relative path inside the source', () => {
        expect(assertSafeRelativePath('controllers/st/x/flashmap/default.overlay')).toBe(
            'controllers/st/x/flashmap/default.overlay',
        )
        expect(assertSafeRelativePath('a/..b/c..')).toBe('a/..b/c..')
    })

    it('guards a source read', async () => {
        await expect(builtin.read('../index.json')).rejects.toThrow('unsafe path')
    })
})

describe('emitIdentity source class', () => {
    const hash = 'ab'.repeat(32)
    const sourceLine = (cls?: SourceClass) => emitIdentity(hash, cls).nodes.find((l) => l.includes('source ='))

    it('defaults to local (goldens unchanged)', () => {
        expect(sourceLine()).toBe('\t\tsource = "local";')
    })

    it.each(['official', 'private', 'local'] as const)('writes %s and nothing about the repo', (cls) => {
        const nodes = emitIdentity(hash, cls).nodes.join('\n')
        expect(sourceLine(cls)).toBe(`\t\tsource = "${cls}";`)
        expect(nodes).not.toMatch(/github|https?:|acme|remappr\/boards|@v\d|ref/i)
    })
})
