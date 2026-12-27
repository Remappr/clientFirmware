// pattern-check: skip — pure DT-fragment emitters and one config view, in the PeripheralFragment shape.
//
// What board-gen takes from the controller (boards plan §3.1, step 6), each
// written only when the device JSON does not say otherwise:
//   • the safe-boot alias, the watchdog, the USB speed  (emitControllerFacts)
//   • the HID interfaces that fit the USB endpoints     (emitUsbInterfaces)
//   • the USB ids the board maker owns                   (usbIdsConf)
// and how `communication` lowers onto the board fields the emitters already
// read (lowerCommunication): the node-bus port, the coprocessor's SPI link.
import type { DiagnosticBag, DiagnosticPath } from '../../diagnostics'
import { USB_STRING } from '../../schema'
import { nodeFunctions } from '../../positions'
import type { ConfigKeymap, NodeFunction } from '../../types'
import type { PeripheralFragment } from './boardHardware'
import type { BoardTarget, PinBook } from './boardPins'
import { dtLabel } from './dtText'

const EMPTY: PeripheralFragment = { includes: [], nodes: [], kconfig: [] }

/** safe-boot alias, USB full-speed on a high-speed controller, the watchdog. */
export function emitControllerFacts(config: ConfigKeymap, book: PinBook, diag: DiagnosticBag): PeripheralFragment {
    const b = config.board
    const ctl = book.target.controller?.data
    const safeBoot = b?.safeBoot ?? ctl?.safeBoot
    const watchdog = b?.watchdog ?? ctl?.watchdog
    const speed = b?.usb?.maximumSpeed ?? ctl?.usb?.maximumSpeed
    const nodes: string[] = []
    if (safeBoot) {
        const label = dtLabel(safeBoot, diag, ['board', 'safeBoot'])
        nodes.push(`/ {`, `\taliases {`, `\t\t/* Held at power-on: safe mode (§G). */`, `\t\tsafe-boot = &${label};`, `\t};`, `};`, ``)
    }
    if (speed === 'full' && book.target.socEntry?.usb?.speed === 'high')
        nodes.push(`/* Enumerate at Full-Speed (12 Mbps) on the High-Speed controller. */`, `&zephyr_udc0 {`, `\tmaximum-speed = "full-speed";`, `};`, ``)
    if (watchdog) nodes.push(`&${dtLabel(watchdog, diag, ['board', 'watchdog'])} {`, `\tstatus = "okay";`, `};`, ``)
    if (nodes[nodes.length - 1] === '') nodes.pop()
    return nodes.length ? { includes: [], nodes, kconfig: [] } : EMPTY
}

/** The shield's .conf lines setting the USB ids and names the board JSON
 *  names. An assignment, not a Kconfig default: the image presets' own
 *  defaults are read before a shield's Kconfig.defconfig and would win. Only
 *  what is set: an image without USB refuses the assignment. Empty: the
 *  firmware keeps its development ids (and warns at build time) and names. */
export function usbIdsConf(config: ConfigKeymap, hasUsb: boolean): string[] {
    const usb = config.board?.usb
    const product = usb?.product ?? (hasUsb ? nameAsProduct(config) : undefined)
    const lines = [
        ...(usb?.vendorId ? [`CONFIG_REMAPPR_USBD_VID=${usb.vendorId.toLowerCase()}`] : []),
        ...(usb?.productId ? [`CONFIG_REMAPPR_USBD_PID=${usb.productId.toLowerCase()}`] : []),
        // The schema keeps both to Kconfig-safe ASCII. The BLE name follows the product.
        ...(usb?.manufacturer ? [`CONFIG_REMAPPR_USBD_MANUFACTURER="${usb.manufacturer}"`] : []),
        ...(product ? [`CONFIG_REMAPPR_USBD_PRODUCT="${product}"`] : []),
    ]
    return lines.length ? ['# USB ids and names the board maker owns (board.usb).', ...lines, ''] : []
}

/** The functions a keyboard has beside its own, as the image's symbols, and what
 *  a gamepad cannot do yet. */
