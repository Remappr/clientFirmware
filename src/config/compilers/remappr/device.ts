// pattern-check: skip pure encode/decode functions over the existing BlobBuilder
//
// Device config document (config/device.ts) <-> RMBC blob. A device blob holds
// TBL_PERSONALITY (which device it is for) and that device's own tables; no
// keymap tables. The firmware refuses a blob whose personality is not its own,
// so the personality is always emitted. The dongle reads TBL_DONGLE (id 25);
// the mouse reads TBL_MOUSE (id 8), its button actions from TBL_ACTION_BINDING
// (id 17), TBL_RADIO (id 26) and its sensor's TBL_SENSOR (id 29); the joystick reads TBL_JOYSTICK (id 28) and
// its button actions from TBL_ACTION_BINDING. Mouse and joystick both read
// TBL_POWER (id 30). Byte layout mirrors
// firmware include/remappr/config_blob.h, lib/config_blob/decode_dongle.c and
// include/remappr/radio_settings.h.
import type { AxesLayout } from '../../../clients/remappr/axesLayout'
import type { SensorInfo } from '../../../devices/types'
import type { ConfigDevice, ConfigDeviceSensor, DongleSettings } from '../../device'
import type {
    ConfigDisplay,
    ConfigJoystick,
    ConfigMouse,
    ConfigPowerSettings,
    ConfigRadioSettings,
    ConfigUpdateSettings,
} from '../../types'
import {
    type ActionBindingRecord,
    BLOB_READER_VERSION,
    BlobBuilder,
    DONGLE_FLAG_NKRO,
    DONGLE_TBL_LEN,
    DongleSet,
    Personality,
    POWER_TBL_LEN,
    RADIO_TBL_LEN_V1,
    type SensorTableEntry,
    TableId,
    UPDATE_TBL_LEN,
} from './blobWriter'
import {
    ByteReader,
    FrameOverrun,
    DecodeCode,
    type DecodeCodeValue,
    lowerSemanticAction,
    raiseSemanticAction,
    readActionRecords,
    readBlobFrames,
    type TableFrame,
} from './decode'
import {
    MOUSE_ACTION_POSITIONS,
    mouseActionRecords,
    mouseRecord,
    readMouseActions,
    readMouseTable,
} from './mouse'
import { powerRecord, readPower } from './power'
import { readUpdate, updateRecord } from './update'
import {
    displaySettingEntries,
    encodeDisplays,
    readDisplayTable,
    withDisplaySettings,
} from './display'
import { radioRecord, readRadio } from './radio'
import {
    deviceSensorEntries,
    mergePartEntries,
    readPartEntries,
    readSensorTable,
} from './sensor'
import {
    JOYSTICK_ACTION_POSITIONS,
    joystickActionRecords,
    joystickTables,
    readJoystickActions,
    readJoystickTable,
    withAxisParts,
} from './joystick'

type DevicePersonality = ConfigDevice['personality']

/** The TBL_ACTION_BINDING records of a mouse or joystick document. */
function actionRecords(config: ConfigDevice): ActionBindingRecord[] {
    return [
        ...(config.mouse ? mouseActionRecords(config.mouse) : []),
        ...(config.joystick ? joystickActionRecords(config.joystick) : []),
        ...(config.actionBindings ?? []).map((b) => ({ position: b.position, ...lowerSemanticAction(b.action) })),
    ].sort((a, b) => a.position - b.position)
}

/** The stored actions `buttonActions` has no word for (a media key, a key
 *  press): kept in the document, or a save would drop them.
 *  shortcut: an action kind newer than this client is still left out, add it to
 *  CanonSemanticAction when the firmware gets one. */
function otherActions(
    bytes: Uint8Array,
    t: TableFrame,
    buttonActions: readonly (object | null)[] | undefined,
): Pick<ConfigDevice, 'actionBindings'> {
    const actionBindings = readActionRecords(bytes, t)
        .filter((r) => !buttonActions?.[r.position])
        .map((r) => ({ kind: r.kind, position: r.position, action: raiseSemanticAction(r.kind, r.code, r.arg0, r.arg1) }))
        .filter((b) => lowerSemanticAction(b.action).kind === b.kind)
        .map(({ position, action }) => ({ position, action }))
    return actionBindings.length ? { actionBindings } : {}
}

