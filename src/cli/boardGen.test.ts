// pattern-check: skip — test wiring: the CLI writes the golden shields byte for byte.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

import { boardGen } from './boardGen'

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), '../config/compilers/remappr/__golden__')
const BOARDS = readdirSync(GOLDEN)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort()
const TMP = mkdtempSync(join(tmpdir(), 'remappr-board-gen-'))
afterAll(() => rmSync(TMP, { recursive: true, force: true }))

const run = async (argv: string[]) => {
    const log: string[] = []
    const error: string[] = []
    const code = await boardGen(argv, { log: (l) => log.push(l), error: (l) => error.push(l) })
    return { code, log, error }
}

describe.each(BOARDS)('remappr-board-gen %s', (name) => {
    it('writes the golden files, byte for byte', async () => {
        const out = join(TMP, name)
        const r = await run([join(GOLDEN, `${name}.json`), '--out', out])
        expect(r.code).toBe(0)
        expect(r.error.filter((l) => l.startsWith('error'))).toEqual([])
        expect(r.log.map((p) => basename(p)).sort()).toEqual(readdirSync(join(GOLDEN, name)).sort())
        for (const p of r.log) expect(readFileSync(p)).toEqual(readFileSync(join(GOLDEN, name, basename(p))))
    })
})

describe('remappr-board-gen arguments', () => {
    it('prints usage without an input or --out', async () => {
        expect((await run([])).code).toBe(2)
        expect((await run([join(GOLDEN, 'tkl87.json')])).code).toBe(2)
        expect((await run(['--out'])).code).toBe(2)
    })

    const source = (name: string, index: object, files: Record<string, string> = {}) => {
        const dir = join(TMP, 'sources', name)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'index.json'), JSON.stringify({ schema: 1, ...index }))
        for (const [p, text] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, p)), { recursive: true })
            writeFileSync(join(dir, p), text)
        }
        return dir
    }
    const dk = { id: 'nrf52840dk', name: 'nRF52840 DK', soc: 'nrf52840', path: 'controllers/nordic/nrf52840dk' }
    // The DK as a private source would carry it: its own memory map.
    const dkFiles = (map: string) => ({
        'controllers/nordic/nrf52840dk/controller.json': JSON.stringify({
            schema: 1,
            id: 'nrf52840dk',
            name: 'nRF52840 DK',
            soc: 'nrf52840',
            target: 'nrf52840dk/nrf52840',
            update: { flashmaps: { default: 'flashmap/default.overlay' } },
        }),
        'controllers/nordic/nrf52840dk/flashmap/default.overlay': map,
    })

    it('reads every --source in order and prints clash warnings naming both', async () => {
        const a = source('acme', { controllers: [dk] }, dkFiles('/* acme map */\n'))
        const b = source('boards', { controllers: [dk] }, dkFiles('/* boards map */\n'))
        const r = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 's'), '--source', a, '--source', b])
        expect(r.code).toBe(0)
        expect(r.error.filter((l) => l.startsWith('warning:'))).toEqual([
            'warning: controller "nrf52840dk" is in sources "acme" and "boards"; using "acme" (name "boards:nrf52840dk" for the other)',
            'warning: controller "nrf52840dk" is in sources "acme" and "remappr"; using "acme" (name "remappr:nrf52840dk" for the other)',
        ])
        // The compiler reads the winning source's controller, with the built-in catalog behind it.
        expect(readFileSync(join(TMP, 's', 'flashmap/nrf52840dk.overlay'), 'utf8')).toBe('/* acme map */\n')
        expect(readFileSync(join(TMP, 's', 'build.json'), 'utf8')).toContain('"flashmap": "flashmap/nrf52840dk.overlay"')
    })

    it('reads the build facts of the firmware tree given by --fw', async () => {
        const fw = join(TMP, 'fw', 'app', 'remappr')
        mkdirSync(fw, { recursive: true })
        writeFileSync(join(fw, 'build-facts.json'), JSON.stringify({ format: 1, configBytes: { default: 1024, keyboard: 4096 } }))
        const r = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 'fwok'), '--fw', join(TMP, 'fw')])
        expect(r.code).toBe(0)
        // 4 KiB fits the DK's default map, so it is kept.
        expect(readFileSync(join(TMP, 'fwok', 'build.json'), 'utf8')).toContain('"flashmap": "flashmap/nrf52840dk.overlay"')
        writeFileSync(join(fw, 'build-facts.json'), JSON.stringify({ format: 2 }))
        const bad = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 'fwbad'), '--fw', join(TMP, 'fw')])
        expect(bad.code).toBe(1)
        expect(bad.error.join()).toContain('format 2, this board-gen reads 1')
    })

    it('fails when a source\'s controller file is missing', async () => {
        const a = source('broken', { controllers: [dk] })
        const r = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 'b'), '--source', a])
        expect(r.code).toBe(1)
        expect(r.error.join()).toContain('controller "nrf52840dk/nrf52840"')
    })

    it('fails on a source it cannot read', async () => {
        const bad = source('future', { schema: 2 })
        const r = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 'f'), '--source', bad, '--source', join(TMP, 'nope')])
        expect(r.code).toBe(1)
        expect(r.log).toEqual([])
        expect(r.error[0]).toBe(
            'error: source future: future:index.json: schema 2 is not supported (this client reads schema 1)',
        )
        expect(r.error[1]).toMatch(/^error: source nope: ENOENT/)
    })

    it('writes the build identity source class given by --source-class', async () => {
        const overlay = async (cls: string[]) => {
            const r = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, `class${cls.join('')}`), ...cls])
            expect(r.code).toBe(0)
            return readFileSync(r.log.find((p) => p.endsWith('.overlay'))!, 'utf8')
        }
        expect(await overlay([])).toContain('source = "local";')
        expect(await overlay(['--source-class', 'official'])).toContain('source = "official";')
        expect(await overlay(['--source-class', 'private'])).toContain('source = "private";')
        const bad = await run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 'x'), '--source-class', 'repo'])
        expect(bad.code).toBe(2)
        expect(bad.error[0]).toContain('--source-class must be official, private or local')
    })

    it('fails on board errors and writes nothing', async () => {
        const bad = join(TMP, 'bad.json')
        const c = JSON.parse(readFileSync(join(GOLDEN, 'remappr_bench14.json'), 'utf8'))
        c.board.update = { bootloader: 'no-such-loader' }
        writeFileSync(bad, JSON.stringify(c))
        const r = await run([bad, '--out', join(TMP, 'bad')])
        expect(r.code).toBe(1)
        expect(r.log).toEqual([])
        expect(r.error.join()).toContain('board.update.bootloader')
    })
})

