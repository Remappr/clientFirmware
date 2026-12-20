// pattern-check: skip — the Node `folder` BoardSource; the client's config/ stays fs-free.
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve, sep } from 'node:path'

import { assertSafeRelativePath, type BoardSource } from '../config/index'

/**
 * A local checkout with the boards-repo layout (§4.1), class `private`.
 * `write()` writes the file; the user commits (D10).
 */
export function createFolderBoardSource(dir: string, id = basename(resolve(dir))): BoardSource {
    const root = resolve(dir)
    const file = (path: string) => {
        const full = resolve(root, assertSafeRelativePath(path))
        if (!full.startsWith(root + sep)) throw new Error(`unsafe path ${JSON.stringify(path)}: leaves ${root}`)
        return full
    }
    const read = (path: string) => readFile(file(path), 'utf8')
    return {
        id,
        kind: 'folder',
        sourceClass: 'private',
        list: async () => JSON.parse(await read('index.json')),
        read,
        readSync: (path) => readFileSync(file(path), 'utf8'),
        async write(path, text) {
            const full = file(path)
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, text)
            return {}
        },
    }
}
