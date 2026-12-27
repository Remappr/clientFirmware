// Pattern check: Strategy (Tier 1) — extended — a new per-target KeymapCompiler
// registered into the existing compiler Strategy registry (compiler.ts), like the
// zmk / qmk / remappr strategies; the download/builder picks a target uniformly.
//
// The `remappr-board` compiler lowers a canonical ConfigKeymap into a Zephyr
// SHIELD for the remappr firmware (boards/shields/<id>/): a Remappr-native
// devicetree overlay (remappr,kbd-matrix + input-keymap + remappr,keymap nodes,
// keymap-dsl §6/§7 tokens) plus Kconfig.shield / Kconfig.defconfig. Mirrors the
// proven nrf52840_test shield format, NOT ZMK devicetree. The runtime config blob
// (the `remappr` compiler) stays authoritative for bindings — the overlay's
// default keymap is a bootstrap, so complex bindings lower to a no-op (&pass) with
// a diagnostic rather than duplicating the whole behavior engine into devicetree.

import type { ExportedFile } from '../../../types'
import { HID_USAGE_BY_CANONICAL } from '../../../catalog/entries'
import { type CompileOptions, type KeymapCompiler, registerCompiler, runCompile } from '../../compiler'
import { DiagnosticBag, type DiagnosticPath } from '../../diagnostics'
import { matrixDims, resolveKeyMatrix } from '../../matrix'
import { type PinRole, ROLE_FLAGS } from '../../pinmaps'
import { nodeFunctions } from '../../positions'
import type {
    CanonAction,
    CanonGeometry,
    CanonLayer,
    ConfigKeymap,
} from '../../types'
import { getBuiltinCatalog } from '../../boards/builtin'
import type { Catalog, SourceClass } from '../../boards/types'
import { migrateBoardFields } from '../../controller'
import { AdcBook } from './boardAdc'
import {
    emitEncoders,
    emitRgb,
    emitSensor,
    type PeripheralFragment,
} from './boardHardware'
import {
    type MatrixWiring,
    matrixWiring,
    type SourcedPin,
} from './boardMatrix'
import { emitControllerFacts, emitUsbInterfaces, functionsConf, lowerCommunication, tuningConf, usbIdsConf } from './boardController'
import { emitSenseEdges } from './boardEdges'
import { boardTarget, PinBook } from './boardPins'
import { emitClusterPorts, emitNodeBus, emitRadioConfig, emitRadioLink, radioSnippets } from './boardLink'
import {
    buttonCodes,
    buttonGroups,
    emitButtonPositions,
    emitButtons,
    emitSliders,
    emitAnalogAxes,
    emitInputLayout,
    matrixKeyCount,
} from './boardInputs'
import { emitDisplays, emitHaptic, emitLedZones, SCREEN_DEFCONFIG } from './boardOutput'
import { layoutOrigin, type Origin, placementTokens } from './boardPlacement'
import { emitBattery, emitPowerOff, emitStatusLeds } from './boardPower'
import { emitSideParts, sameImageView, sideSuffix, sideViews } from './boardSides'
import { dtComment } from './dtText'
import { emitIdentity, emitUpdate, type FlashmapFile, hardwareHash, updateRecipe } from './boardUpdate'
import { BUILTIN_BUILD_FACTS, type BuildFacts } from './buildFacts'
import { buildGates, type BuildGates, checkUnsupported } from './buildGates'
import { emitBattery as emitPartBattery, emitScreen } from '../zephyrParts'

/** HID Usage Page 0x07 (Keyboard/Keypad) — the only page a `&key` action emits. */
const HID_PAGE_KEYBOARD = 7

/** Each line once, in first-seen order (two fragments may need one header). */
const unique = (lines: string[]): string[] => [...new Set(lines)]

/** Devicetree-safe shield slug (lowercase, `_`-joined) — e.g. `nrf52840_test`. */
function shieldSlug(config: ConfigKeymap): string {
    const raw = config.keyboard.id || config.meta.name || 'remappr'
    return (
        raw
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '') || 'remappr'
    )
}

/** Per-visual-row key counts, from geometry (keys are in row-major order). Feeds
 *  the `remappr,keymap` `rows` array + `columns` (its max). */
function visualRowCounts(keys: CanonGeometry[]): number[] {
    const counts: number[] = []
    let curY: number | null = null
    for (const k of keys) {
        const y = Math.round(k.y)
        if (curY === null || y !== curY) {
            counts.push(0)
            curY = y
        }
        counts[counts.length - 1]++
    }
    return counts.length ? counts : [keys.length]
}