function dongleSetBits(d: DongleSettings): number {
    const fields: [unknown, number][] = [
        [d.nkro, DongleSet.nkro],
        [d.pairWindowMs, DongleSet.pairWindow],
        [d.pairDoneReplayMs, DongleSet.pairDoneReplay],
        [d.failsafeMs, DongleSet.failsafe],
        [d.rosterLiveMs, DongleSet.rosterLive],
        [d.hidSubmitTimeoutMs, DongleSet.hidSubmit],
    ]
    return fields.reduce((set, [v, bit]) => (v === undefined ? set : set | bit), 0)
}

export function addDongle(builder: BlobBuilder, d: DongleSettings): void {
    builder.dongleTable({
        set: dongleSetBits(d),
        nkro: d.nkro ?? false,
        hidSubmitTimeoutMs: d.hidSubmitTimeoutMs ?? 0,
        pairWindowMs: d.pairWindowMs ?? 0,
        pairDoneReplayMs: d.pairDoneReplayMs ?? 0,
        failsafeMs: d.failsafeMs ?? 0,
        rosterLiveMs: d.rosterLiveMs ?? 0,
    })
}

/** Adds the joystick's tables; resolves to its TBL_PART entries (the
 *  inputs' shaping, for firmware with AXES parts). */
function addJoystick(
    builder: BlobBuilder,
    j: ConfigJoystick,
    axes: AxesLayout | undefined,
): SensorTableEntry[] {
    const { table, parts } = joystickTables(j, axes)
    if (table) builder.joystickTable(table)
    return parts
}


/** A device document's displays -> TBL_DISPLAY payload. The schema checks
 *  the shapes; what it cannot (an unknown value, bad image data, more than a
 *  device holds) is thrown, so a write never drops a display silently. */
function displayPayload(displays: readonly ConfigDisplay[]): Uint8Array {
    const { payload, problems } = encodeDisplays(displays)
    if (!payload) {
        throw new Error(
            problems.map((p) => `displays.${p.path.join('.')}: ${p.message}`).join('; '),
        )
    }
    return payload
}

/**
 * Device config -> RMBC blob. `configVersion` must be above the device's active
 * one (the firmware refuses a stale commit). The config is assumed validated
 * (parseDeviceConfig / DeviceConfigSchema). `sensors`, the device's own
 * description of its sensors, leaves out a sensor setting it would refuse
 * (compilers/remappr/sensor.ts); the document keeps it. `axes`, where the
 * device keeps its analog inputs (its AXES parts), puts a joystick's shaping
 * into TBL_PART beside a v2 TBL_JOYSTICK (compilers/remappr/joystick.ts).
 */
export function buildRemapprDeviceBlob(
    config: ConfigDevice,
    opts: {
        configVersion: number
        sensors?: readonly SensorInfo[]
        axes?: AxesLayout
    },
): Uint8Array {
    // Without the keymap this blob would replace it.
    if (config.personality === 'keyboard') throw new Error("a keyboard's settings are saved with its keymap")
    const builder = new BlobBuilder().personalityTable(
        Personality[config.personality],
    )
    if (config.dongle) addDongle(builder, config.dongle)
    const mouse = config.mouse ? mouseRecord(config.mouse) : undefined
    if (mouse) builder.mouseTable(mouse)
    const actions = actionRecords(config)
    const isJoystick = config.personality === 'joystick'
    if (actions.length && !isJoystick) builder.actionBindingTable(MOUSE_ACTION_POSITIONS, actions)
    const radio = config.radio ? radioRecord(config.radio) : undefined
    if (radio) builder.radioTable(radio)
    const sensor = deviceSensorEntries(config.sensor, opts.sensors).entries
    const axes = config.joystick
        ? addJoystick(builder, config.joystick, opts.axes)
        : []
    if (actions.length && isJoystick) builder.actionBindingTable(JOYSTICK_ACTION_POSITIONS, actions)
    const shown = displaySettingEntries(config.displays, opts.sensors).entries
    const parts = mergePartEntries(sensor, shown, axes)
    if (parts.length) builder.sensorTable(parts)
    const power = config.power ? powerRecord(config.power) : undefined
    if (power) builder.powerTable(power)
    if (config.displays?.length) builder.displayTable(displayPayload(config.displays))
    const update = config.update ? updateRecord(config.update) : undefined
    if (update) builder.updateTable(update)
    return builder.finalize(
        config.schemaVersion,
        BLOB_READER_VERSION,
        opts.configVersion,
    )
}

