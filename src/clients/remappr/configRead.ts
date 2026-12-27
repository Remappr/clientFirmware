// pattern-check: skip — extracted read→decode→geometry pipeline shared by the
// direct adapter.connect path and the relayed node-view path. No GoF abstraction:
// it's the same linear protocol read, parameterized by `targetNode` (0 = the
// unchanged direct probe; ≠0 rides the §6.2 COMMON relay to a behind-dongle node).
import type { ConfigKeymap } from '../../config'
import { BLOB_HEADER_LEN, BLOB_MAGIC } from '../../config/compilers/remappr/blobWriter'
import {
    decodeCodeLabel,
    decodeRemapprBlob,
    DecodeCode,
} from '../../config/compilers/remappr/decode'
import { ProtocolError } from '../../errors'
import type { PhysicalLayout } from '../../types'

import type { NodeBlocks } from '../../config/positions'
import type { AxesLayout } from './axesLayout'
import { compositeFunctions, type DiscoveryResult } from './discovery'
import { fetchPhysicalLayouts } from './geometry'
import { type InputLayout, nodeBlocks, readInputLayout, withInputLayout } from './inputLayout'
import { axesOf } from './joystick'
import {
    buildReadChunkArg,
    Cmd,
    Namespace,
    Status,
    statusName,
} from './protocol'
import { type RemapprRpc, RELAY_READ_RETRIES } from './rpc'
import { servesSensor } from './sensor'

// Direct legacy frame: 64 − 6-byte response header = 58 blob bytes per reply.
// A universal reply adds a 0xE2 tag + 8-byte UCH, so it only fits
// 64 − 1 − 8 − 6 = 49 bytes before it FRAGments. The dongle does forward a FRAG
// chain, but over the radio one lost fragment costs the whole chunk again, so
// the universal path asks for the device's max_unsealed_chunk (GET_LIMITS; 48
// on every firmware so far) and each reply stays one frame, as control_cli
// `pull` does. The device caps to the blob length and the loop advances by what
// it returns.
const READ_CHUNK_WANT_DIRECT = 58
/** The universal read chunk without GET_LIMITS (the firmware's
 *  max_unsealed_chunk), and the most one unfragmented reply carries. */
export const UNIVERSAL_CHUNK_DEFAULT = 48
const UNIVERSAL_CHUNK_ONE_FRAME = 64 - 1 - 8 - 6

/** The universal chunk to use: the device's max_unsealed_chunk when it
 *  reported one, never more than one unfragmented frame holds. */
export function universalChunk(maxUnsealedChunk?: number): number {
    if (!maxUnsealedChunk || maxUnsealedChunk <= 0) return UNIVERSAL_CHUNK_DEFAULT
    return Math.min(maxUnsealedChunk, UNIVERSAL_CHUNK_ONE_FRAME)
}

/**
 * Read the full active blob over the plaintext READ_CONFIG_CHUNK loop. With
 * `targetNode` unset (or 0) it uses the direct legacy frame; with a node short-id
 * the verb rides the universal COMMON relay (legacy verbs keep their number under
 * COMMON, §6.2) so the same loop reads a behind-dongle node. `universal` sends
 * universal frames to the device itself as well (a dongle drops legacy ones);
 * chunks then stay as small as the relay's so every reply is one frame.
 */
