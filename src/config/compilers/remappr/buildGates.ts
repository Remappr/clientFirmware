// pattern-check: skip — pure derivation from the compiled blob to Kconfig lines; no abstraction.
//
// Build gates and capacities board-gen derives from what the file uses
// (device JSON v2 plan, phase 2; gaps 1-3, 9, 11): never written in the file.
// Raise only: a behavior, family or feature the config uses is turned on, and
// a pool the config needs more of is raised past the firmware's default. Nothing
// is turned off or lowered, so the app can still push what the image builds by
// default without a reflash.
//
// The counts are the blob's own (measureRemapprUsage, the same count a push
// makes), the behaviors its records' types.
//
// UNSUPPORTED is the other direction: what no gate can turn on, because the
// image has no code behind it. Those are errors, not a device that ignores them.
import { catalogById } from '../../../clients/remappr/behaviorCatalog'
import { DiagnosticBag, type DiagnosticPath, formatPath } from '../../diagnostics'
import { nodeFunctions } from '../../positions'
import type { ConfigKeymap, NodeFunction } from '../../types'
import { TableId } from './blobWriter'
import { matrixWiring } from './boardMatrix'
import type { BuildFacts } from './buildFacts'
import { readBlobFrames, readRecordTable } from './decode'
import { buildRemapprBlob } from './index'
import { Resource } from './usage'

/** Pools a config fills, by (table, resource): the keyboard's symbol, then a
 *  mouse or joystick node engine's. */
const POOLS: readonly [number, number, string | undefined, string | undefined][] = [
    [TableId.Behavior, Resource.Primary, 'REMAPPR_KB_CFG_BEHAVIORS', 'REMAPPR_NODE_ENGINE_CFG_BEHAVIORS'],
    [TableId.Subs, Resource.Primary, 'REMAPPR_KB_CFG_SUBS', 'REMAPPR_NODE_ENGINE_CFG_SUBS'],
    [TableId.Poshold, Resource.Children, 'REMAPPR_KB_CFG_TRIGGER_POSITIONS', 'REMAPPR_NODE_ENGINE_CFG_TRIGGER_POSITIONS'],
    [TableId.Macro, Resource.Primary, 'REMAPPR_KB_CFG_MACROS', 'REMAPPR_NODE_ENGINE_CFG_MACROS'],
    [TableId.Macro, Resource.Children, 'REMAPPR_KB_CFG_MACRO_STEPS', 'REMAPPR_NODE_ENGINE_CFG_MACRO_STEPS'],
    [TableId.Combo, Resource.Primary, 'REMAPPR_KB_CFG_COMBOS', 'REMAPPR_NODE_ENGINE_CFG_COMBOS'],
    [TableId.Combo, Resource.Primary, 'REMAPPR_BEHAVIOR_COMBO_MAX', 'REMAPPR_BEHAVIOR_COMBO_MAX'],
    [TableId.Combo, Resource.Children, 'REMAPPR_KB_CFG_COMBO_POSITIONS', 'REMAPPR_NODE_ENGINE_CFG_COMBO_POSITIONS'],
    [TableId.Conditional, Resource.Primary, 'REMAPPR_KB_CFG_CONDITIONALS', 'REMAPPR_NODE_ENGINE_CFG_CONDITIONALS'],
    [TableId.Conditional, Resource.Children, 'REMAPPR_KB_CFG_CONDITIONAL_IFS', 'REMAPPR_NODE_ENGINE_CFG_CONDITIONAL_IFS'],
    [TableId.KeyOverride, Resource.Primary, 'REMAPPR_KB_CFG_KEY_OVERRIDES', 'REMAPPR_NODE_ENGINE_CFG_KEY_OVERRIDES'],
    [TableId.Leader, Resource.Primary, 'REMAPPR_KB_CFG_LEADERS', 'REMAPPR_NODE_ENGINE_CFG_LEADERS'],
    [TableId.Leader, Resource.Children, 'REMAPPR_KB_CFG_LEADER_USAGES', 'REMAPPR_NODE_ENGINE_CFG_LEADER_USAGES'],
    [TableId.AltRepeat, Resource.Primary, 'REMAPPR_BEHAVIOR_ALT_REPEAT_PAIRS', 'REMAPPR_BEHAVIOR_ALT_REPEAT_PAIRS'],
]

