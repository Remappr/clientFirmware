// pattern-check: skip — a BoardSource over the GitHub REST API with plain fetch.
//
// Boards plan §4.7: `list()` reads index.json (the picker needs nothing
// else); files are fetched when asked for and kept in memory by path with
// their blob SHA. Reads are pinned to one commit, so a branch that moves
// between the index and a lazy file read never mixes two commits. Save-back
// goes to the reusable branch `remappr/<maker>-<device>`, never the ref.
//
// The token is the host's (the app keeps it in the OS keychain); it goes
// only into the Authorization header, never into a message or a URL.
import { assertSafeRelativePath } from './safety'
import type { BoardSource, BoardWriteResult, SourceClass } from './types'

export interface GithubBoardSourceOptions {
    id: string
    /** `owner/name`. */
    repo: string
    /** Branch, tag or commit SHA. */
    ref: string
    token?: string
    /** Adds `write()` (save-back through a PR branch). */
    writable?: boolean
    fetch?: typeof fetch
}

const API = 'https://api.github.com'
const SHA = /^[0-9a-f]{40}$/i

/** Remappr/boards at a version tag is `official`; anything else is `private`. */
export function githubSourceClass(repo: string, ref: string): SourceClass {
    return repo.toLowerCase() === 'remappr/boards' && /^v\d+\.\d+\.\d+/.test(ref) ? 'official' : 'private'
}

const encodePath = (p: string) => assertSafeRelativePath(p).split('/').map(encodeURIComponent).join('/')

function fromBase64(b64: string): string {
    const bin = atob(b64.replace(/\s/g, ''))
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
}

function toBase64(text: string): string {
    let bin = ''
    for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b)
    return btoa(bin)
}

/** Save-back branch from `devices|controllers/<maker>/<name>/…` (D10). */
function saveBranch(path: string): string {
    const [top, maker, name, ...rest] = path.split('/')
    if ((top !== 'devices' && top !== 'controllers') || !maker || !name || !rest.length) {
        throw new Error(`save-back writes only under devices/<maker>/<device>/ or controllers/<vendor>/<id>/, not "${path}"`)
    }
    return `remappr/${maker}-${name}`
}

export function createGithubBoardSource(opts: GithubBoardSourceOptions): BoardSource {
    const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
    if (!/^[^/\s]+\/[^/\s]+$/.test(opts.repo)) throw new Error(`${opts.id}: repo must be "owner/name"`)
    const repoPath = opts.repo.split('/').map(encodeURIComponent).join('/')
    const where = (p: string) => `${opts.id}:${p}`
    let commit: string | undefined = SHA.test(opts.ref) ? opts.ref : undefined
    const cache = new Map<string, { sha: string; text: string }>()

    async function api(path: string, init: RequestInit & { accept?: string } = {}, what = path): Promise<Response> {
        const headers: Record<string, string> = {
            Accept: init.accept ?? 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
        }
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`
        if (init.body) headers['Content-Type'] = 'application/json'
        const res = await doFetch(`${API}/repos/${repoPath}/${path}`, { ...init, headers })
        if (res.ok || res.status === 404) return res
        const why =
            res.status === 401
                ? opts.token
                    ? 'the token was rejected (401)'
                    : 'a token is needed (401)'
                : res.status === 403
                  ? `access denied or rate-limited (403)${opts.token ? '' : '; a token raises the limit'}`
                  : `HTTP ${res.status}`
        throw new Error(`${where(what)}: ${why}`)
    }

    const notFound = (what: string): never => {
        throw new Error(`${where(what)}: not found${opts.token ? '' : ' (a private repo needs a token)'}`)
    }

    async function getFile(path: string, ref: string): Promise<{ sha: string; text: string } | undefined> {
        const res = await api(`contents/${encodePath(path)}?ref=${encodeURIComponent(ref)}`, {}, path)
        if (res.status === 404) return undefined
        const body = (await res.json()) as { sha?: string; content?: string; type?: string }
        if (body.type !== 'file' || typeof body.content !== 'string' || !body.sha) {
            throw new Error(`${where(path)}: not a file`)
        }
        return { sha: body.sha, text: fromBase64(body.content) }
    }

    /** Resolves a branch or tag to its commit (one small request); a SHA ref needs none. */
    async function pin(): Promise<string> {
        if (SHA.test(opts.ref)) return opts.ref
        const what = `ref ${opts.ref}`
        const res = await api(`commits/${encodeURIComponent(opts.ref)}`, { accept: 'application/vnd.github.sha' }, what)
        if (res.status === 404) notFound(what)
        const sha = (await res.text()).trim()
        if (!SHA.test(sha)) throw new Error(`${where(what)}: no commit SHA in the reply`)
        if (sha !== commit) cache.clear()
        return (commit = sha)
    }

    async function read(path: string): Promise<string> {
        const hit = cache.get(path)
        if (hit) return hit.text
        const f = (await getFile(path, commit ?? opts.ref)) ?? notFound(path)
        cache.set(path, f)
        return f.text
    }

    const source: BoardSource = {
        id: opts.id,
        kind: 'github',
        sourceClass: githubSourceClass(opts.repo, opts.ref),
        get commitSha() {
            return commit
        },
        /** Re-reads the ref: resolves it to a commit (unless it is one) and reads index.json there. */
        async list() {
            await pin()
            cache.delete('index.json')
            return JSON.parse(await read('index.json'))
        },
        read,
    }
    if (opts.writable) source.write = write
    return source

    async function write(path: string, text: string, message: string): Promise<BoardWriteResult> {
        assertSafeRelativePath(path)
        const branch = saveBranch(path)
        const ref = await api(`git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, {}, `branch ${branch}`)
        if (ref.status === 404) {
            const sha = commit ?? (await pin())
            const made = await api(
                'git/refs',
                { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }) },
                `branch ${branch}`,
            )
            if (!made.ok) notFound(`branch ${branch}`)
        }
        const old = await getFile(path, branch)
        const put = await api(
            `contents/${encodePath(path)}`,
            {
                method: 'PUT',
                body: JSON.stringify({ message, content: toBase64(text), branch, ...(old ? { sha: old.sha } : {}) }),
            },
            path,
        )
        if (!put.ok) notFound(path)
        const body = (await put.json()) as { commit?: { sha?: string } }
        const base = SHA.test(opts.ref) ? commit! : opts.ref
        return {
            branch,
            commitSha: body.commit?.sha,
            compareUrl: `https://github.com/${opts.repo}/compare/${encodeURI(base)}...${encodeURI(branch)}?expand=1`,
        }
    }
}