/** A `row-gpios`/`col-gpios` property with one `<spec>` per line. */
function gpioProp(
    name: string,
    pins: SourcedPin[],
    role: PinRole,
    book: PinBook,
): string[] {
    if (pins.length === 0) return []
    const rows = pins.map(
        (p) => `\t\t\t<${book.spec(p.raw, ROLE_FLAGS[role], p.path)}>`,
    )
    return [`\t\t${name} =`, `${rows.join(',\n')};`]
}

/** One layer binding → a keymap-dsl action token. Only plain keypress / gap lower
 *  to the default keymap; the config blob carries everything else. */
function actionToken(
    a: CanonAction,
    diag: DiagnosticBag,
    path: (string | number)[],
): string {
    switch (a.type) {
        case 'key_press': {
            if (a.mods && a.mods.length > 0) {
                diag.warn(
                    `A key press with modifiers isn't put in the built-in ` +
                        `keymap; the saved settings file carries it.`,
                    path,
                )
                return '&pass'
            }
            const u = HID_USAGE_BY_CANONICAL.get(a.key)
            if (!u || u.page !== HID_PAGE_KEYBOARD) {
                diag.warn(
                    `The key "${a.key}" isn't a keyboard key, so it isn't put ` +
                        `in the built-in keymap.`,
                    path,
                )
                return '&pass'
            }
            return `&key 0x${u.usage.toString(16).toUpperCase().padStart(2, '0')}`
        }
        case 'transparent':
            return '&pass'
        case 'none':
            return '&block'
        default:
            diag.warn(
                `"${a.type}" isn't put in the built-in keymap; the saved ` +
                    `settings file carries it.`,
                path,
            )
            return '&pass'
    }
}

/** Wrap a flat token stream into visual rows for a readable phandle-array body. */
function chunkByRows(tokens: string[], rowCounts: number[]): string {
    const lines: string[] = []
    let i = 0
    for (const n of rowCounts) {
        lines.push('\t\t\t\t' + tokens.slice(i, i + n).join(' '))
        i += n
    }
    if (i < tokens.length) lines.push('\t\t\t\t' + tokens.slice(i).join(' '))
    return lines.join('\n')
}

function emitLayer(
    layer: CanonLayer,
    index: number,
    rowCounts: number[],
    diag: DiagnosticBag,
): string[] {
    const tokens = layer.bindings.map((b, i) =>
        actionToken(b, diag, ['layers', index, 'bindings', i]),
    )
    return [
        `\t\tlayer_${index} {`,
        `\t\t\tcompatible = "remappr,keymap-layer";`,
        `\t\t\tindex = <${index}>;`,
        `\t\t\tactions = <`,
        chunkByRows(tokens, rowCounts),
        `\t\t\t>;`,
        `\t\t};`,
    ]
}

function storageDefconfig(config: ConfigKeymap): string[] {
    // firmware.remappr.storage was moved here on load (migrateBoardFields).
    const storage = config.board?.storage
    if (storage !== 'zms' && storage !== 'nvs') return []
    const sym =
        storage === 'zms'
            ? 'REMAPPR_SETTINGS_BACKEND_ZMS'
            : 'REMAPPR_SETTINGS_BACKEND_NVS'
    return [
        ``,
        `choice REMAPPR_SETTINGS_BACKEND`,
        `\tdefault ${sym}`,
        `endchoice`,
    ]
}

/** The config as the matrix nodes see it: its first `m` keys (the rest are
 *  off-matrix buttons), with the layers and the transform cut to match. */
function matrixView(config: ConfigKeymap, m: number): ConfigKeymap {
    const n = config.keyboard.keys.length
    if (m === n) return config
    const hw = config.keyboard.hardware
    return {
        ...config,
        keyboard: {
            ...config.keyboard,
            keys: config.keyboard.keys.slice(0, m),
            ...(hw?.transform
                ? { hardware: { ...hw, transform: { ...hw.transform, map: hw.transform.map.slice(0, m) } } }
                : {}),
        },
        layers: config.layers.map((l) => ({ ...l, bindings: l.bindings.slice(0, m) })),
    }
}

/** Personalities whose board may have no key matrix (their inputs are wired
 *  elsewhere), so a board without matrix pins is not a mistake. */
