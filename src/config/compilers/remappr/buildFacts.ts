// What board-gen must know about the firmware it writes a bundle for: the
// firmware's app/remappr/build-facts.json (json-config-coverage-plan,
// phase 1). buildFacts.json is a copy of it for callers with no firmware
// tree (the app); remappr-board-gen --fw <dir> reads the tree's own.
import builtin from './buildFacts.json'

export interface BuildFacts {
    format: 1
    /** CONFIG_REMAPPR_DEVICE_CONFIG_MAX_BYTES per preset: the config slot of the
     *  memory map must hold it (asserted in the firmware's device_config.c).
     *  Keys: a preset, `keyboard+node-bus`, and `default` for the rest. */
    configBytes: Record<string, number>
    /** The firmware's snippets (snippets/<name>/snippet.yml). */
    snippets?: string[]
    /** Pool sizes board-gen may raise for a config that needs more (buildGates):
     *  each Kconfig symbol's default and the top of its range. */
    capacities?: Record<string, { default: number; max: number }>
    /** The behavior options (REMAPPR_BH_<name>) a mouse or joystick's standard engine
     *  builds by default; a keyboard builds those recommended for it. */
    presetBehaviors?: Record<string, string[]>
}

export const BUILTIN_BUILD_FACTS = builtin as BuildFacts

/** Parses a build-facts.json; throws on a format this package does not read. */
export function parseBuildFacts(text: string): BuildFacts {
    const f = JSON.parse(text) as BuildFacts
    if (f?.format !== 1) throw new Error(`build-facts.json format ${String(f?.format)}, this board-gen reads 1`)
    if (typeof f.configBytes?.default !== 'number') throw new Error('build-facts.json: configBytes.default missing')
    return f
}

/** The largest config an image of `preset` accepts, in bytes. */
export function configBytesFor(facts: BuildFacts, preset: string, nodeBus: boolean): number {
    const b = facts.configBytes
    return (nodeBus ? b[`${preset}+node-bus`] : undefined) ?? b[preset] ?? b.default
}

/** The size of config_a_partition in a memory map overlay; undefined when the
 *  map defines none. */
export function configSlotBytes(map: string): number | undefined {
    const m = /config_a_partition:[^{]*\{[^}]*?reg\s*=\s*<\s*\S+\s+(?:DT_SIZE_K\((\d+)\)|(0x[0-9a-fA-F]+|\d+))\s*>/.exec(map)
    if (!m) return undefined
    return m[1] !== undefined ? Number(m[1]) * 1024 : Number(m[2])
}
