// pattern-check: skip — one guard function.

/**
 * Path-traversal guard for every path a board source reads or a board JSON
 * names (`index.json` paths, `update.flashmaps`, `controller.dtsi`,
 * `boardRoot`): a relative, forward-slash path that stays inside the
 * source (boards plan §4.7). Returns the path; throws on anything else.
 */
export function assertSafeRelativePath(path: string): string {
    const bad = (why: string): never => {
        throw new Error(`unsafe path ${JSON.stringify(path)}: ${why}`)
    }
    if (typeof path !== 'string' || path === '') bad('empty')
    if (path.includes('\0')) bad('null byte')
    if (path.includes('\\')) bad('backslash (use "/")')
    if (path.startsWith('/')) bad('absolute')
    if (/^[A-Za-z]:/.test(path)) bad('drive letter')
    if (path.split('/').includes('..')) bad('".." leaves the source')
    return path
}