const MATRIX_OPTIONAL = new Set(['mouse', 'joystick', 'dongle'])

/** The key matrix wiring to emit, or null for a board that has none. A
 *  keyboard without matrix pins is an error: `remappr,kbd-matrix` requires
 *  both row-gpios and col-gpios, so that node never builds. */
function planMatrix(
    config: ConfigKeymap,
    diag: DiagnosticBag,
): MatrixWiring | null {
    const wiring = matrixWiring(config, diag)
    if (!wiring) return null
    const nr = wiring.rows.length
    const nc = wiring.cols.length
    const personality = config.node?.personality
    if (nr === 0 && nc === 0 && personality && MATRIX_OPTIONAL.has(personality)) {
        diag.warn(
            `no matrix pins: the ${personality} shield declares no key matrix ` +
                `and no default keymap`,
            ['board', 'matrix'],
        )
        return null
    }
    const where = 'set board.matrix.rows/cols, keyboard.hardware.kscan or keyboard.pins'
    if (nr === 0 && nc === 0)
        diag.error(`no matrix pins: ${where}`, ['board', 'matrix'])
    else if (nr === 0) diag.error(`no row pins: ${where}`, ['board', 'matrix', 'rows'])
    else if (nc === 0)
        diag.error(`no column pins: ${where}`, ['board', 'matrix', 'cols'])
    return wiring
}

/** Where a key's matrix cell was written, for a diagnostic. */
function cellPath(config: ConfigKeymap, i: number): DiagnosticPath {
    if (config.keyboard.keys[i].matrix) return ['keyboard', 'keys', i, 'matrix']
    if (config.keyboard.hardware?.transform)
        return ['keyboard', 'hardware', 'transform', 'map', i]
    return ['keyboard', 'keys', i]
}

type OptionTag = [number, number] | undefined

/** Two choices of one VIA layout option (ANSI vs ISO Enter): only one of them
 *  is on the board, so they share a matrix cell by design. */
const isAlternate = (a: OptionTag, b: OptionTag): boolean =>
    !!a && !!b && a[0] === b[0] && a[1] !== b[1]

/** Every cell must fit the GPIO counts (the firmware build-asserts it) and no
 *  two keys may share one (the second would never be read), unless they are
 *  choices of one layout option.
 *
 *  Returns the position each key's matrix entry reports. The firmware counts
 *  the entries (one per position) and keeps the last of a cell's entries, so
 *  every choice of a shared cell keeps its entry but reports the cell's
 *  default choice (the lowest; VIA's default is choice 0). */
function checkCells(
    config: ConfigKeymap,
    cells: [number, number][],
    wiring: MatrixWiring,
    diag: DiagnosticBag,
): number[] {
    const nr = wiring.rows.length
    const nc = wiring.cols.length
    const keys = config.keyboard.keys
    const byCell = new Map<string, number[]>()
    cells.forEach(([r, c], i) => {
        const path = cellPath(config, i)
        if (nr && r >= nr)
            diag.error(`key ${i} is on row ${r}, but the matrix has ${nr} row GPIO(s)`, path)
        if (nc && c >= nc)
            diag.error(`key ${i} is on column ${c}, but the matrix has ${nc} column GPIO(s)`, path)
        const sharing = byCell.get(`${r},${c}`) ?? []
        byCell.set(`${r},${c}`, [...sharing, i])
        const clash = sharing.find((p) => !isAlternate(keys[p]?.option, keys[i]?.option))
        if (clash === undefined) return
        diag.error(
            `keys ${clash} and ${i} share matrix cell (${r}, ${c}); one of them ` +
                `can never be read`,
            path,
        )
    })
    const reports = cells.map((_, i) => i)
    for (const group of byCell.values()) {
        const choice = (i: number): number => keys[i]?.option?.[1] ?? 0
        const owner = group.reduce((a, b) => (choice(b) < choice(a) ? b : a))
        group.forEach((i) => (reports[i] = owner))
    }
    return reports
}

/** An encoder or slider key is only a matrix key when its wiring says so (an
 *  encoder's push switch). Without that it would get a made-up cell, which can
 *  collide with a real key. Its hardware is declared apart: the rotation in
 *  board.encoders, the wiper in board.sliders, a push switch on its own pin in
 *  board.buttons; the key itself has no engine position to draw yet. */
