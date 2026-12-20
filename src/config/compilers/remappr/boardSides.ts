// Pattern check: no GoF pattern (-) — rejected — pure functions slicing one config into per-side views; one caller (board.ts).
//
// A split board (universal device model §3.6) is one product JSON: every key
// carries the `side` it is wired to and `board.sides` lists each side's own
// board fields over the shared ones. Board-gen builds one shield per side, each
// half its own image serving its own layout (the §7.6 heterogeneous path: the
// app composes the halves with each member's position_base). A same-image split
// (§5.2, D7 part 4) is keys carrying `side` with no `board.sides`: one shield,
// one shared board describing one half, every side the same size; its parts
// tagged `side` are held back on the other half (boardLink emitSideParts).

import type { DiagnosticBag } from '../../diagnostics'
import type { PeripheralFragment } from './boardHardware'
import type { BoardSide, ConfigBoard, ConfigClusterSide, ConfigKeymap } from '../../types'

/** The shield-name suffix of a cluster side: left, right, then side2, side3… */
export const sideSuffix = (side: number): string => ['left', 'right'][side] ?? `side${side}`

/** One side's config, cut from the whole board. */
export interface SideView {
    side: number
    config: ConfigKeymap
}

/** Every key on a listed side, and the sides in ascending runs: the cluster
 *  numbers each side's positions after the sides before it (TBL_CLUSTER v2),
 *  so one blob addresses both halves only when the keys are in that order. */
function checkKeySides(config: ConfigKeymap, known: Set<number>, diag: DiagnosticBag): void {
    let last = -1
    config.keyboard.keys.forEach((k, i) => {
        const path = ['keyboard', 'keys', i, 'side']
        if (k.side === undefined || !known.has(k.side)) {
            diag.error(`key ${i} is on no side of board.sides`, path)
            return
        }
        if (k.side < last)
            diag.error(
                `key ${i} (side ${k.side}) follows a side ${last} key: keys must be ` +
                    `grouped by side, in ascending side order`,
                path,
            )
        last = Math.max(last, k.side)
    })
}

/** One side's view: its keys (with the layers and the electrical transform cut
 *  to match), its board fields over the shared ones, and the role its ports
 *  give it (a side with an upstream port is a follower). */
function sideView(
    config: ConfigKeymap,
    shared: ConfigBoard,
    entry: BoardSide,
    diag: DiagnosticBag,
): SideView {
    const { side, ...own } = entry
    const keys = config.keyboard.keys
    const idx = keys.flatMap((k, i) => (k.side === side ? [i] : []))
    const transform = config.keyboard.hardware?.transform
    const board: ConfigBoard = { ...shared, ...own }
    // A button names its key by whole-board index; the half counts its own.
    if (board.buttons)
        board.buttons = board.buttons.map((b, i) => {
            const key = idx.indexOf(b.key)
            if (key < 0)
                diag.error(`button ${i} is key ${b.key}, which is not on side ${side}`, [
                    'board',
                    'buttons',
                    i,
                    'key',
                ])
            return { ...b, key: Math.max(key, 0) }
        })
    const upstream = (board.nodeBus ?? []).some((p) => p.direction === 'upstream')
    return {
        side,
        config: {
            ...config,
            keyboard: {
                ...config.keyboard,
                keys: idx.map((i) => keys[i]),
                ...(transform
                    ? {
                          hardware: {
                              ...config.keyboard.hardware,
                              transform: { ...transform, map: idx.map((i) => transform.map[i]) },
                          },
                      }
                    : {}),
            },
            layers: config.layers.map((l) => ({
                ...l,
                bindings: idx.flatMap((i) => (i < l.bindings.length ? [l.bindings[i]] : [])),
            })),
            board,
            node: { ...config.node, role: upstream ? 'follower' : 'coordinator' },
        },
    }
}

/** The per-side views of a split board, in ascending side order; none for a
 *  board without `board.sides` (it builds as one shield). */
export function sideViews(config: ConfigKeymap, diag: DiagnosticBag): SideView[] {
    const { sides = [], ...shared }: ConfigBoard = config.board ?? {}
    if (sides.length === 0) return []
    const known = new Set<number>()
    sides.forEach((s, i) => {
        if (known.has(s.side)) diag.error(`side ${s.side} is listed twice`, ['board', 'sides', i])
        known.add(s.side)
    })
    checkKeySides(config, known, diag)
    return [...sides].sort((a, b) => a.side - b.side).map((s) => sideView(config, shared, s, diag))
}

/** A same-image split (§5.2): keys carry `side`, `board.sides` is absent and
 *  one shared board describes one half. Its one view is side 0's keys and
 *  layers, with every part (a part tagged with a side is held back on the
 *  other half) and no fixed role: the halves elect. `sides` is how many. */
