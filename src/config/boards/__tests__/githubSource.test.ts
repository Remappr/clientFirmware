// pattern-check: skip — tests for the GitHub board source over a mocked fetch.
import { describe, expect, it } from 'vitest'

import { createGithubBoardSource, githubSourceClass, loadCatalog, readCatalogFile } from '../index'

const SHA = 'c'.repeat(40)
const TOKEN = 'ghp_secret_token_value'
const API = 'https://api.github.com/repos/acme/keyboards'
const CTRL = 'controllers/nordic/nrf52840dk/controller.json'

const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))
const file = (text: string, sha = 'blob-' + text.length) =>
    new Response(JSON.stringify({ type: 'file', sha, content: b64(text) }), { status: 200 })

const INDEX = JSON.stringify({
    schema: 1,
    controllers: [{ id: 'nrf52840dk', name: 'nRF52840 DK — ünïcode', soc: 'nrf52840', path: CTRL }],
})
const CONTROLLER = JSON.stringify({ schema: 1, id: 'nrf52840dk', name: 'DK', soc: 'nrf52840', target: 'nrf52840dk' })

interface Call {
    url: string
    method: string
    headers: Record<string, string>
    body?: unknown
}

/** A fetch that answers from `routes` ("METHOD url" → response) and records every call. */
function fakeFetch(routes: Record<string, () => Response>) {
    const calls: Call[] = []
    const fn = (async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET'
        calls.push({
            url,
            method,
            headers: init.headers as Record<string, string>,
            body: init.body ? JSON.parse(init.body as string) : undefined,
        })
        const r = routes[`${method} ${url}`]
        return r ? r() : new Response('{"message":"Not Found"}', { status: 404 })
    }) as typeof fetch
    return { fn, calls }
}