function checkElements(config: ConfigKeymap, diag: DiagnosticBag): void {
    if (config.keyboard.hardware?.transform) return
    config.keyboard.keys.forEach((k, i) => {
        if (!k.element || k.matrix) return
        const what = k.element === 'encoder' ? 'an encoder' : 'a slider'
        const where = k.element === 'encoder' ? 'board.encoders' : 'board.sliders'
        diag.error(
            `key ${i} is ${what} with no matrix cell. Declare its hardware in ` +
                `${where} (a push switch on its own pin in board.buttons) and ` +
                `give the key a matrix cell only if its switch is in the matrix`,
            ['keyboard', 'keys', i, 'element'],
        )
    })
}

/** The `remappr,kbd-matrix` node with its `input-keymap` child. */
function matrixNode(
    config: ConfigKeymap,
    wiring: MatrixWiring,
    book: PinBook,
    rowCounts: number[],
    diag: DiagnosticBag,
): string[] {
    const diode = wiring.diode
    // col2row: rows are inputs, columns strobe outputs (and vice-versa).
    const rowRole: PinRole = diode === 'col2row' ? 'input' : 'output'
    const colRole: PinRole = diode === 'col2row' ? 'output' : 'input'

    // resolveKeyMatrix falls back to a geometry-derived matrix when no wiring is
    // given; that packing rarely matches the physical row/col gpios, so warn.
    const explicitWiring =
        !!config.keyboard.hardware?.transform ||
        config.keyboard.keys.some((k) => k.matrix)
    if (!explicitWiring)
        diag.warn(
            `matrix cells auto-derived from key geometry — verify each ` +
                `matrix cell against your row/col wiring, or provide ` +
                `keyboard.hardware.transform`,
            ['keyboard', 'hardware', 'transform'],
        )
    checkElements(config, diag)
    const cells = resolveKeyMatrix(config)
    const reports = checkCells(config, cells, wiring, diag)
    const dims = matrixDims(config)
    const bm = config.board?.matrix
    const pollMs = bm?.pollMs
    if (wiring.debouncePressMs !== undefined && bm?.debouncePressMode !== 'defer')
        diag.warn(
            `debounce-press-ms only applies with debouncePressMode "defer"; the ` +
                `default eager mode reports a press on the first active scan`,
            ['board', 'matrix', 'debouncePressMode'],
        )

    // One MATRIX_KEY per position, code = REMAPPR_KB_POS_BASE + position (a
    // layout-option choice reports its cell's default choice). Not the
    // REMAPPR_MATRIX_KEYMAP(CELL...) macro: it is built on FOR_EACH_IDX, which
    // Zephyr caps at 64 arguments, so a 65th key was a dtc syntax error and no
    // TKL or full-size board compiled.
    const cellTokens = cells.map(
        ([r, c], i) => `MATRIX_KEY(${r}, ${c}, REMAPPR_KB_POS_BASE + ${reports[i]})`,
    )
    return [
        `\tkbd_matrix: kbd-matrix {`,
        `\t\tcompatible = "remappr,kbd-matrix";`,
        `\t\tdiode-direction = "${diode}";`,
        ...(pollMs ? [`\t\tpoll-period-ms = <${pollMs}>;`] : []),
        ...(bm?.sleepPollMs ? [`\t\tsleep-poll-period-ms = <${bm.sleepPollMs}>;`] : []),
        ...(bm?.settleUs !== undefined ? [`\t\tsettle-time-us = <${bm.settleUs}>;`] : []),
        ...(bm?.debouncePressMode
            ? [`\t\tdebounce-press-mode = "${bm.debouncePressMode}";`]
            : []),
        ...(wiring.debouncePressMs !== undefined
            ? [`\t\tdebounce-press-ms = <${wiring.debouncePressMs}>;`]
            : []),
        ...(wiring.debounceReleaseMs !== undefined
            ? [`\t\tdebounce-release-ms = <${wiring.debounceReleaseMs}>;`]
            : []),
        ...gpioProp('row-gpios', wiring.rows, rowRole, book),
        ...gpioProp('col-gpios', wiring.cols, colRole, book),
        ``,
        `\t\tkeymap {`,
        `\t\t\tcompatible = "input-keymap";`,
        `\t\t\tkeymap = <`,
        chunkByRows(cellTokens, rowCounts),
        `\t\t\t>;`,
        `\t\t\trow-size = <${wiring.rows.length || dims.rows || 1}>;`,
        `\t\t\tcol-size = <${wiring.cols.length || dims.cols || 1}>;`,
        `\t\t};`,
        `\t};`,
        ``,
    ]
}

