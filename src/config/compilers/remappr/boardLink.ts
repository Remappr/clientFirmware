// Pattern check: no GoF pattern (-) — rejected — pure DT-fragment emitters for
// the node-bus and radio bindings, in the PeripheralFragment shape.
//
// The links between a device's parts, for the board generator:
//   • board.nodeBus   → one remappr,node-bus-port per inter-node UART, with the
//                       UART turned on (its pinctrl, baud and DMA when given),
//                       and board.usbSide as each port's usb-side.
//                       A split keyboard is one device over these ports.
//   • board.radioLink → remappr,spi-link: the radio chip on SPI, with its
//                       DATA_READY and reset pins; picks the SPI radio backend.
//   • board.radio     → remappr,radio-config: the RF channel seed, under the
//                       `remappr_radio` label the dongle and the in-process
//                       radio link read. With the radio chip on SPI the seed
//                       is the chip's own, so it is refused there.
// The ports' Kconfig comes from the JSON too: the node bus is on when a port
// is declared, and the static main role is on for node.role "coordinator".
import type { DiagnosticBag } from '../../diagnostics'
import { ROLE_FLAGS } from '../../pinmaps'
import type { BoardBlePeerPort, BoardClusterPort, BoardNodeBusPort, ConfigKeymap } from '../../types'
import { BLE_NAME_MAX } from './boardController'
import type { PeripheralFragment } from './boardHardware'
import type { PinBook } from './boardPins'
import { dtDmasOk, dtLabel, dtPhandleOk, dtString } from './dtText'

const EMPTY: PeripheralFragment = { includes: [], nodes: [], kconfig: [] }

