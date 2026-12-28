// Pattern check: Facade (Tier 1) — extended — buildDeviceConfigApi backs the
// `service.device` facade the way buildNodesApi backs `service.nodes`: the
// config verbs over plain universal frames, with the device document compiled
// and decoded by compilers/remappr/device.ts.
//
// The config of a device that is not a keyboard: the dongle's TBL_DONGLE, the
// mouse's TBL_MOUSE, TBL_RADIO (firmware docs/device-config-plan.md) and
// TBL_SENSOR (sensor-settings plan §4). These
// devices hold no §19 session: whoever has the device on USB configures it, so
// every verb is plaintext. They are always universal frames, which both the
// dongle (it drops legacy frames) and the mouse answer, at target 0 for the
// device itself or at a node's short-id through the dongle.
import type { ConfigDevice } from '../../config/device'
import { DeviceConfigSchema } from '../../config/device'
import {
    buildRemapprDeviceBlob,
    decodeRemapprDeviceBlob,
} from '../../config/compilers/remappr/device'
import { DecodeCode } from '../../config/compilers/remappr/decode'
import { ProtocolError } from '../../errors'
import type { SensorInfo } from '../../devices/types'
import type { ConfigKeymap } from '../../config'
import type { DeviceConfigApi, DeviceConfigSnapshot } from '../../service'
import {
    compileNodeKeymap,
    keymapCarryRefusal,
    mergeNodeBlob,
    type NodeCompileOpts,
    type NodeKeymapRead,
    readNodeKeymap,
    refuseDirectCombos,
} from './nodeKeymap'

import { readConfigBlob } from './configRead'
import type { AxesLayout } from './axesLayout'
import {
    BLOB_ALIGN,
    Cmd,
    type DeviceInfo,
    Namespace,
    parseDeviceInfo,
    Status,
    statusName,
    UCH_LEN,
} from './protocol'
import {
    isLinkDrop,
    once,
    repeatable,
    type RemapprRpc,
    type UniversalReply,
} from './rpc'

type DevicePersonality = ConfigDevice['personality']

/** One universal request report: 64 − 0xE2 tag − UCH − 4-byte inner header
 *  leaves 51 bytes of arg, floored to the flash write block (the store writes
 *  each chunk straight to flash). */
const WRITE_ROOM = Math.floor((64 - 1 - UCH_LEN - 4) / BLOB_ALIGN) * BLOB_ALIGN

/** The write chunk: the device's max_unsealed_chunk (GET_LIMITS) when it
 *  reported one, never more than one request frame holds, floored to the
 *  flash block. */
function writeChunk(maxUnsealedChunk?: number): number {
    if (!maxUnsealedChunk || maxUnsealedChunk <= 0) return WRITE_ROOM
    const floored = Math.floor(Math.min(maxUnsealedChunk, WRITE_ROOM) / BLOB_ALIGN) * BLOB_ALIGN
    return Math.max(floored, BLOB_ALIGN)
}

/** Tries at a push to a node behind the dongle. The link can lose a request
 *  or the reply to it (a chunk then may or may not be staged, a COMMIT may or
 *  may not have landed), so a relayed push starts over from BEGIN, which drops
 *  whatever was staged. Bench: ~0.5 % of relayed calls lost on a noisy 2.4 GHz
 *  channel set, in bursts. */
const RELAY_PUSH_ATTEMPTS = 3

/** Pause before a relayed push starts over, so a burst of loss can pass. */
const RELAY_PUSH_BACKOFF_MS = 250

const delay = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms))

/** What a config verb gets back when the relay lost its reply: the dongle's
 *  own answer for a node that did not reply, which says nothing of whether
 *  the node acted. */
const LINK_DROPPED: UniversalReply = {
    status: Status.ERR_STATE,
    data: new Uint8Array(),
}

/** One config verb, sent once. */
type ConfigCall = (cmd: number, arg?: Uint8Array) => Promise<UniversalReply>

/** The step of a push the device refused, and how. */
interface Refusal {
    step: string
    status: number
}