/** Layers the app may fill without a reflash when board.maxLayers is not set
 *  (the firmware sizes its layer store from max-layers). */
const DEFAULT_MAX_LAYERS = 4

/** The layer capacity: board.maxLayers, else the authored layers with room to
 *  grow. Equal to the authored count, as before, a one-layer bootstrap could
 *  never take a second layer from the app. */
function maxLayers(config: ConfigKeymap, diag: DiagnosticBag): number {
    const authored = config.layers.length
    const set = config.board?.maxLayers
    if (set === undefined) return Math.max(authored, DEFAULT_MAX_LAYERS)
    if (set < authored)
        diag.error(
            `board.maxLayers ${set} is below the ${authored} layers authored`,
            ['board', 'maxLayers'],
        )
    return Math.max(set, authored)
}

/** A mouse or joystick sizes its button keymap from Kconfig, not max-layers:
 *  board.maxLayers goes to the shield's .conf. Only when set, as the node
 *  engine (and the symbol) may be off in the image. */
function engineLayersConf(config: ConfigKeymap): string[] {
    const set = config.board?.maxLayers
    const p = config.node?.personality
    if (set === undefined || (p !== 'mouse' && p !== 'joystick')) return []
    return ['# Button keymap layers (board.maxLayers).', `CONFIG_REMAPPR_NODE_ENGINE_LAYERS=${set}`, '']
}

/** The `remappr,keymap` node: placement, layer capacity and the default
 *  layers, scanning the matrix node. */
/** How the keymap node's positions are read: from the kbd_matrix scan, or
 *  (a board whose keys are all buttons) from these off-matrix input codes. */
type KeymapSource = { scan: true } | { extraCodes: string[] }

function keymapNode(
    config: ConfigKeymap,
    layout: { rowCounts: number[]; origin: Origin },
    source: KeymapSource,
    diag: DiagnosticBag,
): string[] {
    const { rowCounts, origin } = layout
    const placement = placementTokens(config.keyboard.keys, diag, origin)
    return [
        `\tremappr_keymap: remappr-keymap {`,
        `\t\tcompatible = "remappr,keymap";`,
        ...('scan' in source
            ? [`\t\tscan = <&kbd_matrix>;`]
            : [`\t\textra-input-codes = <${source.extraCodes.join(' ')}>;`]),
        `\t\tcolumns = <${Math.max(1, ...rowCounts)}>;`,
        `\t\trows = <${rowCounts.join(' ')}>;`,
        `\t\tmax-layers = <${maxLayers(config, diag)}>;`,
        `\t\tplacement = <`,
        chunkByRows(placement, rowCounts),
        `\t\t>;`,
        ...config.layers.flatMap((l, i) => emitLayer(l, i, rowCounts, diag)),
        `\t};`,
    ]
}

/** A split half numbers its keys after the sides before it (the TBL_CLUSTER v2
 *  side map), which the firmware decodes only with position forwarding built in;
 *  the blob still picks the forwarding mode at run time. */
const SPLIT_DEFCONFIG = [
    ``,
    `# One half of a split board: side numbering (TBL_CLUSTER v2) needs this.`,
    `config REMAPPR_NODE_BUS_POSITION_FWD`,
    `\tdefault y`,
]

/** One shield: `slug` names it, `origin` is the whole board's, so a split
 *  board's halves lay out on one grid; `split` marks one half of such a board,
 *  `sameImage` the side count of a same-image split (one shield for all). */