describe('createGithubBoardSource', () => {
    it('reads index.json in one request at a commit SHA ref', async () => {
        const f = fakeFetch({ [`GET ${API}/contents/index.json?ref=${SHA}`]: () => file(INDEX) })
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, fetch: f.fn })
        const { catalog, errors } = await loadCatalog([src])
        expect(errors).toEqual([])
        expect(f.calls).toHaveLength(1)
        expect(catalog.resolve('controllers', 'nrf52840dk')).toMatchObject({
            sourceId: 'acme',
            sourceClass: 'private',
            commitSha: SHA,
        })
        expect(catalog.resolve('controllers', 'nrf52840dk')!.entry.name).toBe('nRF52840 DK — ünïcode')
    })

    it('pins a branch to its commit, then reads files lazily and from cache', async () => {
        const f = fakeFetch({
            [`GET ${API}/commits/main`]: () => new Response(SHA + '\n'),
            [`GET ${API}/contents/index.json?ref=${SHA}`]: () => file(INDEX),
            [`GET ${API}/contents/${CTRL}?ref=${SHA}`]: () => file(CONTROLLER),
        })
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: 'main', token: TOKEN, fetch: f.fn })
        const { catalog } = await loadCatalog([src])
        expect(f.calls.map((c) => c.url)).toEqual([`${API}/commits/main`, `${API}/contents/index.json?ref=${SHA}`])
        expect(f.calls[0].headers.Accept).toBe('application/vnd.github.sha')
        expect(f.calls[1].headers.Authorization).toBe(`Bearer ${TOKEN}`)
        expect(src.commitSha).toBe(SHA)

        expect((await readCatalogFile(catalog, 'controllers', 'nrf52840dk')).data.target).toBe('nrf52840dk')
        expect(f.calls).toHaveLength(3)
        await readCatalogFile(catalog, 'controllers', 'nrf52840dk')
        expect(f.calls).toHaveLength(3) // cache hit
    })

    it('says a token is needed on 401 and never prints the token', async () => {
        const f = fakeFetch({ [`GET ${API}/contents/index.json?ref=${SHA}`]: () => new Response('', { status: 401 }) })
        const anon = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, fetch: f.fn })
        await expect(anon.list()).rejects.toThrow('acme:index.json: a token is needed (401)')

        const withToken = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, token: TOKEN, fetch: f.fn })
        const { errors } = await loadCatalog([withToken])
        expect(errors[0].message).toBe('acme:index.json: the token was rejected (401)')
        expect(JSON.stringify(errors)).not.toContain(TOKEN)
        expect(f.calls.every((c) => !c.url.includes(TOKEN))).toBe(true)
    })

    it('says a private repo needs a token when GitHub hides it (404)', async () => {
        const f = fakeFetch({})
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: 'main', fetch: f.fn })
        await expect(src.list()).rejects.toThrow('acme:ref main: not found (a private repo needs a token)')
    })

    it('blocks path traversal before any request', async () => {
        const f = fakeFetch({})
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, fetch: f.fn })
        await expect(src.read('../../etc/passwd')).rejects.toThrow('unsafe path')
        await expect(src.read('/abs/path')).rejects.toThrow('unsafe path')
        await expect(src.read('a\\b')).rejects.toThrow('unsafe path')
        expect(f.calls).toEqual([])
    })

    it('has no write() unless asked', () => {
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, fetch: fakeFetch({}).fn })
        expect(src.write).toBeUndefined()
    })

    it('saves back to the reusable branch remappr/<maker>-<device>, never the ref', async () => {
        const path = 'devices/acme/k1/device.json'
        const branch = 'remappr/acme-k1'
        const f = fakeFetch({
            [`GET ${API}/commits/main`]: () => new Response(SHA),
            [`POST ${API}/git/refs`]: () => new Response('{}', { status: 201 }),
            [`PUT ${API}/contents/${path}`]: () => new Response(JSON.stringify({ commit: { sha: 'd'.repeat(40) } }), { status: 201 }),
        })
        const src = createGithubBoardSource({
            id: 'acme',
            repo: 'acme/keyboards',
            ref: 'main',
            token: TOKEN,
            writable: true,
            fetch: f.fn,
        })
        const res = await src.write!(path, '{"name":"K1 ✓"}\n', 'K1: new matrix')
        expect(res).toEqual({
            branch,
            commitSha: 'd'.repeat(40),
            compareUrl: 'https://github.com/acme/keyboards/compare/main...remappr/acme-k1?expand=1',
        })
        const post = f.calls.find((c) => c.method === 'POST')!
        expect(post.body).toEqual({ ref: `refs/heads/${branch}`, sha: SHA })
        const put = f.calls.find((c) => c.method === 'PUT')!
        expect(put.body).toEqual({ message: 'K1: new matrix', content: b64('{"name":"K1 ✓"}\n'), branch })
        expect(f.calls.every((c) => c.method === 'GET' || !JSON.stringify(c.body).includes('"main"'))).toBe(true)
    })

    it('reuses an existing save branch and updates the file by its SHA', async () => {
        const path = 'devices/acme/k1/device.json'
        const f = fakeFetch({
            [`GET ${API}/git/ref/heads/remappr/acme-k1`]: () => new Response('{}'),
            [`GET ${API}/contents/${path}?ref=remappr%2Facme-k1`]: () => file('{}', 'old-blob'),
            [`PUT ${API}/contents/${path}`]: () => new Response('{"commit":{"sha":"e"}}'),
        })
        const src = createGithubBoardSource({ id: 'acme', repo: 'acme/keyboards', ref: SHA, writable: true, fetch: f.fn })
        await src.write!(path, '{"a":1}', 'edit')
        expect(f.calls.some((c) => c.method === 'POST')).toBe(false)
        expect(f.calls.find((c) => c.method === 'PUT')!.body).toMatchObject({ sha: 'old-blob', branch: 'remappr/acme-k1' })
    })

    it('refuses to save outside devices/ and controllers/', async () => {
        const src = createGithubBoardSource({ id: 'a', repo: 'a/b', ref: SHA, writable: true, fetch: fakeFetch({}).fn })
        await expect(src.write!('index.json', '{}', 'x')).rejects.toThrow('save-back writes only under')
        await expect(src.write!('devices/../x/y.json', '{}', 'x')).rejects.toThrow('unsafe path')
    })
})

describe('githubSourceClass', () => {
    it('is official only for Remappr/boards at a version tag', () => {
        expect(githubSourceClass('Remappr/boards', 'v0.1.0')).toBe('official')
        expect(githubSourceClass('Remappr/boards', 'main')).toBe('private')
        expect(githubSourceClass('acme/boards', 'v0.1.0')).toBe('private')
    })
})
