// keyboard.lighting.underglow / backlight <-> TBL_LIGHTING (id 35, device JSON
// v2 F6): the lighting state each target starts in. The firmware scales are
// bytes; the config keeps the builder's (hue 0-360, the rest 0-100).
import type { DiagnosticBag } from '../../diagnostics'
import type { CanonBacklight, CanonLighting, CanonUnderglow } from '../../types'
import { ByteReader, type TableFrame } from './decode'

/** Firmware enum remappr_rgb_effect, by index. */
const EFFECTS = ['off', 'solid', 'breathing', 'rainbow', 'cycle', 'gradient'] as const
const ALIASES: Record<string, number> = { breathe: 2 }
/** Firmware enum remappr_lighting_target. */
const TARGETS = ['underglow', 'backlight'] as const
const DEFAULTS = { hue: 0, sat: 100, brightness: 100, speed: 50 }

const toByte = (v: number, max: number) => Math.round((v * 255) / max)
const fromByte = (b: number, max: number) => Math.round((b * max) / 255)

/** The TBL_LIGHTING entries, or undefined when no target is set. */
export function lightingEntries(l: CanonLighting | undefined, diag: DiagnosticBag): number[][] | undefined {
    const out: number[][] = []
    TARGETS.forEach((name, target) => {
        const s = l?.[name] as CanonBacklight | undefined
        if (!s) return
        const effectName = s.effect ?? (s.breathing ? 'breathing' : 'solid')
        const effect = ALIASES[effectName] ?? EFFECTS.indexOf(effectName as (typeof EFFECTS)[number])
        if (effect < 0) {
            // A warning: a file written for another firmware still compiles.
            diag.warn(`lighting.${name}.effect "${effectName}": Remappr has ${EFFECTS.join(', ')}`, [
                'keyboard',
                'lighting',
                name,
                'effect',
            ])
            return
        }
        out.push([
            target,
            effect,
            toByte(s.hue ?? DEFAULTS.hue, 360),
            toByte(s.sat ?? DEFAULTS.sat, 100),
            toByte(s.brightness ?? DEFAULTS.brightness, 100),
            toByte(s.speed ?? DEFAULTS.speed, 100),
        ])
    })
    return out.length ? out : undefined
}

/** TBL_LIGHTING -> underglow / backlight (fields at their default left out). */
export function readLighting(bytes: Uint8Array, t: TableFrame, diag: DiagnosticBag): CanonLighting {
    const out: CanonLighting = {}
    if (t.version !== 1) {
        diag.warn(`lighting table version ${t.version} not supported`)
        return out
    }
    const r = new ByteReader(bytes, t.end)
    r.seek(t.start)
    const count = t.end > t.start ? r.u8() : 0
    if (t.start + 1 + count * 6 > t.end) {
        diag.warn('lighting table truncated')
        return out
    }
    for (let i = 0; i < count; i++) {
        const [target, effect, hue, sat, val, speed] = Array.from({ length: 6 }, () => r.u8())
        const name = TARGETS[target!]
        if (!name || effect! >= EFFECTS.length) continue
        const s: CanonUnderglow = { effect: EFFECTS[effect!] }
        const put = (k: keyof typeof DEFAULTS, v: number) => {
            if (v !== DEFAULTS[k]) s[k] = v
        }
        put('hue', fromByte(hue!, 360))
        put('sat', fromByte(sat!, 100))
        put('brightness', fromByte(val!, 100))
        put('speed', fromByte(speed!, 100))
        out[name] = s
    }
    return out
}
