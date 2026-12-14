// pattern-check: skip — an in-memory BoardSource (built-in snapshot, tests).
import { assertSafeRelativePath } from './safety'
import type { BoardSource, BoardSourceKind, SourceClass } from './types'

export interface MemoryBoardSourceOptions {
    id: string
    /** Path → file text; must hold `index.json`. */
    files: Readonly<Record<string, string>>
    kind?: BoardSourceKind
    /** Defaults to `official` for `builtin`, else `private`. */
    sourceClass?: SourceClass
    commitSha?: string
}

/** A read-only source over files held in memory (the `builtin` snapshot). */
export function createMemoryBoardSource(opts: MemoryBoardSourceOptions): BoardSource {
    const kind = opts.kind ?? 'builtin'
    const readSync = (path: string) => {
        assertSafeRelativePath(path)
        const text = Object.hasOwn(opts.files, path) ? opts.files[path] : undefined
        if (text === undefined) throw new Error(`${opts.id}:${path}: not found`)
        return text
    }
    const read = async (path: string) => readSync(path)
    return {
        id: opts.id,
        kind,
        sourceClass: opts.sourceClass ?? (kind === 'builtin' ? 'official' : 'private'),
        commitSha: opts.commitSha,
        list: async () => JSON.parse(await read('index.json')),
        read,
        readSync,
    }
}
