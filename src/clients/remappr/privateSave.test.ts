// pattern-check: skip — guarded save over a real RemapprKeyboardService and a
// fake guarded config store that keeps private macro steps the way the firmware
// does (config_preserve.c): read blanks them, PRESERVE_ADD/MAP carry them.
import { describe, expect, it } from 'vitest'

import type { CanonMacro, ConfigKeymap } from '../../config'
import { parseKeymap } from '../../config'
import { buildRemapprBlob } from '../../config/compilers/remappr'
import { BLOB_HEADER_LEN, crc32, MacroOp, TableId } from '../../config/compilers/remappr/blobWriter'
import { decodeRemapprBlob, readBlobFrames } from '../../config/compilers/remappr/decode'

import { Cmd, Feature, Status, type Limits } from './protocol'
import { ConflictError, PreserveCmd, PreserveStatus } from './preserve'
import { blobIndices, expectedRevision, hiddenCalls, privateMaps, viewOf } from './privateSave'
import { RemapprKeyboardService } from './service'

const tap = (key: string) => ({ type: 'tap' as const, key: `key.keyboard_${key.toLowerCase()}` })
const m = (id: string, extra: Partial<CanonMacro> = {}): CanonMacro => ({ id, steps: [tap('A')], ...extra })

describe('privateMaps / hiddenCalls (stable keys -> device indices)', () => {
    const orig = {
        macros: [m('a'), m('p', { steps: [], private: true, _redacted: true, _redactedSteps: 2 }), m('b')],
        keys: ['ka', 'kp', 'kb'],
    }

    it('maps across reorder, delete and create', () => {
        // b moved first, a deleted, new n appended.
        const next = { macros: [m('b'), orig.macros[1]!, m('n')], keys: ['kb', 'kp', 'kn'] }
        const { sources, macroMap } = privateMaps(orig, next)
        expect([...sources]).toEqual([[1, 1]])
        expect(macroMap).toEqual([null, 1, 0])
    })

    it('skips templates in blob indices', () => {
        const t = m('t', { params: 1, steps: [{ type: 'param' } as never] })
        expect(blobIndices([m('a'), t, m('b')])).toEqual([0, null, 1])
    })

    it('refuses a redacted macro with no device origin', () => {
        const next = { macros: [orig.macros[1]!], keys: ['kx'] }
        expect(() => privateMaps(orig, next)).toThrow(/not linked/)
    })

    it('reports hidden calls precisely, and unknown before the read', () => {
        const draft = { macros: orig.macros, keys: orig.keys }
        expect(hiddenCalls(null, orig, draft, 'kb').unknown).toBe(true)
        const calls = new Map([[1, [2]]])
        const b = hiddenCalls(calls, orig, draft, 'kb')
        expect(b.unknown).toBe(false)
        expect(b.usages).toHaveLength(1)
        expect(b.usages[0]).toMatchObject({ site: 'macroCall', effect: 'removed', owner: { id: 'kp' } })
        expect(hiddenCalls(calls, orig, draft, 'ka').usages).toEqual([])
        // A macro created after the read has no device index: nothing hides a call to it.
        expect(hiddenCalls(null, orig, draft, 'knew')).toEqual({ usages: [], unknown: false })
    })
})

/* ── service over a guarded fake ────────────────────────────────────────── */

const LIMITS: Limits = {
    maxUnsealedChunk: 48,
    maxSealedChunk: 16,
    transportFrameCap: 64,
    blobAlign: 16,
    maxConfigBytes: 4096,
    maxOutstandingRequests: 1,
    supportsFragmentation: true,
    featureBitmask: Feature.MACRO_CALL,
    families: null,
}

// Device truth: a (tap), p (private: tap X, call b), b (tap).
const REAL = parseKeymap(`{
    "version": 2, "kind": "remappr.keymap",
    "meta": { "name": "Priv" },
    "keyboard": { "id": "pv", "name": "Priv", "keys": [{"x":0,"y":0},{"x":1,"y":0}] },
    "layers": [{ "name": "base", "keys": ["A", "B"] }],
    "macros": [
        { "id": "a", "steps": [{ "type": "tap", "key": "key.keyboard_a" }] },
        { "id": "p", "private": true, "steps": [
            { "type": "tap", "key": "key.keyboard_x" }, { "type": "call", "macro": "b" } ] },
        { "id": "b", "steps": [{ "type": "tap", "key": "key.keyboard_b" }] }
    ]
}`)