function emitShield(
    config: ConfigKeymap,
    slug: string,
    place: { origin: Origin; split: boolean; sameImage?: number; hash: string; sourceClass?: SourceClass; catalog: Catalog; gates: BuildGates },
    diag: DiagnosticBag,
): ExportedFile[] {
    const { origin, split, sameImage, hash, sourceClass } = place
    const SHIELD = slug.toUpperCase()
    checkUnsupported(config, diag)
    const target = boardTarget(config, diag, place.catalog)
    const book = new PinBook(target, diag)
    book.reserve(config.board?.reservedPins ?? [])
    book.reserveController(target.controller?.data.reservedPins ?? [], config.board?.allowReservedPins ?? [])

    // The matrix nodes take the keys before the off-matrix buttons; both lay
    // out from one origin so the drawn board lines up.
    const m = matrixKeyCount(config, diag)
    const mx = matrixView(config, m)
    const rowCounts = visualRowCounts(mx.keyboard.keys)
    const wiring = m > 0 ? planMatrix(mx, diag) : null
    const codes = buttonCodes(config, diag)
    // On a board with no matrix the keymap node's keys are the plain buttons.
    const plain = codes.filter((_, i) => buttonGroups(config)[i] === 'plain')
    const buttonsOnly = m === 0 && plain.length > 0
    const px = buttonsOnly ? matrixView(config, plain.length) : config
    const keyNodes = wiring
        ? [
              ...matrixNode(mx, wiring, book, rowCounts, diag),
              ...keymapNode(mx, { rowCounts, origin }, { scan: true }, diag),
          ]
        : buttonsOnly
          ? keymapNode(
                px,
                { rowCounts: visualRowCounts(px.keyboard.keys), origin },
                { extraCodes: plain },
                diag,
            )
          : []

    // Optional peripheral overlay nodes (empty fragments when unconfigured).
    const adc = new AdcBook(target.soc, diag)
    const frags: PeripheralFragment[] = [
        // The design tool's screen part and battery sense pin, where the board
        // JSON does not describe its own (board.displays / board.battery win).
        // First: a part below may turn a bus back on that the screen turned off.
        ...designParts(config, book, diag),
        emitRgb(config, book, diag),
        emitEncoders(config, book),
        emitSensor(config, book, diag),
        emitBattery(config, book, adc, diag),
        emitStatusLeds(config, book, diag),
        emitPowerOff(config, book),
        emitNodeBus(config, book, diag),
        emitClusterPorts(config, book, diag, sameImage !== undefined),
        emitRadioLink(config, book, diag),
        emitRadioConfig(config, diag),
        emitButtons(config, codes, book),
        ...(buttonsOnly ? [] : [emitButtonPositions(config, codes, origin, diag)]),
        emitSliders(config, adc),
        emitAnalogAxes(config, adc),
        emitInputLayout(config, origin, diag),
        emitHaptic(config, diag),
        emitLedZones(config, diag),
        emitDisplays(config, diag),
        emitUpdate(config, book, diag),
        emitControllerFacts(config, book, diag),
        emitUsbInterfaces(config, book, diag),
        emitSenseEdges(config, target, diag),
        emitIdentity(hash, sourceClass),
        // Last: it marks nodes the emitters above wrote.
        emitSideParts(config, sameImage !== undefined, diag),
    ]

    const overlay: string[] = [
        `/*`,
        ` * ${dtComment(config.meta.name)} — Remappr shield (generated by remappr).`,
        ` *`,
        ` * Drop this directory into a remappr-firmware checkout under`,
        ` * boards/shields/${slug}/ and build with -Dremappr_SHIELD=${slug}. Verify the`,
        ` * row/col GPIO specs against your wiring — remappr derives the matrix`,
        ` * cells from physical key position, not the electrical matrix.`,
        ` *`,
        ` * SPDX-License-Identifier: Apache-2.0`,
        ` */`,
        ``,
        `#include <zephyr/dt-bindings/input/input-event-codes.h>`,
        `#include <zephyr/dt-bindings/input/keymap.h>`,
        `#include <dt-bindings/remappr/keys.h>`,
        `#include <dt-bindings/remappr/layout.h>`,
        `#include <remappr/keymap-tokens.dtsi>`,
        `#include <remappr/behavior-tokens.dtsi>`,
        ...unique([...frags.flatMap((f) => f.includes), ...adc.includes()]),
        ...(keyNodes.length ? [``, `/ {`, ...keyNodes, `};`] : []),
        ...frags.flatMap((f) => (f.nodes.length ? ['', ...f.nodes] : [])),
        ...adc.blocks(),
        ``,
    ]

    const kconfigShield = [
        `config SHIELD_${SHIELD}`,
        `\tdef_bool $(shields_list_contains,${slug})`,
        ``,
    ].join('\n')

    const kconfigDefconfig = [
        `if SHIELD_${SHIELD}`,
        ``,
        `# The matrix + keymap drivers auto-enable from devicetree; the input`,
        `# subsystem itself must be on.`,
        `config INPUT`,
        `\tdefault y`,
        ...frags.flatMap((f) => f.kconfig),
        ...storageDefconfig(config),
        ...(split ? SPLIT_DEFCONFIG : []),
        ...(sameImage !== undefined && sameImage !== 2
            ? [``, `# A same-image split of ${sameImage} sides (§5.3).`, `config REMAPPR_KB_CLUSTER_SIDES`, `\tdefault ${sameImage}`]
            : []),
        ``,
        `endif # SHIELD_${SHIELD}`,
        ``,
    ].join('\n')

    const dir = `boards/shields/${slug}`
    const conf = [
        ...usbIdsConf(config, !!target.socEntry?.usb),
        ...functionsConf(config, diag),
        ...tuningConf(config, target, diag),
        ...engineLayersConf(config),
        ...(place.gates.conf.length ? ['# What the config uses (derived by board-gen).', ...place.gates.conf, ''] : []),
    ]
    return [
        { filename: `${dir}/${slug}.overlay`, mime: 'text/plain', content: overlay.join('\n') },
        { filename: `${dir}/Kconfig.shield`, mime: 'text/plain', content: kconfigShield },
        { filename: `${dir}/Kconfig.defconfig`, mime: 'text/plain', content: kconfigDefconfig },
        // Zephyr merges a shield's <name>.conf into the image's configuration.
        ...(conf.length ? [{ filename: `${dir}/${slug}.conf`, mime: 'text/plain', content: conf.join('\n') }] : []),
    ]
}