export interface DeviceDecodeResult {
    code: DecodeCodeValue
    /** What the device's displays show (a blob that carries TBL_DISPLAY). */
    displays?: ConfigDisplay[]
    /** Which device the blob is for, present iff `code === OK`. */
    personality?: DevicePersonality
    /** The dongle's settings (a dongle blob). */
    dongle?: DongleSettings
    /** The mouse's pointer settings (a mouse blob that carries TBL_MOUSE). */
    mouse?: ConfigMouse
    /** The mouse's radio settings (a mouse blob that carries TBL_RADIO). */
    radio?: ConfigRadioSettings
    /** The joystick's settings (a joystick blob with TBL_JOYSTICK or button
     *  actions). */
    joystick?: ConfigJoystick
    /** Direct actions of a mouse or joystick that its `buttonActions` cannot say. */
    actionBindings?: ConfigDevice['actionBindings']
    /** Firmware update settings (a blob that carries TBL_UPDATE). */
    update?: ConfigUpdateSettings
    /** The sensor's settings (a mouse blob that carries TBL_SENSOR). */
    sensor?: ConfigDeviceSensor
    /** Idle / sleep / off timeouts (a mouse or joystick blob with TBL_POWER). */
    power?: ConfigPowerSettings
    /** The blob's config_version, present on OK. */
    configVersion?: number
}

function readDongle(bytes: Uint8Array, start: number): DongleSettings {
    const r = new ByteReader(bytes)
    r.seek(start)
    const set = r.u16()
    const flags = r.u8()
    const hidSubmit = r.u8()
    const pairWindow = r.u32()
    const pairDoneReplay = r.u16()
    const failsafe = r.u16()
    const rosterLive = r.u16()
    const pick = (bit: number, v: number): number | undefined =>
        set & bit ? v : undefined
    const out: DongleSettings = {
        nkro: set & DongleSet.nkro ? (flags & DONGLE_FLAG_NKRO) !== 0 : undefined,
        pairWindowMs: pick(DongleSet.pairWindow, pairWindow),
        pairDoneReplayMs: pick(DongleSet.pairDoneReplay, pairDoneReplay),
        failsafeMs: pick(DongleSet.failsafe, failsafe),
        rosterLiveMs: pick(DongleSet.rosterLive, rosterLive),
        hidSubmitTimeoutMs: pick(DongleSet.hidSubmit, hidSubmit),
    }
    // Drop unset keys so a decode -> encode round trip is byte-identical.
    for (const k of Object.keys(out) as (keyof DongleSettings)[]) {
        if (out[k] === undefined) delete out[k]
    }
    return out
}

const PERSONALITY_BY_CODE: Record<number, Exclude<DevicePersonality, 'keyboard'>> = {
    [Personality.dongle]: 'dongle',
    [Personality.mouse]: 'mouse',
    [Personality.joystick]: 'joystick',
}

type Frames = (id: number) => TableFrame | undefined

/** What decoding may know about the device beside the blob. */
export interface DeviceDecodeOpts {
    /** Where the device keeps its analog inputs (its AXES parts). */
    axes?: AxesLayout
    /** The device's described parts: a mouse document then reads its
     *  pointer part's settings (else the first part TBL_PART lists). */
    sensors?: readonly SensorInfo[]
}
type DeviceTables = Pick<
    DeviceDecodeResult,
    'dongle' | 'mouse' | 'radio' | 'joystick' | 'actionBindings' | 'sensor' | 'power' | 'displays'
>