/** Labels a raw `dmas` value refers to (`&gpdma1`), to turn on. */
const dmaControllers = (dmas: string): string[] => [
    ...new Set([...dmas.matchAll(/&([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1])),
]

/** The `&usartN { ... }` block that turns one port's UART on. */
function uartBlock(
    port: BoardClusterPort,
    uart: string,
    diag: DiagnosticBag,
    path: (string | number)[],
): string[] {
    const pinctrl = port.pinctrl ?? []
    pinctrl.forEach((p, j) => {
        if (!dtPhandleOk(p))
            diag.error(`pinctrl entry "${p}" is not a phandle like "&usart2_tx_pd5"`, [...path, 'pinctrl', j])
    })
    if (port.dmas !== undefined && !dtDmasOk(port.dmas))
        diag.error(`dmas "${port.dmas}" is not a list of <...> cell groups`, [...path, 'dmas'])
    return [
        `&${uart} {`,
        ...(pinctrl.length
            ? [`\tpinctrl-0 = <${pinctrl.map((p) => p.trim()).join(' ')}>;`, `\tpinctrl-names = "default";`]
            : []),
        ...(port.currentSpeed ? [`\tcurrent-speed = <${port.currentSpeed}>;`] : []),
        ...(port.dmas ? [`\tdmas = ${port.dmas.trim()};`, `\tdma-names = "tx", "rx";`] : []),
        `\tstatus = "okay";`,
        `};`,
        ``,
    ]
}

/** A presence-detect pin: high while plugged in, unless the JSON says low. */
const detectFlags = (port: BoardClusterPort): string =>
    port.detectActiveLow ? ROLE_FLAGS.direct : ROLE_FLAGS.input

/** The side strap (§5.2): asserted = right; high unless the JSON says low. */
const strapFlags = (port: Pick<BoardClusterPort, 'sideStrapActiveLow'>): string =>
    port.sideStrapActiveLow ? ROLE_FLAGS.direct : ROLE_FLAGS.input

/** One UART per port, at most one upstream port, and none on the main. */
function checkTopology(
    config: ConfigKeymap,
    ports: BoardNodeBusPort[],
    diag: DiagnosticBag,
): void {
    const up = ports.filter((p) => p.direction === 'upstream').length
    if (up > 1)
        diag.error(`${up} upstream node-bus ports: a node has at most one`, ['board', 'nodeBus'])
    const role = config.node?.role
    if (role === 'coordinator' && up > 0)
        diag.error(
            `the coordinator has no parent, so it has no upstream node-bus port`,
            ['board', 'nodeBus'],
        )
    if (role === 'follower' && up === 0)
        diag.warn(
            `a follower forwards its input out of its upstream port, and none is declared`,
            ['board', 'nodeBus'],
        )
    const seen = new Set<string>()
    ports.forEach((p, i) => {
        const u = p.uart.trim().replace(/^&/, '')
        if (seen.has(u))
            diag.error(`UART ${u} backs two node-bus ports`, ['board', 'nodeBus', i, 'uart'])
        seen.add(u)
    })
}

/** remappr,node-bus-port nodes from board.nodeBus. */
/** Port nodes on UARTs, each opened by `head` (its label, compatible and
 *  link lines), then the pins, strap, USB side and label both bindings share;
 *  the UARTs and their DMA controllers turned on. */
function uartPorts(
    config: ConfigKeymap,
    ports: BoardClusterPort[],
    field: 'nodeBus' | 'clusterPorts',
    head: (i: number, uart: string, port: BoardClusterPort) => string[],
    book: PinBook,
    diag: DiagnosticBag,
): Pick<PeripheralFragment, 'includes' | 'nodes'> {
    const uarts: string[] = []
    const nodes: string[] = []
    const dmas = new Set<string>()
    ports.forEach((port, i) => {
        const path = ['board', field, i]
        const uart = dtLabel(port.uart, diag, [...path, 'uart'])
        uarts.push(...uartBlock(port, uart, diag, path))
        if (port.dmas) dmaControllers(port.dmas).forEach((d) => dmas.add(d))
        nodes.push(
            ...head(i, uart, port),
            ...(port.detect
                ? [`\t\tdetect-gpios = <${book.spec(port.detect, detectFlags(port), [...path, 'detect'])}>;`]
                : []),
            ...(port.sideStrap
                ? [`\t\tside-gpios = <${book.spec(port.sideStrap, strapFlags(port), [...path, 'sideStrap'])}>;`]
                : []),
            ...(config.board?.usbSide ? [`\t\tusb-side = "${config.board.usbSide}";`] : []),
            ...(port.label
                ? [`\t\tlabel = "${dtString(port.label, diag, [...path, 'label'])}";`]
                : []),
            `\t};`,
        )
    })
    const dmaOn = [...dmas].flatMap((d) => [`&${d} {`, `\tstatus = "okay";`, `};`, ``])
    const stm32Dma = dmas.size > 0 && book.target.soc === 'stm32'
    return {
        includes: stm32Dma ? [`#include <zephyr/dt-bindings/dma/stm32_dma.h>`] : [],
        nodes: [...dmaOn, ...uarts, `/ {`, ...nodes, `};`],
    }
}

/** remappr,node-bus-port nodes from board.nodeBus. */
export function emitNodeBus(
    config: ConfigKeymap,
    book: PinBook,
    diag: DiagnosticBag,
): PeripheralFragment {
    const ports = config.board?.nodeBus
    if (!ports || ports.length === 0) return EMPTY
    checkTopology(config, ports, diag)
    const head = (i: number, uart: string, port: BoardClusterPort): string[] => [
        `\tnode_bus_${i}: node_bus_${i} {`,
        `\t\tcompatible = "remappr,node-bus-port";`,
        `\t\tuart = <&${uart}>;`,
        `\t\tdirection = "${(port as BoardNodeBusPort).direction ?? 'downstream'}";`,
    ]
    return {
        ...uartPorts(config, ports, 'nodeBus', head, book, diag),
        kconfig: [
            ``,
            `# ${ports.length} node-bus port(s) from board.nodeBus.`,
            `config REMAPPR_NODE_BUS`,
            `\tdefault y`,
            ...(config.node?.role === 'coordinator'
                ? [`config REMAPPR_NODE_BUS_MAIN`, `\tdefault y`]
                : []),
            ...(config.communication?.nodeBus?.nodeId !== undefined
                ? [`config REMAPPR_NODE_BUS_NODE_ID`, `\tdefault ${config.communication.nodeBus.nodeId}`]
                : []),
        ],
    }
}

/** remappr,cluster-port from board.clusterPorts: a same-image split's link
 *  (§5.2, §8.2), direction auto, so either half may coordinate. An auto port
 *  is the node's only port. */
export function emitClusterPorts(
    config: ConfigKeymap,
    book: PinBook,
    diag: DiagnosticBag,
    sameImage: boolean,
): PeripheralFragment {
    const ports = config.board?.clusterPorts
    if (!ports || ports.length === 0) return EMPTY
    if (!sameImage)
        diag.error(`board.clusterPorts is a same-image split's link: the keys carry "side"`, [
            'board',
            'clusterPorts',
        ])
    if (ports.length > 1 || (config.board?.nodeBus ?? []).length > 0)
        diag.error(`an auto cluster port must be the node's only port`, ['board', 'clusterPorts'])
    const peer = ports.find((p): p is BoardBlePeerPort => p.transport === 'ble-peer' || p.transport === 'esb-peer')
    if (peer) return radioPeerPort(config, peer, book, diag)
    const head = (i: number, uart: string): string[] => [
        `\tcluster_port_${i}: cluster_port_${i} {`,
        `\t\tcompatible = "remappr,cluster-port";`,
        `\t\ttransport = "uart";`,
        `\t\tbus = <&${uart}>;`,
        `\t\tdirection = "auto";`,
    ]
    return {
        ...uartPorts(config, ports as BoardClusterPort[], 'clusterPorts', head, book, diag),
        kconfig: [``, `# The cluster port from board.clusterPorts.`, `config REMAPPR_NODE_BUS`, `\tdefault y`],
    }
}

/** A radio peer cluster port (BLE §8.5, ESB §8.4): no bus. The image takes the
 *  peer link from its snippets (remappr-ble-peer / remappr-esb-peer, chosen
 *  in build.json by radioSnippets), not from Kconfig here. Single-chip nRF
 *  only (ruling 6). */
function radioPeerPort(
    config: ConfigKeymap,
    port: BoardBlePeerPort,
    book: PinBook,
    diag: DiagnosticBag,
): PeripheralFragment {
    const path = ['board', 'clusterPorts', 0]
    if (book.target.soc !== 'nrf')
        diag.error(`a ${port.transport} cluster port needs a single-chip nRF half`, [...path, 'transport'])
    return {
        includes: [],
        nodes: [
            `/ {`,
            `	cluster_port_0: cluster_port_0 {`,
            `		compatible = "remappr,cluster-port";`,
            `		transport = "${port.transport}";`,
            `		direction = "auto";`,
            ...(port.sideStrap
                ? [`		side-gpios = <${book.spec(port.sideStrap, strapFlags(port), [...path, 'sideStrap'])}>;`]
                : []),
            ...(config.board?.usbSide ? [`		usb-side = "${config.board.usbSide}";`] : []),
            ...(port.label ? [`		label = "${dtString(port.label, diag, [...path, 'label'])}";`] : []),
            `	};`,
            `};`,
        ],
        kconfig: [],
    }
}

/** The longest name a legacy scan response holds (31 bytes less the AD header). */

/** The firmware snippets (snippets/) the image takes: a dongle's receiver,
 *  the radio coprocessor link, the on-chip radio for
 *  communication.wireless.protocols, the node bus's failover, and a radio
 *  peer port's link. Each must be in the firmware's build facts. */
export function radioSnippets(config: ConfigKeymap, snippets: readonly string[] | undefined, diag: DiagnosticBag): string[] {
    const out: string[] = []
    const add = (...names: string[]) => names.forEach((n) => out.includes(n) || out.push(n))
    // A dongle is a 2.4 GHz receiver: its radio family and the hub's crypto.
    if (config.node?.personality === 'dongle') add('remappr-dongle-radio')
    else if (config.board?.radioLink) add('remappr-radio-spi')
    else
        for (const p of config.communication?.wireless?.protocols ?? [])
            add(p === 'esb' ? 'remappr-radio-local' : 'remappr-ble')
    const failover = config.communication?.nodeBus?.failover
    if (failover === 'degrade') add('remappr-failover-degrade')
    if (failover === 'election') add('remappr-failover-election')
    for (const port of config.board?.clusterPorts ?? []) {
        if (port.transport === 'esb-peer') add('remappr-radio-local', 'remappr-esb-peer')
        if (port.transport === 'ble-peer') add('remappr-ble', 'remappr-ble-peer')
    }
    // The firmware advertises the USB product name in a legacy scan response.
    const product = config.board?.usb?.product
    if (out.includes('remappr-ble') && product && product.length > BLE_NAME_MAX)
        diag.error(
            `board.usb.product "${product}" is ${product.length} characters: a BLE device advertises it, ${BLE_NAME_MAX} at most`,
            ['board', 'usb', 'product'],
        )
    if (out.includes('remappr-radio-spi') && out.includes('remappr-ble'))
        diag.error('a radio coprocessor runs one personality: not BLE with board.radioLink', ['board', 'radioLink'])
    if (snippets)
        for (const n of out)
            if (!snippets.includes(n))
                diag.error(`the firmware has no snippet "${n}" (build-facts.json): build a newer firmware`, ['board'])
    return out
}

/** remappr,spi-link from board.radioLink: the radio chip on SPI. */
export function emitRadioLink(
    config: ConfigKeymap,
    book: PinBook,
    diag: DiagnosticBag,
): PeripheralFragment {
    const link = config.board?.radioLink
    if (!link) return EMPTY
    const path = (k: string): (string | number)[] => ['board', 'radioLink', k]
    const spi = dtLabel(link.spi, diag, path('spi'))
    const pin = (k: 'cs' | 'dataReady' | 'reset', flags: string): string =>
        book.spec(link[k] ?? '', flags, path(k))
    return {
        includes: [],
        nodes: [
            `&${spi} {`,
            `\tstatus = "okay";`,
            ...(link.cs ? [`\tcs-gpios = <${pin('cs', 'GPIO_ACTIVE_LOW')}>;`] : []),
            ``,
            `\tradio_link: radio-link@0 {`,
            `\t\tcompatible = "remappr,spi-link";`,
            `\t\treg = <0>;`,
            `\t\tspi-max-frequency = <${link.spiMaxHz ?? 8000000}>;`,
            `\t\tdata-ready-gpios = <${pin('dataReady', 'GPIO_ACTIVE_HIGH')}>;`,
            ...(link.reset
                ? [`\t\treset-gpios = <${pin('reset', '(GPIO_ACTIVE_LOW | GPIO_PULL_UP)')}>;`]
                : []),
            `\t};`,
            `};`,
        ],
        kconfig: [
            ``,
            `# The 2.4 GHz link runs on the radio chip over ${spi}.`,
            `choice REMAPPR_RADIO_BACKEND`,
            `\tdefault REMAPPR_RADIO_SPI`,
            `endchoice`,
        ],
    }
}

/** The label the firmware reads the seed by (DT_NODELABEL(remappr_radio) in
 *  app/dongle and subsys/remappr/radio_link), on the node path the dongle
 *  board overlays use, so a shield and an overlay merge into one node. */
export const RADIO_CONFIG_LABEL = 'remappr_radio'

/** remappr,radio-config from board.radio. */
export function emitRadioConfig(
    config: ConfigKeymap,
    diag: DiagnosticBag,
): PeripheralFragment {
    const seed = config.board?.radio?.channelSeed
    if (!seed) return EMPTY
    if (config.board?.radioLink) {
        diag.error(
            `board.radio.channelSeed has no reader here: with the radio chip on SPI ` +
                `(board.radioLink) the link runs on the chip, which reads its own ` +
                `devicetree. Give the seed in the radio chip's or the dongle's board JSON`,
            ['board', 'radio', 'channelSeed'],
        )
        return EMPTY
    }
    return {
        includes: [],
        nodes: [
            `/ {`,
            `\t${RADIO_CONFIG_LABEL}: remappr-radio {`,
            `\t\tcompatible = "remappr,radio-config";`,
            `\t\tchannel-seed = /bits/ 8 <${seed.join(' ')}>;`,
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}