interface Region { off: number; len: number }

/** Private macro step regions of TBL_MACRO v2, by macro index. */
function privateRegions(blob: Uint8Array): Map<number, Region> {
    const out = new Map<number, Region>()
    const t = (readBlobFrames(blob) as { frames: { id: number; start: number; end: number }[] }).frames.find(
        (f) => f.id === TableId.Macro,
    )!
    const dv = new DataView(blob.buffer, blob.byteOffset)
    let p = t.start + 2
    for (let i = 0; i < dv.getUint16(t.start, true); i++) {
        const len = dv.getUint16(p, true) * 4
        if (blob[p + 2]! & 1) out.set(i, { off: p + 4, len })
        p += 4 + len
    }
    return out
}

class GuardedDevice {
    real: Uint8Array
    staged: number[] | null = null
    entries: { source: number; dstOff: number; len: number }[] = []
    map: (number | null)[] = []
    base: { version: number; viewCrc: number } | null = null
    readonly log: number[] = []
    /** After a commit, report a revision other than the committed one. */
    lie = false
    private commits = 0
    readonly rpc

    constructor(real: Uint8Array) {
        this.real = real
        const call = async (cmd: number, arg: Uint8Array = new Uint8Array()) => this.handle(cmd, arg)
        this.rpc = {
            callPlain: call,
            callWrite: call,
            onClosed: () => () => undefined,
            subscribeInput: () => () => undefined,
            close: async () => undefined,
        } as never
    }

    revision() {
        return expectedRevision(this.real)
    }

    private handle(cmd: number, arg: Uint8Array): { status: number; data: Uint8Array } {
        this.log.push(cmd)
        const ok = (data = new Uint8Array()) => ({ status: Status.OK, data })
        const err = (status: number) => ({ status, data: new Uint8Array() })
        const dv = new DataView(arg.buffer, arg.byteOffset, arg.byteLength)
        switch (cmd) {
            case PreserveCmd.GET_CONFIG_REVISION: {
                const r = this.revision()
                const d = new Uint8Array(14)
                const o = new DataView(d.buffer)
                d[0] = 1
                d[1] = 1 | 2 | 4
                o.setUint32(2, r.version, true)
                o.setUint32(6, this.lie && this.commits > 0 ? r.viewCrc ^ 1 : r.viewCrc, true)
                o.setUint32(10, this.real.length, true)
                return ok(d)
            }
            case PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED: {
                const r = this.revision()
                if (dv.getUint32(0, true) !== r.version || dv.getUint32(4, true) !== r.viewCrc)
                    return err(PreserveStatus.ERR_CONFLICT)
                this.staged = []
                this.entries = []
                this.map = []
                return ok()
            }
            case PreserveCmd.PRESERVE_ADD:
                this.entries.push({ source: dv.getUint16(2, true), dstOff: dv.getUint32(4, true), len: dv.getUint16(8, true) })
                return ok()
            case PreserveCmd.PRESERVE_MAP: {
                const start = dv.getUint16(0, true)
                for (let i = 0; 2 + 2 * i < arg.length; i++) {
                    const v = dv.getUint16(2 + 2 * i, true)
                    this.map[start + i] = v === 0xffff ? null : v
                }
                return ok()
            }
            case PreserveCmd.GET_PRIVATE_CALLS: {
                const r = privateRegions(this.real).get(dv.getUint16(0, true))
                if (!r) return err(Status.ERR_ARG)
                const calls = new Set<number>()
                for (let p = r.off; p < r.off + r.len; p += 4)
                    if (this.real[p] === MacroOp.Call) calls.add(this.real[p + 2]! | (this.real[p + 3]! << 8))
                const list = [...calls].sort((x, y) => x - y)
                return ok(Uint8Array.from([list.length, ...list.flatMap((c) => [c & 0xff, c >> 8])]))
            }
            case Cmd.WRITE_CONFIG_CHUNK:
                this.staged!.push(...arg)
                return ok()
            case Cmd.VALIDATE_CONFIG:
                return ok()
            case Cmd.ROLLBACK_CONFIG:
                this.staged = null
                return ok()
            case Cmd.COMMIT_CONFIG: {
                const next = Uint8Array.from(this.staged!)
                const src = privateRegions(this.real)
                for (const e of this.entries) {
                    const from = src.get(e.source)!
                    next.set(this.real.subarray(from.off, from.off + from.len), e.dstOff)
                    for (let p = e.dstOff; p < e.dstOff + e.len; p += 4) {
                        if (next[p] !== MacroOp.Call) continue
                        const to = this.map[next[p + 2]! | (next[p + 3]! << 8)]
                        if (to === null) next.set([MacroOp.Wait, 0, 0, 0], p)
                        else if (to !== undefined) next.set([to & 0xff, to >> 8], p + 2)
                    }
                }
                const bodyLen = new DataView(next.buffer).getUint32(12, true)
                new DataView(next.buffer).setUint32(16, crc32(next.subarray(BLOB_HEADER_LEN, BLOB_HEADER_LEN + bodyLen)), true)
                this.real = next
                this.staged = null
                this.commits++
                return ok()
            }
            default:
                return err(Status.ERR_CMD)
        }
    }
}