// pattern-check: skip — one optional flag on the existing read loop
export async function readConfigBlob(
    rpc: RemapprRpc,
    hasActive: boolean,
    opts: { targetNode?: number; universal?: boolean; maxUnsealedChunk?: number } = {},
): Promise<Uint8Array> {
    if (!hasActive) return new Uint8Array()
    const target = opts.targetNode ?? 0
    const legacy = target === 0 && !opts.universal
    const chunks: Uint8Array[] = []
    let offset = 0
    let total = 0
    const want = legacy ? READ_CHUNK_WANT_DIRECT : universalChunk(opts.maxUnsealedChunk)
    for (let guard = 0; ; guard++) {
        if (guard >= MAX_READ_CHUNKS) {
            throw new ProtocolError(
                `READ_CONFIG_CHUNK did not reach the end of the config after ${offset} bytes`,
            )
        }
        const arg = buildReadChunkArg(offset, want)
        const r = legacy
            ? await rpc.callPlain(Cmd.READ_CONFIG_CHUNK, arg)
            : await rpc.callUniversalPlain(
                  Namespace.COMMON,
                  Cmd.READ_CONFIG_CHUNK,
                  arg,
                  target === 0
                      ? undefined
                      : { targetNode: target, retries: RELAY_READ_RETRIES },
              )
        // Only OK with no bytes is the end of the blob. An error status is a
        // failed read, never EOF: a truncated blob decodes to nothing, and the
        // editor would then offer to save a blank keymap over the real one.
        if (r.status !== Status.OK) {
            throw new ProtocolError(
                `READ_CONFIG_CHUNK at offset ${offset} failed: ${statusName(r.status)}`,
            )
        }
        if (r.data.length === 0) break // EOF
        chunks.push(r.data)
        offset += r.data.length
        total += r.data.length
    }
    const out = new Uint8Array(total)
    let off = 0
    for (const c of chunks) {
        out.set(c, off)
        off += c.length
    }
    checkReadLength(out)
    return out
}

// One chunk per request, so this bounds the read at well over any config size.
const MAX_READ_CHUNKS = 8192

/** A read that ended before the length its RMBC header declares was cut short.
 *  A blob that is not RMBC at all is left for the decoder to refuse. */
function checkReadLength(blob: Uint8Array): void {
    if (blob.length < BLOB_HEADER_LEN) {
        throw new ProtocolError(
            `the device reports a config but the read returned only ${blob.length} bytes`,
        )
    }
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
    if (dv.getUint32(0, true) !== BLOB_MAGIC) return
    const declared = BLOB_HEADER_LEN + dv.getUint32(12, true)
    if (blob.length < declared) {
        throw new ProtocolError(
            `the config read stopped at ${blob.length} of ${declared} bytes`,
        )
    }
}

/** A minimal single-layer config for a device/node with no active blob. */
export function defaultConfig(keyCount: number): ConfigKeymap {
    return {
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name: 'Remappr', target: null },
        keyboard: { id: 'remappr', name: 'Remappr', keys: [] },
        layers: [
            {
                name: 'Base',
                bindings: Array.from({ length: Math.max(1, keyCount) }, () => ({
                    type: 'transparent' as const,
                })),
            },
        ],
    }
}

/** `config` grown to the device's `count` positions with transparent bindings
 *  (what a position past its keymap does anyway), so each one can be bound: a
 *  keymap saved before the board had a trackball stops short of its buttons. */
function withPositions(config: ConfigKeymap, count: number): ConfigKeymap {
    const have = config.keyboard.keys.length
    if (have >= count) return config
    const fill = <T>(list: readonly T[], make: (i: number) => T): T[] => [
        ...list,
        ...Array.from({ length: count - list.length }, (_, i) => make(list.length + i)),
    ]
    return {
        ...config,
        keyboard: {
            ...config.keyboard,
            keys: fill(config.keyboard.keys, (x) => ({ x, y: 0, w: 1, h: 1, r: 0 })),
        },
        layers: config.layers.map((l) => ({
            ...l,
            bindings: fill(l.bindings, () => ({ type: 'transparent' as const })),
        })),
    }
}

// pattern-check: skip — config literal helper beside defaultConfig
/** An empty keymap for a device with no keys (dongle, mouse): its config is a
 *  device document (`service.device`), and the renderer lands on the node roster
 *  or the mouse page rather than the editor. */
export function makeKeylessConfig(name: string): ConfigKeymap {
    const id = name.toLowerCase().replace(/\s+/g, '-')
    return {
        schemaVersion: 1,
        kind: 'remappr.keymap',
        meta: { name, target: null },
        keyboard: { id, name, keys: [] },
        layers: [],
    }
}