export function functionsConf(config: ConfigKeymap, diag: DiagnosticBag): string[] {
    const functions = nodeFunctions(config.node)
    if (functions.includes('gamepad')) {
        const lost = 'the gamepad works over USB and the 2.4 GHz dongle only: '
        if (config.communication?.wireless?.protocols?.includes('ble'))
            diag.warn(`${lost}it has no Bluetooth report yet`, ['communication', 'wireless', 'protocols'])
        if (config.node?.role === 'follower' || config.board?.nodeBus?.some((p) => p.direction === 'upstream'))
            diag.warn(`${lost}a follower cannot send it to its coordinator yet`, ['node', 'functions'])
    }
    if (functions.length < 2) return []
    return [
        '# What the node does beside the keyboard (node.functions).',
        ...(functions.includes('pointer') ? ['CONFIG_REMAPPR_NODE_MOUSE=y'] : []),
        ...(functions.includes('gamepad') ? ['CONFIG_REMAPPR_NODE_JOYSTICK=y'] : []),
        '',
    ]
}

/** Bytes of a name a BLE device advertises (legacy scan response). */
export const BLE_NAME_MAX = 29

/** The device name as its USB product (and BLE) name, the default board.usb.product
 *  (device JSON v2 rule 11): when it is a valid USB string a BLE name can hold. */
export function nameAsProduct(config: ConfigKeymap): string | undefined {
    const name = config.meta.name.trim()
    return USB_STRING.test(name) && name.length <= BLE_NAME_MAX ? name : undefined
}

/** GAP appearance values (Bluetooth assigned numbers, HID subcategories). */
const BLE_APPEARANCE: Record<string, number> = { hid: 960, keyboard: 961, mouse: 962, joystick: 963, gamepad: 964 }

/** The shield's .conf lines for the board's build settings: radio tuning,
 *  the Bluetooth host link, USB bus power and safe-mode timing (device JSON v2,
 *  gaps 5, 7, 8, 10). Each only on an image that builds the setting: a Kconfig
 *  assignment the image does not have stops the build. */