describe('remappr-board-gen --format', () => {
    it('rewrites a v1 file as formatted v2, then --check passes and the board is unchanged', async () => {
        const file = join(TMP, 'fmt.json')
        writeFileSync(file, readFileSync(join(GOLDEN, 'u5_knob_pad.json'), 'utf8'))
        expect((await run(['--format', '--check', file])).code).toBe(1)
        expect((await run(['--format', file])).code).toBe(0)
        expect(JSON.parse(readFileSync(file, 'utf8')).remappr).toBe(2)
        expect((await run(['--format', '--check', file])).code).toBe(0)
        const a = join(TMP, 'fmt-v1')
        const b = join(TMP, 'fmt-v2')
        await run([join(GOLDEN, 'u5_knob_pad.json'), '--out', a])
        await run([file, '--out', b])
        for (const f of readdirSync(a, { recursive: true }) as string[]) {
            if (f.includes('.')) expect(readFileSync(join(b, f), 'utf8')).toBe(readFileSync(join(a, f), 'utf8'))
        }
    })

    it('formats a settings-only device document', async () => {
        const file = join(TMP, 'mouse.json')
        writeFileSync(file, JSON.stringify({ schemaVersion: 1, kind: 'remappr.device', meta: { name: 'M' }, personality: 'mouse', mouse: { cpi: 800 } }))
        expect((await run(['--format', file])).code).toBe(0)
        expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ remappr: 2, name: 'M', node: { personality: 'mouse' }, mouse: { cpi: 800 } })
    })
})