export interface LoadedConfig {
    config: ConfigKeymap
    configVersion: number
    layouts: PhysicalLayout[]
    activeLayoutId: number
    /** Where a pointer's and a gamepad's buttons start in the config's keys
     *  (a keyboard that has either); a save compiles with the same. */
    blocks?: NodeBlocks
    /** Where the device keeps its analog inputs, when it has a gamepad. */
    axes?: AxesLayout
    /** The input layout as read, where the device serves one. */
    inputs?: InputLayout
    maxLayers: number
    /** Set when the device holds a config this client could not decode. The
     *  `config` is then a placeholder, so saving it would overwrite the real
     *  one: the service built from it must be read-only. */
    unreadable?: string
    /** The blob as read, when it decoded: commit carries the tables the config
     *  does not model from it, so a save does not drop them. */
    deviceBlob?: Uint8Array
}

/**
 * Assemble the editor's keyboard model from a connected (or relayed) device:
 * read the active blob → decode to the canonical config (or a default) → fetch
 * real/synthetic geometry. `opts.targetNode` (default 0) selects the direct
 * endpoint or a behind-dongle node; every read uses the matching path.
 */
export async function loadDeviceConfig(
    rpc: RemapprRpc,
    discovery: DiscoveryResult,
    opts: { targetNode?: number } = {},
): Promise<LoadedConfig> {
    const target = opts.targetNode ?? 0
    const blob = await readConfigBlob(rpc, discovery.deviceInfo.hasActive, {
        targetNode: target,
        maxUnsealedChunk: discovery.limits?.maxUnsealedChunk,
    })
    const first = blob.length > 0 ? decodeRemapprBlob(blob) : undefined
    let read = first?.code === DecodeCode.OK ? first : undefined
    let unreadable =
        first && !read?.config
            ? `The keymap on this device could not be read (${decodeCodeLabel(first.code)}), ` +
              'so it is shown read-only: saving would overwrite it.'
            : undefined

    const geometry = await fetchPhysicalLayouts(rpc, {
        protoMax: discovery.protoMax,
        fallbackKeyCount: read?.config?.layers[0]?.bindings.length ?? 0,
        targetNode: target,
    })
    const keyCount = geometry.layouts[0]?.keys.length ?? 0

    // Knobs and parts (a screen, a fader) the device declares beside its keys.
    const inputs = await readInputLayout(
        rpc,
        discovery.personality?.namespaces,
        target,
    )
    const functions = compositeFunctions(discovery)
    const blocks = nodeBlocks(inputs, functions ?? [], keyCount)
    const layouts = geometry.layouts.map((l) => withInputLayout(l, inputs, blocks))

    // A pointer's and a gamepad's settings read right only with what the device
    // says about itself. In a cluster keymap (more keys than its own) the
    // positions are the cluster's: its button actions stay `actionBindings`.
    let axes: AxesLayout | undefined
    const own = (read?.config?.keyboard.keys.length ?? 0) <= keyCount ? blocks : {}
    if (read?.config && functions) {
        if (functions.includes('gamepad') && servesSensor(discovery)) {
            try {
                axes = await axesOf(rpc, target)()
            } catch {
                // Guessing which stick a stored setting is for could move it.
                if (read.config.node?.joystick?.axes)
                    unreadable =
                        'The stick settings on this device could not be read, so it is shown read-only: ' +
                        'saving could change them. Reconnect it to try again.'
            }
        }
        read = decodeRemapprBlob(blob, { functions, blocks: own, ...(axes ? { axes } : {}) })
    }
    const config = read?.config ? withPositions(read.config, keyCount) : defaultConfig(keyCount)
    const configVersion = read?.configVersion ?? discovery.deviceInfo.configVersion

    // The device's own capacity (GET_KEYMAP_BOUNDS); the old guesses only for
    // a device that did not answer it.
    const maxLayers =
        geometry.maxLayers ??
        (discovery.personality
            ? Math.max(config.layers.length, 16)
            : Math.max(config.layers.length, 8))

    return {
        config,
        configVersion,
        layouts,
        activeLayoutId: geometry.activeLayoutId,
        ...(inputs ? { inputs } : {}),
        maxLayers,
        ...(unreadable ? { unreadable } : {}),
        ...(read ? { deviceBlob: blob } : {}),
        ...(functions ? { blocks: own } : {}),
        ...(axes ? { axes } : {}),
    }
}
