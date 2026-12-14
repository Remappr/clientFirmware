// pattern-check: skip — test wiring: the CLI writes the golden shields byte for byte.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

const run = (argv: string[]) => {
    const log: string[] = []
    const error: string[] = []
    const code = boardGen(argv, { log: (l) => log.push(l), error: (l) => error.push(l) })
    return { code, log, error }
}

describe.each(BOARDS)('remappr-board-gen %s', (name) => {
    it('writes the golden files, byte for byte', () => {
        const out = join(TMP, name)
        const r = run([join(GOLDEN, `${name}.json`), '--out', out])
        expect(r.code).toBe(0)
        expect(r.error.filter((l) => l.startsWith('error'))).toEqual([])
        expect(r.log.map((p) => basename(p)).sort()).toEqual(readdirSync(join(GOLDEN, name)).sort())
        for (const p of r.log) expect(readFileSync(p)).toEqual(readFileSync(join(GOLDEN, name, basename(p))))
    })
})

describe('remappr-board-gen arguments', () => {
    it('prints usage without an input or --out', () => {
        expect(run([]).code).toBe(2)
        expect(run([join(GOLDEN, 'tkl87.json')]).code).toBe(2)
        expect(run(['--out']).code).toBe(2)
    })

    it('takes --source more than once (read from plan step 12)', () => {
        const r = run([join(GOLDEN, 'tkl87.json'), '--out', join(TMP, 's'), '--source', 'a', '--source', 'b'])
        expect(r.code).toBe(0)
        expect(r.error[0]).toBe('note: --source is not used yet (a, b)')
    })

    it('fails on board errors and writes nothing', () => {
        const bad = join(TMP, 'bad.json')
        const c = JSON.parse(readFileSync(join(GOLDEN, 'remappr_bench14.json'), 'utf8'))
        c.board.update = { bootloader: 'no-such-loader' }
        writeFileSync(bad, JSON.stringify(c))
        const r = run([bad, '--out', join(TMP, 'bad')])
        expect(r.code).toBe(1)
        expect(r.log).toEqual([])
        expect(r.error.join()).toContain('board.update.bootloader')
    })
})