/** TBL_DISPLAY, or a decode code; {} when absent. */
function decodeDisplays(
    bytes: Uint8Array,
    table: Frames,
): Pick<DeviceTables, 'displays'> | DecodeCodeValue {
    const t = table(TableId.Display)
    if (!t) return {}
    if (t.version !== 1) return DecodeCode.TABLE_VER
    const displays = readDisplayTable(bytes, t.start, t.end)
    if (typeof displays === 'string') return DecodeCode.TABLE_FRAME
    // Their parts' own settings ride in TBL_PART.
    const pt = table(TableId.Sensor)
    const entries = pt ? readPartEntries(bytes, pt.start, pt.end) : []
    if (typeof entries === 'string') return DecodeCode.TABLE_FRAME
    return { displays: withDisplaySettings(displays, entries) }
}

/** The parts TBL_DISPLAY names (their TBL_PART entries are the displays'). */
function displayParts(bytes: Uint8Array, table: Frames): ReadonlySet<number> {
    const t = table(TableId.Display)
    const displays = t ? readDisplayTable(bytes, t.start, t.end) : []
    return new Set(typeof displays === 'string' ? [] : displays.map((d) => d.part))
}

/** A device's own tables beside TBL_POWER and TBL_DISPLAY, or a code. */
function withShared(
    bytes: Uint8Array,
    table: Frames,
    own: DeviceTables,
): DeviceTables | DecodeCodeValue {
    const power = decodePowerTable(bytes, table)
    if (typeof power === 'number') return power
    const displays = decodeDisplays(bytes, table)
    if (typeof displays === 'number') return displays
    return { ...own, ...power, ...displays }
}

/** TBL_POWER of a mouse or joystick blob, or a decode code; {} when absent. */
function decodePowerTable(
    bytes: Uint8Array,
    table: Frames,
): Pick<DeviceTables, 'power'> | DecodeCodeValue {
    const pt = table(TableId.Power)
    if (!pt) return {}
    if (pt.version !== 1) return DecodeCode.TABLE_VER
    if (pt.end - pt.start < POWER_TBL_LEN) return DecodeCode.TABLE_FRAME
    return { power: readPower(bytes, pt.start) }
}

function decodeDongleTables(
    bytes: Uint8Array,
    table: Frames,
): DeviceTables | DecodeCodeValue {
    const dt = table(TableId.Dongle)
    if (!dt) return { dongle: {} }
    if (dt.version !== 1) return DecodeCode.TABLE_VER
    if (dt.end - dt.start < DONGLE_TBL_LEN) return DecodeCode.TABLE_FRAME
    return { dongle: readDongle(bytes, dt.start) }
}

function decodeMouseTables(
    bytes: Uint8Array,
    table: Frames,
    opts: DeviceDecodeOpts,
): DeviceTables | DecodeCodeValue {
    const out: DeviceTables = {}
    const mt = table(TableId.Mouse)
    if (mt) {
        if (mt.version < 1 || mt.version > 4) return DecodeCode.TABLE_VER
        const m = readMouseTable(bytes, mt.start, mt.end, mt.version)
        if (typeof m === 'string') return DecodeCode.TABLE_FRAME
        out.mouse = m
    }
    const at = table(TableId.ActionBinding)
    if (at) {
        if (at.version !== 1) return DecodeCode.TABLE_VER
        const buttonActions = readMouseActions(bytes, at)
        if (typeof buttonActions === 'string') return DecodeCode.TABLE_FRAME
        if (buttonActions) out.mouse = { ...out.mouse, buttonActions }
        Object.assign(out, otherActions(bytes, at, buttonActions))
    }
    const rt = table(TableId.Radio)
    if (rt) {
        if (rt.version !== 1) return DecodeCode.TABLE_VER
        if (rt.end - rt.start < RADIO_TBL_LEN_V1) return DecodeCode.TABLE_FRAME
        out.radio = readRadio(bytes, rt.start, rt.end)
    }
    const st = table(TableId.Sensor)
    if (st) {
        if (st.version < 1 || st.version > 2) return DecodeCode.TABLE_VER
        // The document holds the pointer part's settings: that part when the
        // device's parts are known, else the first part the table lists.
        const pointer = opts.sensors?.find((x) => x.cls === 'pointer')?.index
        const sensor = readSensorTable(
            bytes,
            st.start,
            st.end,
            displayParts(bytes, table),
            pointer,
        )
        if (typeof sensor === 'string') return DecodeCode.TABLE_FRAME
        if (sensor.settings) out.sensor = sensor
    }
    return withShared(bytes, table, out)
}