/** Rule-table families a mouse or joystick's standard engine leaves out
 *  (firmware app/remappr/src/node/engine/Kconfig); a keyboard builds them. */
const NODE_FAMILIES: readonly [number, string][] = [
    [TableId.Combo, 'REMAPPR_BEHAVIOR_COMBOS'],
    [TableId.Conditional, 'REMAPPR_BEHAVIOR_CONDITIONALS'],
    [TableId.KeyOverride, 'REMAPPR_BEHAVIOR_KEY_OVERRIDES'],
]

export interface BuildGates {
    /** Kconfig assignments for the shield's .conf. */
    conf: string[]
    /** The keymap drives a pointer: the keyboard's USB mouse interface
     *  (snippet remappr-hid-mouse) on the image facing the host. */
    pointer: boolean
}

const NONE: BuildGates = { conf: [], pointer: false }

/** The gates and capacities `config` needs on a `personality` image. */
export function buildGates(config: ConfigKeymap, facts: BuildFacts, diag: DiagnosticBag): BuildGates {
    const personality = config.node?.personality ?? 'keyboard'
    const node = personality === 'mouse' || personality === 'joystick'
    if (!node && personality !== 'keyboard') return NONE
    const { blob, usage } = buildRemapprBlob(config, { configVersion: 1 })
    const frames = readBlobFrames(blob)
    const types = new Set<number>()
    for (const id of [TableId.Behavior, TableId.Subs]) {
        const f = frames.frames.find((t) => t.id === id)
        for (const r of (f && readRecordTable(blob, f)) ?? []) types.add(r.type)
    }
    const used = (table: number, resource: number): number =>
        usage.resources.find((u) => u.table === table && u.resource === resource)?.used ?? 0

    const conf: string[] = []
    const set = (sym: string, value: string | number): void => {
        const line = `CONFIG_${sym}=${value}`
        if (!conf.includes(line)) conf.push(line)
    }
    let pointer = false
    for (const t of [...types].sort((a, b) => a - b)) {
        const b = catalogById(t)
        if (!b) continue
        if (b.requires.includes('pointer') && personality === 'keyboard') pointer = true
        // A keyboard starts from the behaviors recommended for it; a mouse or
        // joystick's standard engine from a short list, so name each one.
        // The Kconfig option is named after the keymap token (gen_behaviors.py).
        const option = `REMAPPR_BH_${b.name.toUpperCase()}`
        const built = node ? facts.presetBehaviors?.[personality]?.includes(option) : b.recommendedFor.includes('keyboard')
        if (!built) set(option, 'y')
    }
    if (node) for (const [table, sym] of NODE_FAMILIES) if (used(table, Resource.Primary) > 0) set(sym, 'y')
    if (used(TableId.Autocorrect, Resource.Primary) > 0) set('REMAPPR_AUTOCORRECT', 'y')

    const caps = facts.capacities ?? {}
    const raise = (sym: string | undefined, n: number, path: (string | number)[]): void => {
        const cap = sym ? caps[sym] : undefined
        if (!sym || !cap || n <= cap.default) return
        if (n > cap.max) diag.error(`the config needs ${n} of ${sym}, the firmware builds at most ${cap.max}`, path)
        set(sym, Math.min(n, cap.max))
    }
    for (const [table, resource, kb, nd] of POOLS) raise(node ? nd : kb, used(table, resource), [])
    // board.maxLayers is written as it is (engineLayersConf); else the layers it has.
    if (node && config.board?.maxLayers === undefined) raise('REMAPPR_NODE_ENGINE_LAYERS', config.layers.length, ['layers'])
    raise('REMAPPR_SCREEN_DISPLAYS_MAX', config.board?.displays?.length ?? 0, ['board', 'displays'])
    return { conf, pointer }
}