export function tuningConf(config: ConfigKeymap, target: BoardTarget, diag: DiagnosticBag): string[] {
    const b = config.board
    const p = config.node?.personality ?? 'keyboard'
    const wireless = config.communication?.wireless?.protocols ?? []
    const esb = p === 'dongle' || wireless.includes('esb')
    const lines: string[] = []
    const where = (...k: string[]) => ['board', ...k]
    const r = b?.radio
    if (r?.txPowerDbm !== undefined) {
        if (b?.radioLink) diag.error('board.radio.txPowerDbm: with the radio chip on SPI (board.radioLink) set it in the radio chip\'s board JSON', where('radio', 'txPowerDbm'))
        else if (!esb || target.soc !== 'nrf') diag.error('board.radio.txPowerDbm needs the 2.4 GHz radio of an nRF chip ("esb" in board.wireless)', where('radio', 'txPowerDbm'))
        else lines.push(`CONFIG_REMAPPR_ESB_TX_POWER_DBM=${r.txPowerDbm}`)
    }
    if (r?.autoPair !== undefined) {
        if (p === 'dongle' || !wireless.includes('esb')) diag.error('board.radio.autoPair is for a node with "esb" in board.wireless', where('radio', 'autoPair'))
        else lines.push(`CONFIG_REMAPPR_RADIO_AUTOPAIR=${r.autoPair ? 'y' : 'n'}`)
    }
    if (r?.rateCapHz !== undefined) {
        if (!nodeFunctions(config.node).includes('pointer')) diag.error('board.radio.rateCapHz is a mouse\'s', where('radio', 'rateCapHz'))
        else lines.push(`CONFIG_REMAPPR_MOUSE_RADIO_RATE_CAP_HZ=${r.rateCapHz}`)
    }
    if (r?.gamepad !== undefined) {
        if (p !== 'dongle') diag.error('board.radio.gamepad is a dongle\'s', where('radio', 'gamepad'))
        else lines.push(`CONFIG_REMAPPR_DONGLE_HID_GAMEPAD=${r.gamepad ? 'y' : 'n'}`)
    }
    const ble = b?.ble
    if (ble && !wireless.includes('ble')) diag.error('board.ble needs "ble" in board.wireless', where('ble'))
    else if (ble) {
        if (ble.appearance !== undefined)
            lines.push(`CONFIG_BT_DEVICE_APPEARANCE=${typeof ble.appearance === 'number' ? ble.appearance : BLE_APPEARANCE[ble.appearance]}`)
        if (ble.hosts !== undefined) lines.push(`CONFIG_REMAPPR_PROFILE_SLOT_COUNT=${ble.hosts}`)
    }
    const ma = b?.usb?.maxPowerMa
    if (ma !== undefined) {
        if (!target.socEntry?.usb) diag.error('board.usb.maxPowerMa: this controller has no USB', where('usb', 'maxPowerMa'))
        else lines.push(`CONFIG_REMAPPR_USBD_MAX_POWER=${Math.ceil(ma / 2)}`)
    }
    const sm = b?.update?.safeMode
    if (sm) {
        // The safe-mode service builds on an input node with a safe-boot button (Kconfig.hw).
        const safeBoot = b?.safeBoot ?? target.controller?.data.safeBoot
        if (!['keyboard', 'mouse', 'joystick'].includes(p) || !safeBoot)
            diag.error('board.update.safeMode needs a keyboard, mouse or joystick with a safe-boot button (board.safeBoot)', where('update', 'safeMode'))
        else {
            if (sm.threshold !== undefined) lines.push(`CONFIG_REMAPPR_SAFE_MODE_THRESHOLD=${sm.threshold}`)
            if (sm.markGoodMs !== undefined) lines.push(`CONFIG_REMAPPR_SAFE_MODE_MARK_GOOD_MS=${sm.markGoodMs}`)
        }
    }
    const bus = config.communication?.nodeBus
    if (bus?.priority !== undefined) {
        if (bus.failover !== 'election') diag.error('communication.nodeBus.priority needs failover "election"', ['communication', 'nodeBus', 'priority'])
        else lines.push(`CONFIG_REMAPPR_NODE_BUS_MAIN_PRIORITY=${bus.priority}`)
    }
    const sec = config.node?.security
    const path = (k: string) => ['node', 'security', k]
    if (sec?.hostAuth) lines.push('CONFIG_REMAPPR_CONTROL_AUTH_SVC=y')
    if (sec?.clusterId !== undefined || sec?.clusterIdLock) {
        // REMAPPR_CLUSTER builds on a cluster member: a node bus or a cluster port.
        const member = !!bus || !!b?.nodeBus?.length || !!b?.clusterPorts?.length || !!b?.sides?.length
        if (!member) diag.error('node.security.clusterId is for a cluster member (node-bus ports, cluster ports or sides)', path('clusterId'))
        else if (sec.clusterIdLock && sec.clusterId === undefined) diag.error('node.security.clusterIdLock locks a clusterId: set one', path('clusterIdLock'))
        else {
            lines.push(`CONFIG_REMAPPR_CLUSTER_ID=0x${sec.clusterId!.toString(16)}`)
            if (sec.clusterIdLock) lines.push('CONFIG_REMAPPR_CLUSTER_ID_LOCK=y')
        }
    }
    // F7: the key signs the election and roster, so "device" goes with an
    // election; "off" keeps the election, unsigned (a node with no key signs nothing).
    if (sec?.clusterKey === 'device') {
        if (bus?.failover !== 'election')
            diag.error('node.security.clusterKey "device" signs the failover election: set communication.nodeBus.failover "election"', path('clusterKey'))
        else lines.push('CONFIG_REMAPPR_CLUSTER_KEY_DEVICE=y')
    }
    // App mode (the default): the app writes the key to the coordinator, which
    // hands it on; only a node that runs an election signs with it.
    if ((sec?.clusterKey ?? 'app') === 'app' && bus?.failover === 'election')
        lines.push('CONFIG_REMAPPR_CLUSTER_KEY_APP=y')
    if (sec?.clusterKey === 'off' && bus?.failover === 'election')
        diag.warn('node.security.clusterKey "off": election and roster messages are not signed', path('clusterKey'))
    return lines.length ? ['# Build settings the board JSON sets.', ...lines, ''] : []
}

interface HidInterface {
    name: string
    /** Its node label in the firmware's HID dtsi. */
    label: string
    /** Turned off first when the endpoints run out. */
    optional?: boolean
}

const hid = (name: string, label: string, optional = false): HidInterface => ({ name, label, optional })

/** The HID interfaces each image preset brings (firmware dts/remappr/*-hid.dtsi,
 *  the presets' board overlays), in USB interface order. One IN endpoint each. */
