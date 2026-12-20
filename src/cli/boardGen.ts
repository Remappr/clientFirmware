// pattern-check: skip — thin CLI over the remappr-board compiler, no abstraction
//
// remappr-board-gen <device.json> --out <dir> [--source <dir>]... [--fw <dir>]
// remappr-board-gen --format [--check] <file>...
//
// Board-gen without the app (boards plan J7): the files the `remappr-board`
// compiler writes (boards/shields/<slug>/…, build.json), byte for byte, so
// the firmware and the boards repo's tools/check can regenerate a shield.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
    builtinBoardSource,
    type Catalog,
    formatPath,
    getCompiler,
    loadCatalog,
    parseKeymap,
    type SourceClass,
} from '../config/index'
import { type BuildFacts, parseBuildFacts } from '../config/compilers/remappr/buildFacts'
import { isDeviceConfig, parseDeviceConfig } from '../config/device'
import {
    detectDeviceJsonStyle,
    deviceSettingsToDeviceJson,
    formatDeviceJson,
    serializeDeviceJson,
} from '../config/deviceJson'
import { createFolderBoardSource } from './folderSource'

const USAGE =
    'usage: remappr-board-gen <device.json> --out <dir> [--source <dir>]... [--source-class official|private|local] [--fw <firmware dir>]\n' +
    '       remappr-board-gen --format [--check] <file>...'

export interface BoardGenIo {
    log: (line: string) => void
    error: (line: string) => void
}

const STD_IO: BoardGenIo = {
    log: (l) => console.log(l),
    error: (l) => console.error(l),
}

/** Runs the CLI; resolves to the exit code (0 ok, 1 board or source errors, 2 usage). */
export async function boardGen(argv: readonly string[], io: BoardGenIo = STD_IO): Promise<number> {
    if (argv[0] === '--format') return formatFiles(argv.slice(1), io)
    let input: string | undefined
    let out: string | undefined
    const sources: string[] = []
    let sourceClass: SourceClass | undefined
    let fw: string | undefined
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a === '--out' || a === '--source' || a === '--source-class' || a === '--fw') {
            const v = argv[++i]
            if (!v) {
                io.error(`${a} needs a value\n${USAGE}`)
                return 2
            }
            if (a === '--out') out = v
            else if (a === '--fw') fw = v
            else if (a === '--source') sources.push(v)
            else if (v === 'official' || v === 'private' || v === 'local') sourceClass = v
            else {
                io.error(`--source-class must be official, private or local, not "${v}"\n${USAGE}`)
                return 2
            }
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
    // Board sources in priority order (plan §4.7), the built-in catalog last.
    let catalog: Catalog | undefined
    if (sources.length) {
        const loaded = await loadCatalog([...sources.map((d) => createFolderBoardSource(d)), builtinBoardSource()])
        for (const w of loaded.warnings) io.error(`warning: ${w.message}`)
        for (const e of loaded.errors) io.error(`error: source ${e.sourceId}: ${e.message}`)
        if (loaded.errors.length) return 1
        catalog = loaded.catalog
    }

    // The firmware's own facts when its tree is at hand, else this package's copy.
    let buildFacts: BuildFacts | undefined
    if (fw) {
        const path = join(fw, 'app', 'remappr', 'build-facts.json')
        try {
            buildFacts = parseBuildFacts(readFileSync(path, 'utf8'))
        } catch (e) {
            io.error(`${path}: ${(e as Error).message}`)
            return 1
        }
    }

    let res
    try {
        res = getCompiler('remappr-board').compile(parseKeymap(readFileSync(input, 'utf8')), {
            catalog,
            sourceClass,
            buildFacts,
        })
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

/** The file as device JSON v2, formatted; v1 files are converted, a v2 file
 *  keeps its own forms (key form, short or long action names). */
export function formatDeviceFile(text: string): string {
    const raw: unknown = JSON.parse(text)
    if (isDeviceConfig(raw)) {
        return formatDeviceJson(deviceSettingsToDeviceJson(parseDeviceConfig(text) as unknown as Record<string, unknown>))
    }
    return serializeDeviceJson(parseKeymap(text), detectDeviceJsonStyle(raw))
}

/** `--format [--check] <file>...`: rewrite each file as formatted device JSON v2,
 *  or with --check only list the files that are not (exit 1). */
function formatFiles(argv: readonly string[], io: BoardGenIo): number {
    const check = argv.includes('--check')
    const files = argv.filter((a) => a !== '--check')
    if (files.length === 0 || files.some((f) => f.startsWith('-'))) {
        io.error(USAGE)
        return 2
    }
    let bad = 0
    for (const f of files) {
        let text: string
        let formatted: string
        try {
            text = readFileSync(f, 'utf8')
            formatted = formatDeviceFile(text)
        } catch (e) {
            io.error(`${f}: ${(e as Error).message}`)
            bad++
            continue
        }
        if (formatted === text) continue
        if (check) {
            io.error(`${f}: not formatted (run remappr-board-gen --format ${f})`)
            bad++
        } else {
            writeFileSync(f, formatted)
            io.log(f)
        }
    }
    return bad ? 1 : 0
}