export function sameImageView(
    config: ConfigKeymap,
    diag: DiagnosticBag,
): (SideView & { sides: number }) | undefined {
    const keys = config.keyboard.keys
    if ((config.board?.sides ?? []).length > 0 || !keys.some((k) => k.side !== undefined))
        return undefined
    const counts = new Map<number, number>()
    keys.forEach((k) => {
        if (k.side !== undefined) counts.set(k.side, (counts.get(k.side) ?? 0) + 1)
    })
    const known = new Set([...counts.keys()].filter((s) => s < counts.size))
    checkKeySides(config, known, diag)
    if (known.size !== counts.size)
        diag.error(`a same-image split numbers its sides 0, 1, … with none missing`, [
            'keyboard',
            'keys',
        ])
    if (new Set(counts.values()).size > 1)
        diag.error(
            `every side of a same-image split has the same keys (one image scans one ` +
                `matrix): ${[...counts].map(([s, n]) => `side ${s} has ${n}`).join(', ')}`,
            ['keyboard', 'keys'],
        )
    if (config.node?.role !== undefined)
        diag.error(`a same-image split elects its coordinator: leave node.role out`, [
            'node',
            'role',
        ])
    if ((config.board?.nodeBus ?? []).length > 0)
        diag.error(
            `two same-image halves cannot both face down a node-bus port: use board.clusterPorts`,
            ['board', 'nodeBus'],
        )
    const view = sideView(config, config.board ?? {}, { side: 0 }, diag)
    const { role: _elected, ...node } = view.config.node ?? {}
    return { ...view, config: { ...view.config, node }, sides: counts.size }
}

/** A side of `n` positions as the firmware reports a node (one row of up to
 *  255, then more rows), so the side's span (rows × cols) holds that half. */
function sideGrid(n: number): { rows: number; cols: number } {
    const cols = Math.min(n, 255)
    return { rows: cols ? Math.ceil(n / cols) : 0, cols }
}

/** The TBL_CLUSTER v2 side map (§5.3) a split board implies: each side's keys,
 *  encoders and sliders, in ascending side order. */
function derivedClusterSides(config: ConfigKeymap): ConfigClusterSide[] {
    const { sides = [], ...shared }: ConfigBoard = config.board ?? {}
    return [...sides]
        .sort((a, b) => a.side - b.side)
        .map((s) => ({
            side: s.side,
            ...sideGrid(config.keyboard.keys.filter((k) => k.side === s.side).length),
            encoders: (s.encoders ?? shared.encoders ?? []).length,
            sliders: (s.sliders ?? shared.sliders ?? []).length,
        }))
}

const sideKey = (s: ConfigClusterSide): string =>
    `${s.side}:${s.rows * s.cols}:${s.encoders ?? 0}:${s.sliders ?? 0}`

/** The side map for the blob: node.clusterSides when written, else the one
 *  board.sides implies; a written map that disagrees with board.sides warns. */
export function clusterSidesFor(
    config: ConfigKeymap,
    diag: DiagnosticBag,
): ConfigClusterSide[] | undefined {
    const written = config.node?.clusterSides
    if (!config.board?.sides?.length) return written
    const derived = derivedClusterSides(config)
    if (!written) return derived
    if (written.map(sideKey).join() !== derived.map(sideKey).join())
        diag.warn(
            'node.clusterSides disagrees with board.sides (keys, encoders or sliders ' +
                'per side); the written map is used',
            ['node', 'clusterSides'],
        )
    return written
}

/** Parts held back on the other half of a same-image split (§5.2, D7 part 4):
 *  each tagged part's node gets zephyr,deferred-init and one remappr,side-parts
 *  node lists them by side, so the firmware starts one list once it knows its
 *  side. The labels are the ones the encoder, slider and sensor emitters write. */
export function emitSideParts(
    config: ConfigKeymap,
    sameImage: boolean,
    diag: DiagnosticBag,
): PeripheralFragment {
    const b = config.board ?? {}
    const tagged = [
        ...(b.encoders ?? []).map((e, i) => ({ side: e.side, label: `qdec_${i}`, path: ['encoders', i] })),
        ...(b.sliders ?? []).map((s, i) => ({ side: s.side, label: `slider_${i}`, path: ['sliders', i] })),
        { side: b.sensor?.side, label: 'remappr_sensor', path: ['sensor'] },
    ].filter((p) => p.side !== undefined)
    if (tagged.length === 0) return { includes: [], nodes: [], kconfig: [] }
    if (!sameImage) {
        tagged.forEach((p) =>
            diag.error(`a part's "side" is for a same-image split: the keys carry "side"`, [
                'board',
                ...p.path,
                'side',
            ]),
        )
        return { includes: [], nodes: [], kconfig: [] }
    }
    const list = (side: string): string[] => {
        const labels = tagged.filter((p) => p.side === side).map((p) => `&${p.label}`)
        return labels.length ? [`\t\t${side} = <${labels.join(' ')}>;`] : []
    }
    return {
        includes: [],
        nodes: [
            ...tagged.flatMap((p) => [`&${p.label} {`, `\tzephyr,deferred-init;`, `};`, ``]),
            `/ {`,
            `\tside_parts {`,
            `\t\tcompatible = "remappr,side-parts";`,
            ...list('left'),
            ...list('right'),
            `\t};`,
            `};`,
        ],
        kconfig: [],
    }
}