interface UnsupportedFeature {
    feature: string
    /** The nodes that cannot run it, by their functions (a dongle, with none, is not asked). */
    on: (functions: readonly NodeFunction[]) => boolean
    /** Where the JSON asks for it, or undefined when it does not. */
    asks: (c: ConfigKeymap) => DiagnosticPath | undefined
    /** Why it does nothing there, and what to do instead. */
    message: string
}

const noKeyboard = (f: readonly NodeFunction[]): boolean => !f.includes('keyboard')

/** The first layer entry `find` picks out, as a path under `layers`. */
function inLayers(
    c: ConfigKeymap,
    field: 'encoders' | 'sliders' | 'bindings',
    find: (l: ConfigKeymap['layers'][number]) => number | undefined,
): DiagnosticPath | undefined {
    for (const [li, l] of c.layers.entries()) {
        const i = find(l) ?? -1
        if (i >= 0) return ['layers', li, field, i]
    }
    return undefined
}

/** What an image has no code for. Delete an entry when the firmware runs the
 *  feature on that image (firmware docs/plans/composable-node-plan.md). */
const UNSUPPORTED: readonly UnsupportedFeature[] = [
    {
        feature: 'an encoder binding with no encoder',
        on: noKeyboard,
        // Any slot, a transparent one too: it is a table entry all the same.
        asks: (c) => inLayers(c, 'encoders', (l) => l.encoders?.findIndex((e, i) => !!e && i >= (c.board?.encoders?.length ?? 0))),
        message: 'it refuses a config that names more encoders than it has. Add the encoder\'s pins in board.encoders, or remove the slot',
    },
    {
        feature: 'a pointer sensor',
        on: (f) => !f.includes('pointer'),
        asks: (c) => (c.board?.sensor ? ['board', 'sensor'] : undefined),
        message: 'its motion is dropped. Remove it, add "pointer" to a keyboard\'s node.functions, or set node.personality to "mouse"',
    },
    {
        feature: 'an analog axis',
        on: (f) => !f.includes('gamepad'),
        asks: (c) => (c.board?.analogAxes ? ['board', 'analogAxes'] : undefined),
        message: 'nothing reads it. Remove it, add "gamepad" to a keyboard\'s node.functions, or set node.personality to "joystick"',
    },
    {
        feature: 'a slider binding with no slider',
        on: noKeyboard,
        asks: (c) => inLayers(c, 'sliders', (l) => l.sliders?.findIndex((s, i) => !!s && i >= (c.board?.sliders?.length ?? 0))),
        message: 'it refuses a config that names more sliders than it has. Add the slider\'s input in board.sliders, or remove the binding',
    },
    {
        feature: 'a key matrix',
        on: noKeyboard,
        asks: (c) => {
            const w = matrixWiring(c, new DiagnosticBag())
            // The list's own path: each pin's ends in its index.
            return (w?.rows[0] ?? w?.cols[0])?.path.slice(0, -1)
        },
        message: 'it reads only buttons on their own pins. Wire each one in board.buttons, or set node.personality to "keyboard"',
    },
]

/** An error for each feature the JSON asks for that its image cannot run. */
export function checkUnsupported(config: ConfigKeymap, diag: DiagnosticBag): void {
    const image = config.node?.personality ?? 'keyboard'
    const functions = nodeFunctions(config.node)
    for (const u of UNSUPPORTED) {
        const path = functions.length && u.on(functions) ? u.asks(config) : undefined
        if (path) diag.error(`${u.feature} (${formatPath(path)}) does not work on this ${image} node: ${u.message}`, path)
    }
}