const PRESET_HID: Record<string, readonly HidInterface[]> = {
    keyboard: [
        hid('keyboard', 'hid_kbd'),
        hid('nkro', 'hid_nkro'),
        hid('consumer', 'hid_consumer'),
        hid('system', 'hid_sysctrl'),
        hid('mouse', 'hid_mouse', true),
        hid('control', 'hid_ctrl'),
    ],
    // The keys, media and system outputs a mouse or joystick's behaviors bind
    // (firmware mouse-hid.dtsi / joystick-hid.dtsi); the first to go when the
    // SoC's endpoints run short.
    mouse: [
        hid('mouse', 'hid_mouse'),
        hid('keyboard', 'hid_kbd', true),
        hid('consumer', 'hid_consumer', true),
        hid('system', 'hid_sysctrl', true),
        hid('control', 'hid_ctrl'),
    ],
    joystick: [
        hid('gamepad', 'hid_gamepad'),
        hid('keyboard', 'hid_kbd', true),
        hid('consumer', 'hid_consumer', true),
        hid('system', 'hid_sysctrl', true),
        hid('control', 'hid_ctrl'),
    ],
}

/** The interface each function reports through: never one to leave out. */
const FUNCTION_HID: Partial<Record<NodeFunction, HidInterface>> = {
    pointer: hid('mouse', 'hid_mouse'),
    gamepad: hid('gamepad', 'hid_gamepad'),
}

/** The keyboard preset's interfaces for a node with more functions. */
function compositeHid(functions: readonly NodeFunction[]): HidInterface[] {
    const own = functions.flatMap((f) => FUNCTION_HID[f] ?? [])
    const named = (i: HidInterface) => own.find((o) => o.name === i.name)
    return [
        ...PRESET_HID.keyboard.map((i) => named(i) ?? i),
        ...own.filter((o) => !PRESET_HID.keyboard.some((i) => i.name === o.name)),
    ]
}

/** The firmware headers (dts/remappr/<name>-hid.dtsi) each preset's own overlay
 *  declares its interfaces with, in that order. */
export const PRESET_HID_HEADERS: Record<string, readonly string[]> = {
    keyboard: ['keyboard', 'control'],
    mouse: ['mouse'],
    joystick: ['joystick'],
}

/** The interfaces board.usb.interfaces keeps, else every one that fits the
 *  SoC's IN endpoints (EP0 not counted); the others turned off. An image that
 *  cannot fit, or a mouse/joystick with no pointer/gamepad interface (F7), is
 *  an error. */
export function emitUsbInterfaces(config: ConfigKeymap, book: PinBook, diag: DiagnosticBag): PeripheralFragment {
    const personality = config.node?.personality ?? 'keyboard'
    const functions = nodeFunctions(config.node)
    const composite = functions.length > 1
    const preset = composite ? compositeHid(functions) : PRESET_HID[personality]
    if (!preset) return EMPTY
    const path: DiagnosticPath = ['board', 'usb', 'interfaces']
    const written = config.board?.usb?.interfaces
    let on = preset
    if (written) {
        const kept = new Set<string>()
        written.forEach((w, i) => {
            const [name, enabled] = typeof w === 'string' ? [w, true] : [w.name, w.enabled !== false]
            if (!preset.some((p) => p.name === name))
                diag.error(
                    `USB interface "${name}" is not one the ${personality} image has (${preset.map((p) => p.name).join(', ')})`,
                    [...path, i],
                )
            else if (enabled) kept.add(name)
        })
        on = preset.filter((p) => kept.has(p.name))
    }
    const soc = book.target.socEntry
    const budget = soc?.usb?.endpoints?.in
    if (budget !== undefined && !written && on.length > budget) {
        const dropped = on.filter((p) => p.optional).slice(0, on.length - budget)
        on = on.filter((p) => !dropped.includes(p))
        if (dropped.length)
            diag.warn(
                `${soc!.id} has ${budget} USB IN endpoints (not counting endpoint 0) and the ${personality} image ` +
                    `has ${preset.length} interfaces: ${dropped.map((d) => d.name).join(', ')} is turned off`,
                path,
            )
    }
    if (budget !== undefined && on.length > budget)
        diag.error(
            `${on.length} USB interfaces need ${on.length} IN endpoints; ${soc!.id} has ${budget} (not counting ` +
                `endpoint 0). Keep fewer in board.usb.interfaces (${on.map((p) => p.name).join(', ')})`,
            path,
        )
    for (const pointer of functions.flatMap((f) => FUNCTION_HID[f]?.name ?? []).filter((n) => !on.some((p) => p.name === n)))
        diag.error(
            `a ${composite ? `keyboard with a ${pointer === 'mouse' ? 'pointer' : pointer}` : `${personality} image`} needs its ${pointer} USB interface, or it builds without its input ` +
                `and does nothing when plugged in`,
            path,
        )
    const off = preset.filter((p) => !on.includes(p))
    // Zephyr reads a shield before the image's own overlay. A node turned off here
    // must be declared here first, and a gamepad must not come before the boot
    // keyboard: the preset's headers go first, in its order, so no interface moves.
    const headers = [...PRESET_HID_HEADERS[personality], ...(composite && functions.includes('gamepad') ? ['gamepad'] : [])]
    const includes = composite || off.length ? headers.map((n) => `#include <remappr/${n}-hid.dtsi>`) : []
    if (!off.length) return { ...EMPTY, includes }
    return {
        includes,
        nodes: [
            `/* USB interfaces left out (board.usb.interfaces or the endpoint budget). */`,
            ...off.flatMap((p) => [`&${p.label} {`, `\tstatus = "disabled";`, `};`]),
        ],
        kconfig: [],
    }
}