/** The screen (keyboard.parts) and battery sense pin (keyboard.hardware.battery)
 *  the design tool places, as fragments; none where the board JSON has its own
 *  board.displays / board.battery, which the generator writes instead. */
function designParts(config: ConfigKeymap, book: PinBook, diag: DiagnosticBag): PeripheralFragment[] {
    const out: PeripheralFragment[] = []
    if (!config.board?.displays?.length) {
        const screen = emitScreen(config, 'remappr', diag, '\t', book)
        out.push({ ...screen, kconfig: screenKconfig(config, screen.nodes.length > 0) })
    }
    if (!config.board?.battery) {
        out.push({ ...emitPartBattery(config, 'remappr', diag, '\t'), kconfig: [] })
    }
    return out
}

/** The chosen screen is a display part like board.displays; its bus driver
 *  comes on with it. */
function screenKconfig(config: ConfigKeymap, written: boolean): string[] {
    const bus = config.keyboard.parts?.find((p) => p.display)?.display?.bus
    if (!written || !bus) return []
    return [
        ``,
        `# The screen (zephyr,display).`,
        ...SCREEN_DEFCONFIG,
        `config ${bus === 'spi' ? 'SPI' : 'I2C'}`,
        `\tdefault y`,
    ]
}

/** One shield, or one per side of a split board (§3.6): `<slug>_left`,
 *  `<slug>_right`, `<slug>_side2`…, and the build recipe for them. */
function emitBoard(raw: ConfigKeymap, diag: DiagnosticBag, opts?: CompileOptions): ExportedFile[] {
    const sourceClass = opts?.sourceClass
    const catalog = opts?.catalog ?? getBuiltinCatalog()
    // One identity for the whole product, whichever side a shield is.
    const hash = hardwareHash(raw)
    const config = lowerCommunication(raw, boardTarget(raw, new DiagnosticBag(), catalog), diag)
    const slug = shieldSlug(config)
    const origin = layoutOrigin(config.keyboard.keys)
    const facts = opts?.buildFacts ?? BUILTIN_BUILD_FACTS
    const gates = buildGates(config, facts, diag)
    const place = { origin, hash, sourceClass, catalog, gates }
    const recipe = { hash, catalog, facts, gates }
    const extra = config.node?.functions?.find((f) => f !== 'keyboard')
    if (extra && (config.board?.sides?.length || config.keyboard.keys.some((k) => k.side !== undefined))) {
        diag.error(
            `a split board cannot have a ${extra} yet: each half is its own node, and node.functions cannot say ` +
                `which half has it. Remove "${extra}" from the list, or build the half as a board of its own`,
            ['node', 'functions'],
        )
        return []
    }
    const same = sameImageView(config, diag)
    if (same)
        return withRecipe(
            [[same.config, slug, 'main']],
            emitShield(same.config, slug, { ...place, split: true, sameImage: same.sides }, diag),
            config,
            recipe,
            diag,
        )
    const views = sideViews(config, diag)
    if (views.length === 0)
        return withRecipe(
            [[config, slug, 'main']],
            emitShield(config, slug, { ...place, split: false }, diag),
            config,
            recipe,
            diag,
        )
    const shields = views.map((v) => [v.config, `${slug}_${sideSuffix(v.side)}`, sideSuffix(v.side)] as const)
    return withRecipe(
        shields,
        shields.flatMap(([c, s]) => emitShield(c, s, { ...place, split: true }, diag)),
        config,
        recipe,
        diag,
    )
}