/** The config verbs for the device itself (`node` 0) or a node behind the
 *  dongle; on the relay a reply that never came reads as LINK_DROPPED. */
function configCall(rpc: RemapprRpc, node: number): ConfigCall {
    return async (cmd, arg) => {
        try {
            return await rpc.callUniversalPlain(Namespace.COMMON, cmd, arg, once(node))
        } catch (e) {
            if (!node || !isLinkDrop(e)) throw e
            return LINK_DROPPED
        }
    }
}

/** One try at a push: BEGIN, every chunk, VALIDATE, COMMIT. The step the
 *  device refused, or null once the blob is active. */
async function pushOnce(
    call: ConfigCall,
    blob: Uint8Array,
    chunkLen: number,
): Promise<Refusal | null> {
    const begin = await call(Cmd.WRITE_CONFIG_BEGIN)
    if (begin.status !== Status.OK)
        return { step: 'WRITE_CONFIG_BEGIN', status: begin.status }
    for (let off = 0; off < blob.length; off += chunkLen) {
        const chunk = await call(
            Cmd.WRITE_CONFIG_CHUNK,
            blob.subarray(off, Math.min(off + chunkLen, blob.length)),
        )
        if (chunk.status !== Status.OK)
            return { step: 'WRITE_CONFIG_CHUNK', status: chunk.status }
    }
    const validate = await call(Cmd.VALIDATE_CONFIG)
    if (validate.status !== Status.OK)
        return { step: 'VALIDATE_CONFIG', status: validate.status }
    const commit = await call(Cmd.COMMIT_CONFIG)
    if (commit.status === Status.OK) return null
    return { step: 'COMMIT_CONFIG', status: commit.status }
}

/** The error a refused push ends in. A config the device found invalid is
 *  rolled back first, so nothing stays staged. `foreign`: the config is for
 *  another node personality than the device's. */
async function refusalError(
    call: ConfigCall,
    refused: Refusal,
    foreign?: string,
): Promise<ProtocolError> {
    const status = statusName(refused.status)
    if (refused.step !== 'VALIDATE_CONFIG')
        return new ProtocolError(`${refused.step} failed: ${status}`)
    await call(Cmd.ROLLBACK_CONFIG).catch(() => undefined)
    return new ProtocolError(
        foreign
            ? `The device refused this ${foreign} config: it cannot apply everything in it (VALIDATE_CONFIG: ${status})`
            : `The device refused the settings (VALIDATE_CONFIG: ${status})`,
    )
}

export interface DeviceConfigTarget {
    personality: DevicePersonality
    /** GET_LIMITS Feature.ANY_PERSONALITY: the node also takes (and may hold)
     *  another node personality's config. Never a dongle's, nor a dongle a
     *  node's. */
    anyPersonality?: boolean
    /** 0 = the device on this transport; a short-id = a node behind the dongle. */
    targetNode?: number
    /** The document's meta.name (the blob does not carry one). */
    name: string
    /** False for a read-only view: `write` then rejects. */
    writable: boolean
    /** The device's sensors as it describes them (SENSOR namespace), when it
     *  serves them: `write` leaves out a sensor setting the device would
     *  refuse (it validates TBL_SENSOR strictly). */
    sensors?: () => Promise<readonly SensorInfo[]>
    /** Where the device keeps its analog inputs (its AXES parts), when it
     *  has any: a joystick's shaping is then written to and read from those
     *  parts' settings (TBL_PART) rather than TBL_JOYSTICK v1. */
    axes?: () => Promise<AxesLayout | undefined>
    /** GET_LIMITS max_unsealed_chunk: the read and write chunk size. */
    maxUnsealedChunk?: number
}

/** A document with no settings: every field on the device's default. */
export function emptyDeviceConfig(
    personality: DevicePersonality,
    name: string,
): ConfigDevice {
    return { schemaVersion: 1, kind: 'remappr.device', meta: { name }, personality }
}

/** Round `b` up to a multiple of BLOB_ALIGN with zero padding. */
function padToAlign(b: Uint8Array): Uint8Array {
    const n = Math.ceil(b.length / BLOB_ALIGN) * BLOB_ALIGN
    if (n === b.length) return b
    const out = new Uint8Array(n)
    out.set(b)
    return out
}

