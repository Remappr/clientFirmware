// Pattern check: Facade (Tier 1) — applied — `service.device` of a keyboard with a pointer or a gamepad: the device-document shape the settings panels take, over the keyboard's own node draft and save.
//
// A keyboard keeps its pointer and gamepad settings in `node.mouse` and
// `node.joystick` of the config its keymap is in. This view stages into that
// one draft and saves with that one commit; it holds nothing itself.
import type { ConfigNode } from '../../config'
import { type ConfigDevice, DeviceConfigSchema } from '../../config/device'
import { ProtocolError } from '../../errors'
import type { DeviceConfigApi } from '../../service'

const SECTIONS = ['mouse', 'joystick'] as const
/** Kept with the rest of the keyboard's config, or not a keyboard's at all. */
const OTHERS = ['actionBindings', 'dongle', 'radio', 'sensor', 'power', 'displays', 'update'] as const

/** What the view needs of the keyboard service. */
export interface NodeSettingsHost {
    readonly name: string
    readonly writable: boolean
    /** The node config with the staged edits, and as last saved. */
    staged(): ConfigNode
    saved(): { node: ConfigNode; configVersion: number; stored: boolean }
    /** Stage; throws on a read-only view. */
    stage(patch: Partial<ConfigNode>): void
    commit(): Promise<void>
    /** Every edit, discard and save of the keyboard's config. */
    onChanged(cb: () => void): () => void
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The pointer and gamepad settings of `node`; one that sets nothing is left out. */
function settingsOf(node: ConfigNode): Pick<ConfigDevice, 'mouse' | 'joystick'> {
    return structuredClone(
        Object.fromEntries(
            SECTIONS.flatMap((s) => (Object.keys(node[s] ?? {}).length ? [[s, node[s]]] : [])),
        ),
    )
}

const documentOf = (name: string, node: ConfigNode): ConfigDevice => ({
    schemaVersion: 1,
    kind: 'remappr.device',
    meta: { name },
    personality: 'keyboard',
    ...settingsOf(node),
})

/** Refuse pointer or gamepad settings out of range, when `next` changed them
 *  from `saved` (what the device already holds is not judged). */
export function checkNodeSettings(next: ConfigNode, saved: ConfigNode): void {
    if (same(settingsOf(next), settingsOf(saved))) return
    const parsed = DeviceConfigSchema.safeParse(documentOf('', next))
    if (parsed.success) return
    throw new ProtocolError(
        `The config was not saved: ${parsed.error.issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ')}`,
    )
}

export function buildNodeSettingsApi(host: NodeSettingsHost): DeviceConfigApi {
    const set = (config: ConfigDevice): void => {
        const other = OTHERS.find((s) => config[s] !== undefined)
        if (other) throw new ProtocolError(`A keyboard's ${other} settings are not in its pointer and gamepad document`)
        const now = settingsOf(host.staged())
        const next = settingsOf(config)
        // An emptied section is staged as {}: undefined would only drop the edit.
        const changed = SECTIONS.filter((s) => !same(now[s], next[s]))
        if (changed.length) host.stage(Object.fromEntries(changed.map((s) => [s, next[s] ?? {}])))
    }
    return {
        personality: 'keyboard',
        writable: host.writable,
        read: async () => {
            const { node, configVersion, stored } = host.saved()
            return { config: documentOf(host.name, node), configVersion, stored }
        },
        // The keyboard has one config: this saves its staged keymap edits too.
        write: async (config) => {
            set(config)
            await host.commit()
            return host.saved().configVersion
        },
        ...(host.writable
            ? {
                  draft: {
                      get: () => documentOf(host.name, host.staged()),
                      set,
                      onChanged: (cb: (config: ConfigDevice) => void) =>
                          host.onChanged(() => cb(documentOf(host.name, host.staged()))),
                  },
              }
            : {}),
    }
}