/** TBL_JOYSTICK, with (v2) its inputs' shaping from TBL_PART; undefined
 *  when absent. */
function decodeJoystickTable(
    bytes: Uint8Array,
    table: Frames,
    opts: DeviceDecodeOpts,
): ConfigJoystick | undefined | DecodeCodeValue {
    const jt = table(TableId.Joystick)
    if (!jt) return undefined
    if (jt.version < 1 || jt.version > 2) return DecodeCode.TABLE_VER
    const j = readJoystickTable(bytes, jt.start, jt.end, jt.version)
    if (typeof j === 'string') return DecodeCode.TABLE_FRAME
    // TBL_PART shaping wins over a v1 table's own, as on the device.
    const pt = table(TableId.Sensor)
    if (!pt) return j
    if (pt.version < 1 || pt.version > 2) return DecodeCode.TABLE_VER
    const entries = readPartEntries(bytes, pt.start, pt.end)
    if (typeof entries === 'string') return DecodeCode.TABLE_FRAME
    return withAxisParts(j, entries, opts.axes)
}

function decodeJoystickTables(
    bytes: Uint8Array,
    table: Frames,
    opts: DeviceDecodeOpts,
): DeviceTables | DecodeCodeValue {
    let joystick = decodeJoystickTable(bytes, table, opts)
    if (typeof joystick === 'number') return joystick
    const at = table(TableId.ActionBinding)
    let others = {}
    if (at) {
        if (at.version !== 1) return DecodeCode.TABLE_VER
        const buttonActions = readJoystickActions(bytes, at)
        if (typeof buttonActions === 'string') return DecodeCode.TABLE_FRAME
        if (buttonActions) joystick = { ...joystick, buttonActions }
        others = otherActions(bytes, at, buttonActions)
    }
    return withShared(bytes, table, { ...(joystick ? { joystick } : {}), ...others })
}

const TABLES_BY_PERSONALITY: Record<
    Exclude<DevicePersonality, 'keyboard'>,
    (
        bytes: Uint8Array,
        table: Frames,
        opts: DeviceDecodeOpts,
    ) => DeviceTables | DecodeCodeValue
> = {
    dongle: decodeDongleTables,
    mouse: decodeMouseTables,
    joystick: decodeJoystickTables,
}

/**
 * RMBC blob -> device settings (e.g. read back from a device). Checks the
 * header like the firmware, requires a device personality (DecodeCode.DEVICE
 * for a keyboard or unknown one, MISSING when it names none) and well-framed
 * tables. Ranges are not re-checked here; parse the result with the schemas
 * for that.
 */
export function decodeRemapprDeviceBlob(
    bytes: Uint8Array,
    opts: DeviceDecodeOpts = {},
): DeviceDecodeResult {
    const parsed = readBlobFrames(bytes)
    if (parsed.code !== DecodeCode.OK) return { code: parsed.code }
    const table: Frames = (id) => parsed.frames.find((f) => f.id === id)

    const pers = table(TableId.Personality)
    if (!pers || pers.end <= pers.start) return { code: DecodeCode.MISSING }
    if (pers.version !== 1) return { code: DecodeCode.TABLE_VER }
    const personality = PERSONALITY_BY_CODE[bytes[pers.start]]
    if (!personality) return { code: DecodeCode.DEVICE }

    let tables: ReturnType<(typeof TABLES_BY_PERSONALITY)[typeof personality]>
    try {
        tables = TABLES_BY_PERSONALITY[personality](bytes, table, opts)
    } catch (e) {
        if (e instanceof FrameOverrun) return { code: DecodeCode.TABLE_FRAME }
        throw e
    }
    if (typeof tables === 'number') return { code: tables }
    // TBL_UPDATE: any device's (firmware update plan, phase 2).
    const ut = table(TableId.Update)
    if (ut && (ut.version !== 1 || ut.end - ut.start < UPDATE_TBL_LEN))
        return { code: ut.version !== 1 ? DecodeCode.TABLE_VER : DecodeCode.TABLE_FRAME }
    return {
        code: DecodeCode.OK,
        personality,
        ...tables,
        ...(ut ? { update: readUpdate(bytes, ut.start) } : {}),
        configVersion: parsed.configVersion,
    }
}
