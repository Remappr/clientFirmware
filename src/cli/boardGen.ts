// pattern-check: skip — thin CLI over the remappr-board compiler, no abstraction
//
// remappr-board-gen <device.json> --out <dir> [--source <dir>]...
//
// Board-gen without the app (boards plan J7): the files the `remappr-board`
// compiler writes (boards/shields/<slug>/…, build.json), byte for byte, so
// the firmware and the boards repo's tools/check can regenerate a shield.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { formatPath, getCompiler, parseKeymap } from '../config/index'

const USAGE = 'usage: remappr-board-gen <device.json> --out <dir> [--source <dir>]...'

export interface BoardGenIo {
    log: (line: string) => void
    error: (line: string) => void
}

const STD_IO: BoardGenIo = {
    log: (l) => console.log(l),
    error: (l) => console.error(l),
}

/** Runs the CLI; returns the exit code (0 ok, 1 board errors, 2 usage). */
export function boardGen(argv: readonly string[], io: BoardGenIo = STD_IO): number {
    let input: string | undefined
    let out: string | undefined
    const sources: string[] = []
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === '--out' || a === '--source') {
            const v = argv[++i]
            if (!v) {
                io.error(`${a} needs a directory\n${USAGE}`)
                return 2
            }
            if (a === '--out') out = v
            else sources.push(v)
        } else if (a === '-h' || a === '--help') {
            io.log(USAGE)
            return 0
        } else if (a.startsWith('-') || input) {
            io.error(`unexpected argument "${a}"\n${USAGE}`)
            return 2
        } else input = a
    }
    if (!input || !out) {
        io.error(USAGE)
        return 2
    }
    // shortcut: --source is accepted but not read; board sources (catalog
    // controllers, private repos) come with plan step 12.
    if (sources.length) io.error(`note: --source is not used yet (${sources.join(', ')})`)

    let res
    try {
        res = getCompiler('remappr-board').compile(parseKeymap(readFileSync(input, 'utf8')))
    } catch (e) {
        io.error(`${input}: ${(e as Error).message}`)
        return 1
    }
    for (const d of res.diagnostics) io.error(`${d.level}: ${formatPath(d.path) || '(root)'}: ${d.message}`)
    if (res.diagnostics.some((d) => d.level === 'error')) return 1
    for (const f of res.files) {
        const path = join(out, f.filename)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, f.content)
        io.log(path)
    }
    return 0
}