const BUS_TRANSPORTS = ['usart', 'uart']
const RESERVED_TRANSPORTS = ['ble', 'i2c', 'spi']

/** A link over `transport` on this board: `usart` is a plain UART where the
 *  SoC has none; a radio link needs the SoC's radio or a coprocessor. */
function checkTransport(
    config: ConfigKeymap,
    target: BoardTarget,
    transport: string,
    path: DiagnosticPath,
    diag: DiagnosticBag,
): void {
    if (RESERVED_TRANSPORTS.includes(transport))
        diag.warn(`transport "${transport}" is reserved for later; no firmware drives it yet`, path)
    if (transport === 'esb' && !config.communication?.wireless?.coproc && target.family && !(target.family.radio ?? []).includes('esb'))
        diag.error(`${target.socEntry?.id ?? 'this SoC'} has no 2.4 GHz radio: add communication.wireless.coproc`, path)
}

/**
 * `communication` (boards plan §4.2) as the board fields the emitters read:
 * a nodeBus over a UART becomes the node's one node-bus port (upstream for a
 * follower) and sets node.role; wireless.coproc becomes board.radioLink.
 * Board fields written by hand win. The coprocessor's own image is added in
 * build.json by the caller.
 */
export function lowerCommunication(config: ConfigKeymap, target: BoardTarget, diag: DiagnosticBag): ConfigKeymap {
    const comm = config.communication
    if (!comm) return config
    const board = { ...config.board }
    let node = config.node
    const nb = comm.nodeBus
    if (nb) {
        const path: DiagnosticPath = ['communication', 'nodeBus']
        checkTransport(config, target, nb.transport, [...path, 'transport'], diag)
        if (BUS_TRANSPORTS.includes(nb.transport)) {
            const usart = /^usart/i.test(nb.bus ?? '')
            if (!nb.bus) diag.error(`the node bus runs over ${nb.transport} but names no bus (e.g. "usart2")`, [...path, 'bus'])
            else if (usart && target.family?.hasUsart === false)
                diag.error(`${target.socEntry?.id ?? 'this SoC'} has no USART: name one of its UARTs ("uart0")`, [...path, 'bus'])
            else if (!board.nodeBus?.length)
                board.nodeBus = [{ uart: nb.bus, direction: nb.role === 'follower' ? 'upstream' : 'downstream' }]
        }
        if (!node?.role) node = { ...node, role: nb.role === 'main' ? 'coordinator' : 'follower' }
    }
    const wl = comm.wireless
    if (wl) {
        // An unknown SoC (no catalog family) is not checked.
        const radio = target.family ? (target.family.radio ?? []) : undefined
        if (!wl.coproc && radio)
            (wl.protocols ?? []).forEach((p, i) => {
                if (!radio.includes(p))
                    diag.error(
                        `${target.socEntry?.id ?? 'this SoC'} has no ${p} radio: add communication.wireless.coproc`,
                        ['communication', 'wireless', 'protocols', i],
                    )
            })
        const cp = wl.coproc
        if (cp && board.radioLink)
            diag.warn('board.radioLink is set: it is used, not communication.wireless.coproc\'s bus and pins', ['communication', 'wireless', 'coproc'])
        else if (cp) board.radioLink = { spi: cp.bus, cs: cp.cs, dataReady: cp.irq, ...(cp.reset ? { reset: cp.reset } : {}) }
    }
    if (comm.split) checkTransport(config, target, comm.split.link, ['communication', 'split', 'link'], diag)
    return { ...config, board, ...(node ? { node } : {}) }
}