function connect() {
    const dev = new GuardedDevice(buildRemapprBlob(REAL, { configVersion: 5 }).blob)
    const view = viewOf(dev.real)
    const config = decodeRemapprBlob(view).config as ConfigKeymap
    if (!config) throw new Error('view did not decode')
    const svc = new RemapprKeyboardService({
        rpc: dev.rpc,
        deviceInfo: { name: 'Priv', firmware: 'remappr' },
        config,
        configVersion: 5,
        layouts: [],
        activeLayoutId: 0,
        maxLayers: 8,
        limits: LIMITS,
        deviceBlob: view,
    })
    return { dev, svc, ed: svc.behaviorEditing }
}

/** Steps of the device's real macro #i (op, arg) pairs. */
function realSteps(blob: Uint8Array, i: number): [number, number][] {
    const r = privateRegions(blob).get(i)!
    const out: [number, number][] = []
    for (let p = r.off; p < r.off + r.len; p += 4) out.push([blob[p]!, blob[p + 2]! | (blob[p + 3]! << 8)])
    return out
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('guarded save (plan v3 §5 private data)', () => {
    it('decodes the view as a redacted macro with its device step count', () => {
        const { ed } = connect()
        const p = ed.list('macros')[1]!
        expect(p.value).toMatchObject({ _redacted: true, _redactedSteps: 2 })
        expect(p.editable).toBe(false)
    })

    it('previews a hidden private call precisely once the device answers', async () => {
        const { ed } = connect()
        const [a, , b] = ed.list('macros')
        let changes = 0
        ed.onChange(() => changes++)
        expect(ed.previewDelete(b!.ref)).toMatchObject({ concealed: true, allowed: false })
        await settle()
        expect(changes).toBeGreaterThan(0)
        const pb = ed.previewDelete(b!.ref)
        expect(pb).toMatchObject({ concealed: false, allowed: true })
        expect(pb.affected.map((u) => u.description).join()).toMatch(/hidden call in private macro "p"/)
        expect(ed.get(b!.ref)?.usageCount).toBe(1)
        expect(ed.previewDelete(a!.ref)).toMatchObject({ concealed: false, allowed: true, affected: [] })
    })

    it('keeps the hidden steps and renumbers their calls across reorder and delete', async () => {
        const { dev, svc, ed } = connect()
        const tapX = realSteps(dev.real, 1)[0]
        const [a, , b] = ed.list('macros')
        ed.move(b!.ref, 0)
        await settle()
        ed.applyDelete(ed.previewDelete(a!.ref))
        await svc.commit()
        // New order: b (0), p (1). p still taps X and now calls b at index 0.
        const steps = realSteps(dev.real, 1)
        expect(steps).toHaveLength(2)
        expect(steps[1]).toEqual([MacroOp.Call, 0])
        expect(steps[0]).toEqual(tapX)
        expect(tapX).not.toEqual([0, 0])
        expect(svc.hasPendingChanges()).toBe(false)
        // The confirmed revision is the next base: a second save goes through.
        ed.create('macros', { id: 'n', steps: [tap('C')] })
        await svc.commit()
        expect(realSteps(dev.real, 1)[1]).toEqual([MacroOp.Call, 0])
    })

    it('turns a hidden call to a deleted macro into a no-op', async () => {
        const { dev, svc, ed } = connect()
        const b = ed.list('macros')[2]!
        ed.previewDelete(b.ref)
        await settle()
        ed.applyDelete(ed.previewDelete(b.ref))
        await svc.commit()
        expect(realSteps(dev.real, 1)[1]).toEqual([MacroOp.Wait, 0])
    })

    it('refuses a stale save and keeps the draft', async () => {
        const { dev, svc, ed } = connect()
        ed.create('macros', { id: 'n', steps: [tap('C')] })
        // Someone else commits first.
        dev.real = buildRemapprBlob(REAL, { configVersion: 6 }).blob
        await expect(svc.commit()).rejects.toBeInstanceOf(ConflictError)
        expect(dev.log).not.toContain(PreserveCmd.WRITE_CONFIG_BEGIN_GUARDED)
        expect(svc.hasPendingChanges()).toBe(true)
        expect(ed.list('macros').map((e) => e.label)).toContain('n')
    })

    it('reports an unconfirmed commit and refuses the next save until reconnect', async () => {
        const { dev, svc, ed } = connect()
        ed.create('macros', { id: 'n', steps: [tap('C')] })
        dev.lie = true
        await expect(svc.commit()).rejects.toThrow(/did not confirm/)
        ed.create('macros', { id: 'n2', steps: [tap('D')] })
        await expect(svc.commit()).rejects.toThrow(/Reconnect/)
    })

    it('falls back to the legacy refusal on firmware without guarded writes', async () => {
        const { dev, svc, ed } = connect()
        const handle = (dev as unknown as { handle: (c: number, a: Uint8Array) => unknown }).handle.bind(dev)
        ;(dev as unknown as { handle: unknown }).handle = (c: number, a: Uint8Array) =>
            c === PreserveCmd.GET_CONFIG_REVISION ? { status: Status.ERR_CMD, data: new Uint8Array() } : handle(c, a)
        ed.create('macros', { id: 'n', steps: [tap('C')] })
        await expect(svc.commit()).rejects.toThrow(/private/)
        expect(dev.log).not.toContain(Cmd.WRITE_CONFIG_CHUNK)
    })
    it('a macro deleted while a save runs keeps the hidden steps linked in the next one', async () => {
        const { dev, svc, ed } = connect()
        const tapX = realSteps(dev.real, 1)[0]
        const [a, , b] = ed.list('macros')
        ed.move(b!.ref, 0)
        await settle()
        const inner = dev as unknown as { handle: (c: number, x: Uint8Array) => unknown }
        const handle = inner.handle.bind(dev)
        inner.handle = (c, x) => {
            if (c === Cmd.COMMIT_CONFIG && ed.list('macros').length === 3) ed.applyDelete(ed.previewDelete(a!.ref))
            return handle(c, x)
        }
        await svc.commit() // b, a, p
        expect(realSteps(dev.real, 2)).toEqual([tapX, [MacroOp.Call, 0]])
        expect(svc.hasPendingChanges()).toBe(true)
        await svc.commit() // b, p
        expect(realSteps(dev.real, 1)).toEqual([tapX, [MacroOp.Call, 0]])
    })

    it('a new cluster key keeps the edits staged before and while it is written', async () => {
        const { dev, svc, ed } = connect()
        const info = new Uint8Array(17)
        info[16] = 0x20 | 0x40 // the app makes the key; this node is the coordinator
        Object.assign(dev.rpc, { callUniversalPlain: async () => ({ status: Status.OK, data: info }) })
        const inner = dev as unknown as { handle: (c: number, x: Uint8Array) => unknown }
        const handle = inner.handle.bind(dev)
        inner.handle = (c, x) => {
            if (c === Cmd.COMMIT_CONFIG) ed.create('macros', { id: 'n2', steps: [tap('D')] })
            return handle(c, x)
        }
        ed.create('macros', { id: 'n1', steps: [tap('C')] })
        await svc.rotateClusterKey()
        expect(dev.revision().version).toBe(6)
        expect(decodeRemapprBlob(viewOf(dev.real)).config!.macros).toHaveLength(3)
        expect(svc.hasPendingChanges()).toBe(true)
        expect(ed.list('macros').map((m) => m.label).slice(3)).toEqual(['n1', 'n2'])
    })
})