function issueText(err: {
    issues: { path: PropertyKey[]; message: string }[]
}): string {
    return err.issues
        .map((i) =>
            i.path.length ? `${i.path.map(String).join('.')}: ${i.message}` : i.message,
        )
        .join('; ')
}

/** A device config read with the keymap the same blob holds (an
 *  engine-capable mouse or joystick). */
export type NodeConfigSnapshot = DeviceConfigSnapshot & NodeKeymapRead

/** `service.device` plus the keymap half of the blob. `write` keeps the
 *  keymap (and every table no document models) as read; `writeNode` also
 *  writes a changed keymap, in the same push. */
export interface NodeDeviceConfigApi extends DeviceConfigApi {
    read(): Promise<NodeConfigSnapshot>
    writeNode(
        config: ConfigDevice,
        opts?: NodeCompileOpts & { keymap?: ConfigKeymap },
    ): Promise<number>
}

export const isNodeDeviceConfigApi = (api: DeviceConfigApi | undefined): api is NodeDeviceConfigApi =>
    typeof (api as Partial<NodeDeviceConfigApi> | undefined)?.writeNode === 'function'

/** The `service.device` facade for a dongle, a mouse or a joystick. */
export function buildDeviceConfigApi(
    rpc: RemapprRpc,
    target: DeviceConfigTarget,
): NodeDeviceConfigApi {
    const node = target.targetNode ?? 0
    const call = configCall(rpc, node)
    const takes = (p: DevicePersonality): boolean =>
        p === target.personality ||
        (!!target.anyPersonality && p !== 'dongle' && p !== 'keyboard' && target.personality !== 'dongle')
    /** The blob last read or written and its version: a save carries its
     *  other tables (read again when another writer moved the version). */
    let last: { version: number; blob: Uint8Array } | null = null

    const readBlob = (hasActive: boolean): Promise<Uint8Array> =>
        readConfigBlob(rpc, hasActive, {
            targetNode: node,
            universal: true,
            maxUnsealedChunk: target.maxUnsealedChunk,
        })

    async function deviceInfo(): Promise<DeviceInfo> {
        const r = await rpc.callUniversalPlain(
            Namespace.COMMON,
            Cmd.GET_DEVICE_INFO,
            undefined,
            repeatable(node),
        )
        if (r.status !== Status.OK) {
            throw new ProtocolError(`GET_DEVICE_INFO failed: ${statusName(r.status)}`)
        }
        return parseDeviceInfo(r.data)
    }

    async function read(): Promise<NodeConfigSnapshot> {
        const info = await deviceInfo()
        const blob = await readBlob(info.hasActive)
        last = info.hasActive ? { version: info.configVersion, blob } : null
        if (blob.length === 0) {
            return {
                config: emptyDeviceConfig(target.personality, target.name),
                configVersion: info.hasActive ? info.configVersion : 0,
                stored: false,
            }
        }
        // A joystick's axis shaping sits on its AXES parts, a mouse's settings
        // on its pointer part: the device's part layout places both.
        const sensors =
            target.personality === 'mouse' ? await target.sensors?.() : undefined
        const decoded = decodeRemapprDeviceBlob(blob, {
            axes: await target.axes?.(),
            ...(sensors ? { sensors } : {}),
        })
        // A stored config this client cannot read is refused rather than shown
        // as defaults: saving over it would drop settings nobody saw.
        if (decoded.code !== DecodeCode.OK) {
            throw new ProtocolError(
                `the device's config could not be read (decode code ${decoded.code})`,
            )
        }
        if (!decoded.personality || !takes(decoded.personality)) {
            throw new ProtocolError(
                `the device holds a ${decoded.personality} config, not a ${target.personality} one`,
            )
        }
        const { dongle, mouse, radio, joystick, actionBindings, sensor, power, displays } = decoded
        const keymap = target.personality === 'dongle' ? {} : readNodeKeymap(blob)
        return {
            ...keymap,
            config: {
                ...emptyDeviceConfig(decoded.personality, target.name),
                ...(dongle ? { dongle } : {}),
                ...(mouse ? { mouse } : {}),
                ...(radio ? { radio } : {}),
                ...(joystick ? { joystick } : {}),
                ...(actionBindings ? { actionBindings } : {}),
                ...(sensor ? { sensor } : {}),
                ...(power ? { power } : {}),
                ...(displays ? { displays } : {}),
            },
            configVersion: decoded.configVersion ?? info.configVersion,
            stored: true,
        }
    }

    /** Whether `version` is active: a COMMIT that did not answer OK may still
     *  have landed (through the dongle, its reply lost; or a late first COMMIT
     *  beat a resent one). */
    async function committed(version: number): Promise<boolean> {
        const now = await deviceInfo()
        return now.hasActive && now.configVersion === version
    }

    /** Push `blob` as `version`. Through the dongle, while ERR_STATE comes back
     *  (a lost request or reply) and tries are left, start over from BEGIN. */
    async function push(blob: Uint8Array, version: number, foreign?: string): Promise<void> {
        const attempts = node ? RELAY_PUSH_ATTEMPTS : 1
        for (let attempt = 1; ; attempt++) {
            const refused = await pushOnce(call, blob, writeChunk(target.maxUnsealedChunk))
            if (refused === null) return
            if (refused.step === 'COMMIT_CONFIG' && (await committed(version))) return
            if (refused.status !== Status.ERR_STATE || attempt >= attempts)
                throw await refusalError(call, refused, foreign)
            await delay(RELAY_PUSH_BACKOFF_MS)
        }
    }

    /** The blob on the device now, or undefined when it holds none. */
    async function activeBlob(hasActive: boolean, version: number): Promise<Uint8Array | undefined> {
        if (!hasActive) return undefined
        const blob = last?.version === version ? last.blob : await readBlob(true)
        return blob.length ? blob : undefined
    }

    async function writeNode(
        config: ConfigDevice,
        opts: NodeCompileOpts & { keymap?: ConfigKeymap } = {},
    ): Promise<number> {
        if (!target.writable) {
            throw new ProtocolError(
                'Read-only view: connect the device over USB to change it.',
            )
        }
        const parsed = DeviceConfigSchema.safeParse(config)
        if (!parsed.success) {
            throw new ProtocolError(`Invalid settings: ${issueText(parsed.error)}`)
        }
        const { personality } = parsed.data
        if (!takes(personality)) {
            throw new ProtocolError(
                `a ${personality} config cannot go to a ${target.personality}`,
            )
        }
        // Read the version right before the push: the device refuses a commit
        // that does not move it forward, and another tool may have pushed since.
        const info = await deviceInfo()
        const version = (info.hasActive ? info.configVersion : 0) + 1
        const sensors = parsed.data.sensor ? await target.sensors?.() : undefined
        const axes = parsed.data.joystick ? await target.axes?.() : undefined
        const own = buildRemapprDeviceBlob(parsed.data, {
            configVersion: version,
            sensors,
            axes,
        })
        // The rest of the blob (the keymap, tables nobody models) is kept.
        const original = await activeBlob(info.hasActive, info.configVersion)
        const refusal = !opts.keymap && original ? keymapCarryRefusal(original) : undefined
        if (refusal) throw new ProtocolError(`The settings cannot be saved: ${refusal}`)
        const { keymap: doc, ...compile } = opts
        // The device's own keymap too: a new direct action may land on its combo.
        refuseDirectCombos(doc ?? (original ? readNodeKeymap(original).keymap : undefined), parsed.data)
        const keymap = doc
            ? compileNodeKeymap(doc, {
                  ...compile,
                  configVersion: version,
                  ...(original ? { carryFrom: original } : {}),
              })
            : undefined
        const merged = mergeNodeBlob(own, original, keymap, target.anyPersonality)

        await push(
            padToAlign(merged),
            version,
            personality === target.personality ? undefined : personality,
        )
        last = { version, blob: merged }
        return version
    }

    return {
        personality: target.personality,
        writable: target.writable,
        read,
        write: (config) => writeNode(config),
        writeNode,
    }
}