/** The keyboard's USB mouse interface (snippet remappr-hid-mouse) on the image
 *  facing the host, when the keymap drives a pointer or board.usb.interfaces
 *  names it. A follower forwards pointer actions; it needs none. */
function pointerSnippet(c: ConfigKeymap, gates: BuildGates, facts: BuildFacts, diag: DiagnosticBag): string[] {
    if ((c.node?.personality ?? 'keyboard') !== 'keyboard' || c.node?.role === 'follower') return []
    // The pointer function brings its interface and all it needs.
    if (nodeFunctions(c.node).includes('pointer')) return []
    const written = c.board?.usb?.interfaces
    const named = written?.some((w) => (typeof w === 'string' ? w === 'mouse' : w.name === 'mouse' && w.enabled !== false))
    if (gates.pointer && written && !named)
        diag.error(
            'the keymap moves the pointer or clicks a mouse button, but board.usb.interfaces leaves out "mouse"',
            ['board', 'usb', 'interfaces'],
        )
    if (!gates.pointer && !named) return []
    if (facts.snippets && !facts.snippets.includes('remappr-hid-mouse'))
        diag.error('the firmware has no snippet "remappr-hid-mouse" (build-facts.json): build a newer firmware', ['board'])
    return ['remappr-hid-mouse']
}

/** build.json (track J1): per image, what `west build` needs. The firmware's
 *  tools/recipe/build_from_json.py turns it into the command. A coprocessor
 *  (communication.wireless.coproc) is one more image, with no shield. The
 *  memory maps the images name are copied into the bundle (J4). */
function withRecipe(
    shields: readonly (readonly [ConfigKeymap, string, string])[],
    files: ExportedFile[],
    config: ConfigKeymap,
    opts: { hash: string; catalog: Catalog; facts: BuildFacts; gates: BuildGates },
    diag: DiagnosticBag,
): ExportedFile[] {
    const maps = new Map<string, FlashmapFile>()
    const recipeOf = (c: ConfigKeymap, name: string, preset: string) => {
        // The shield already reported what is wrong with the controller.
        const target = boardTarget(c, new DiagnosticBag(), opts.catalog)
        const { file, ...r } = updateRecipe(c, target, diag, { name, preset, ...opts })
        if (file) maps.set(file.filename, file)
        return { board: target.board ?? '', ...r }
    }
    const images: Record<string, unknown>[] = shields.map(([c, shield, name]) => {
        const preset = c.node?.personality ?? 'keyboard'
        const { board, ...r } = recipeOf(c, name, preset)
        return {
            name,
            app: 'app/remappr',
            board,
            preset,
            shield,
            snippets: [...radioSnippets(c, opts.facts.snippets, diag), ...pointerSnippet(c, opts.gates, opts.facts, diag)],
            extraConf: [],
            ...r,
        }
    })
    const coproc = config.communication?.wireless?.coproc
    if (coproc) {
        const c: ConfigKeymap = {
            ...config,
            board: { controller: coproc.controller, ...(config.board?.hwId ? { hwId: config.board.hwId } : {}) },
            communication: undefined,
        }
        const { board, ...r } = recipeOf(c, 'coproc', 'coproc')
        images.push({ name: 'coproc', app: 'app/remappr', board, preset: 'coproc', snippets: [], extraConf: [], ...r })
    }
    if (images.some((i) => !i.board)) {
        diag.warn('no controller board: build.json leaves the board target empty', ['board', 'controller'])
    }
    const recipe = JSON.stringify({ format: 1, images }, null, 2) + '\n'
    return [
        ...files,
        { filename: 'build.json', mime: 'application/json', content: recipe },
        ...[...maps.values()].map((m) => ({ filename: m.filename, mime: 'text/plain', content: m.content })),
    ]
}

export const remapprBoardCompiler: KeymapCompiler = {
    target: 'remappr-board',
    compile: (config, opts) => runCompile(migrateBoardFields(config), emitBoard, opts),
}

registerCompiler(remapprBoardCompiler)
