// Pattern check: no GoF pattern (-) — rejected — zod surface-schema definitions + a cross-reference validation pass; declarative data, no GoF abstraction.
//
// The SURFACE schema — what a user writes in remappr.keymap.json. It is
// permissive on spelling (bare-string keys, mod_tap/layer_tap presets, "Ctrl+C"
// combo strings, a `layer` umbrella) and validates structure + cross-references.
// `normalizeKeymap` (normalize.ts) lowers a parsed surface doc into the single
// canonical form (types.ts) that the rest of the pipeline consumes.
//
// Every field carries .describe() — those strings are the single source for the
// code editor's hover tooltips (Phase B), read off the schema at build time.

import { z } from 'zod'
import { MODIFIERS, isKnownKeycode, isKnownKeyToken } from './keycodes'
import { fromDeviceJson } from './deviceJson'
import { migrateToV1 } from './migrate'
import { functionListProblems, NODE_FUNCTIONS } from './positions'
import { BUILTIN_TARGETS } from './types'
import {
    AUTOCORRECT_MAX_TYPO,
    REPL_ALPHABET,
    TYPO_ALPHABET,
} from './compilers/remappr/autocorrect'
import {
    registrySetting,
    sensorSettingId,
} from '../clients/remappr/sensorRegistry'

/* ── leaf vocabularies ─────────────────────────────────────────────────── */

export const ModifierSchema = z.enum(MODIFIERS)

export const ResolveSchema = z
    .enum(['timeout', 'prefer-hold', 'prefer-tap'])
    .describe(
        'Tap/hold interrupt policy. timeout = decide by timer; prefer-hold = hold if another key is pressed in-window; prefer-tap = tap unless held past the timer uninterrupted.',
    )

export const FlavorSchema = z
    .enum([
        'hold-preferred',
        'balanced',
        'tap-preferred',
        'tap-unless-interrupted',
    ])
    .describe(
        'How a hold-tap decides between hold and tap when another key is pressed.',
    )

export const LightingTargetSchema = z
    .enum(['underglow', 'backlight', 'per_key'])
    .describe('Lighting axis — firmware-gated (per_key is QMK/Keychron only).')

export const LightingActionSchema = z.enum([
    'toggle',
    'on',
    'off',
    'brightness_up',
    'brightness_down',
    'hue_up',
    'hue_down',
    'saturation_up',
    'saturation_down',
    'effect_next',
    'effect_previous',
    'speed_up',
    'speed_down',
    'cycle',
    'color',
    'set',
])

export const OutputActionSchema = z
    .enum([
        'usb',
        'bluetooth',
        'bluetooth_clear',
        'bluetooth_next',
        'bluetooth_prev',
        'bluetooth_disconnect',
        'toggle',
        'none',
    ])
    .describe('Output routing. Wireless (bluetooth*) needs a BLE backend.')

export const PowerActionSchema = z
    .enum(['toggle', 'on', 'off'])
    .describe('External-power control (e.g. gating peripheral power / LEDs).')

export const LockActionSchema = z
    .enum(['off', 'on', 'toggle'])
    .describe('Lock toggle shared by gui_lock / secure / autocorrect.')

export const PeripheralKindSchema = z
    .enum([
        'encoder',
        'dipswitch',
        'haptic',
        'audio',
        'joystick',
        'midi',
        'steno',
        'sequencer',
        'wpm',
        'rawhid',
    ])
    .describe('Hardware-peripheral verb family (peripheral catch-all).')

export const MouseButtonSchema = z
    .enum(['left', 'right', 'middle', 'mb4', 'mb5'])
    .describe('Pointer button to click.')

export const DirectionSchema = z
    .enum(['up', 'down', 'left', 'right'])
    .describe('Pointer move / scroll direction.')

export const LayerModeSchema = z
    .enum(['momentary', 'toggle', 'to', 'sticky'])
    .describe(
        'momentary = active while held; toggle = flip on/off; to = switch to this layer; sticky = active for the next key only.',
    )

/** A single keycode token: "A", "Space", "KC_BSPC", or a canonical id. */
export const KeycodeSchema = z
    .string()
    .min(1)
    .superRefine((s, ctx) => {
        if (!isKnownKeycode(s)) {
            ctx.addIssue({ code: 'custom', message: `unknown keycode "${s}"` })
        }
    })
    .describe('A keycode by friendly name, firmware alias, or canonical id.')

/** A bare-string binding: a single key OR a "Ctrl+Shift+C" combo string. */
export const KeyTokenSchema = z
    .string()
    .min(1)
    .superRefine((s, ctx) => {
        if (!isKnownKeyToken(s)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown key or modifier in "${s}"`,
            })
        }
    })

/* ── sub-targets ───────────────────────────────────────────────────────── */

export const KeyPressSchema = z
    .object({
        type: z.literal('key_press'),
        key: KeycodeSchema,
        mods: z.array(ModifierSchema).optional(),
    })
    .describe('A plain (optionally modified) keypress.')

/** Tap target of a tap_hold/preset: a bare key string or an explicit key_press. */
export const TapTargetSchema = z.union([KeyTokenSchema, KeyPressSchema])

export const HoldTargetSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('modifier'), modifier: ModifierSchema }),
    z.object({ type: z.literal('layer'), layer: z.string() }),
])

const tapHoldTimings = {
    tappingTermMs: z.number().int().positive().optional(),
    quickTapMs: z.number().int().nonnegative().optional(),
    requirePriorIdleMs: z.number().int().nonnegative().optional(),
    retroTap: z.boolean().optional(),
    holdTriggerKeyPositions: z
        .array(z.number().int().nonnegative())
        .optional()
        .describe('Key positions that, when pressed, can trigger the hold.'),
    holdTriggerOnRelease: z
        .boolean()
        .optional()
        .describe(
            'Trigger the hold on the interrupting key release (firmware ≥ Phase 2).',
        ),
    resolve: ResolveSchema.optional(),
    flavor: FlavorSchema.optional(),
}

/* ── the surface action union ──────────────────────────────────────────── */

export const ActionObjectSchema = z.discriminatedUnion('type', [
    KeyPressSchema,

    z
        .object({
            type: z.literal('tap_hold'),
            tap: TapTargetSchema,
            hold: HoldTargetSchema,
            ...tapHoldTimings,
        })
        .describe('General tap/hold: tap does one thing, hold another.'),

    // Friendly presets — both lower to tap_hold.
    z
        .object({
            type: z.literal('mod_tap'),
            tap: TapTargetSchema,
            mod: ModifierSchema,
            ...tapHoldTimings,
        })
        .describe('Mod-Tap preset: tap = key, hold = a modifier.'),
    z
        .object({
            type: z.literal('layer_tap'),
            tap: TapTargetSchema,
            layer: z.string(),
            ...tapHoldTimings,
        })
        .describe('Layer-Tap preset: tap = key, hold = a layer.'),

    z
        .object({
            type: z.literal('layer'),
            mode: LayerModeSchema,
            layer: z.string(),
            releaseAfterMs: z
                .number()
                .int()
                .min(0)
                .max(0xffff)
                .optional()
                .describe(
                    'mode "sticky": release the one-shot layer after this long, ms ' +
                        '(0/absent = defaults.stickyReleaseDefaultMs).',
                ),
        })
        .describe('Layer switch (mode picks momentary/toggle/to/sticky).'),

    z
        .object({
            type: z.literal('sticky_key'),
            key: KeycodeSchema,
            releaseAfterMs: z
                .number()
                .int()
                .min(0)
                .max(0xffff)
                .optional()
                .describe(
                    'Release the one-shot after this long, ms (0/absent = ' +
                        'defaults.stickyReleaseDefaultMs).',
                ),
        })
        .describe('One-shot key: applies to the next keypress only.'),

    z.object({ type: z.literal('caps_word') }).describe('Caps for one word.'),
    z
        .object({ type: z.literal('transparent') })
        .describe('Fall through to the layer below.'),
    z
        .object({ type: z.literal('none') })
        .describe('Explicitly inert — blocks fall-through.'),

    z
        .object({
            type: z.literal('output'),
            action: OutputActionSchema,
            profile: z.number().int().nonnegative().optional(),
        })
        .describe(
            'Output routing. profile is valid only with action "bluetooth".',
        ),

    z.object({
        type: z.literal('lighting'),
        target: LightingTargetSchema,
        action: LightingActionSchema,
        hue: z.number().int().min(0).max(360).optional(),
        saturation: z.number().int().min(0).max(100).optional(),
        brightness: z.number().int().min(0).max(100).optional(),
        level: z.number().int().min(0).max(100).optional(),
    }),

    z
        .object({ type: z.literal('bootloader') })
        .describe('Reboot into bootloader.'),
    z.object({ type: z.literal('reset') }).describe('Reset the keyboard.'),

    z
        .object({
            type: z.literal('macro'),
            ref: z.string(),
            param: KeycodeSchema.optional(),
        })
        .describe('Run a named macro; `param` feeds a one-param macro.'),
    z
        .object({ type: z.literal('tap_dance'), ref: z.string() })
        .describe('Run a named tap-dance.'),
    z
        .object({ type: z.literal('mod_morph'), ref: z.string() })
        .describe(
            'Run a named mod-morph (sends one binding, or another while a modifier is held).',
        ),
    z
        .object({
            type: z.literal('hold_tap'),
            ref: z.string(),
            holdParam: z.string(),
            tapParam: z.string(),
        })
        .describe(
            'Invoke a named custom hold-tap; holdParam/tapParam feed its two inner bindings.',
        ),

    z
        .object({ type: z.literal('soft_off') })
        .describe('Power off until a hardware reset / dedicated on key.'),
    z
        .object({ type: z.literal('battery_show') })
        .describe(
            "Show the battery's charge on the device's own lights or display.",
        ),
    z
        .object({ type: z.literal('peer_pair') })
        .describe('Pair the two halves over their wireless peer link.'),
    z
        .object({ type: z.literal('factory_reset') })
        .describe('Wipe the config, bonds and cluster settings, then reboot.'),
    z
        .object({ type: z.literal('studio_unlock') })
        .describe('Unlock the keyboard for ZMK Studio live editing.'),
    z
        .object({ type: z.literal('grave_escape') })
        .describe('Esc normally; Shift/GUI + this sends grave/tilde.'),
    z
        .object({ type: z.literal('key_repeat') })
        .describe('Repeat the previously pressed key.'),
    z
        .object({ type: z.literal('key_toggle'), key: KeycodeSchema })
        .describe('Toggle a key: press once to latch down, again to release.'),
    z
        .object({ type: z.literal('ext_power'), action: PowerActionSchema })
        .describe('Control external/peripheral power.'),
    z
        .object({ type: z.literal('mouse_key'), button: MouseButtonSchema })
        .describe('Click a pointer button.'),
    z
        .object({ type: z.literal('mouse_move'), direction: DirectionSchema })
        .describe('Move the pointer.'),
    z
        .object({ type: z.literal('mouse_scroll'), direction: DirectionSchema })
        .describe('Scroll the pointer wheel.'),
    // pattern-check: skip — §5.2 vocabulary arms, mechanical discriminated-union extension
    z
        .object({
            type: z.literal('auto_shift'),
            key: KeycodeSchema,
            mods: z.array(ModifierSchema),
            timeoutMs: z
                .number()
                .int()
                .positive()
                .max(0xffff)
                .optional()
                .describe('Hold this long to add the modifiers, ms (absent = the tapping term).'),
            quickTapMs: z.number().int().min(0).max(0xffff).optional(),
            requirePriorIdleMs: z.number().int().min(0).max(0xffff).optional(),
        })
        .describe('Tap the key; hold past the term adds the modifiers.'),
    z
        .object({ type: z.literal('alt_repeat') })
        .describe('Emit the directional opposite of the last key.'),
    z
        .object({ type: z.literal('layer_lock') })
        .describe('Pin the current top layer until re-pressed.'),
    z
        .object({
            type: z.literal('layer_mod'),
            layer: z.string(),
            mods: z.array(ModifierSchema),
        })
        .describe('Momentary layer with the given modifiers held.'),
    z
        .object({
            type: z.literal('tap_toggle'),
            layer: z.string(),
            tappingTermMs: z
                .number()
                .int()
                .positive()
                .max(0xffff)
                .optional()
                .describe('Hold past this to make the layer momentary, ms.'),
        })
        .describe('Tap toggles the layer; hold makes it momentary.'),
    z
        .object({ type: z.literal('set_base_saved'), layer: z.string() })
        .describe('Switch the base layer and persist it across reboot.'),
    z
        .object({ type: z.literal('auto_layer'), layer: z.string() })
        .describe('Toggle a temporary layer while the pointer is active.'),
    z
        .object({ type: z.literal('gui_lock'), action: LockActionSchema })
        .describe('Mask the GUI/Win modifiers (gaming lock).'),
    z
        .object({ type: z.literal('secure'), action: LockActionSchema })
        .describe('Swallow input until the keyboard is unlocked.'),
    z
        .object({ type: z.literal('autocorrect'), action: LockActionSchema })
        .describe('Toggle on-device autocorrect.'),
    z
        .object({
            type: z.literal('tune_tap_term'),
            ms: z.number().int().nonnegative(),
        })
        .describe('Live-tune the tap/hold term (ms; 0 = keymap default).'),
    z
        .object({
            type: z.literal('unicode'),
            codepoint: z.number().int().min(0).max(0xffff),
        })
        .describe('Emit a BMP Unicode codepoint.'),
    z
        .object({
            type: z.literal('macro_record'),
            slot: z.number().int().nonnegative(),
        })
        .describe('Toggle recording into a dynamic-macro slot.'),
    z
        .object({
            type: z.literal('macro_play'),
            slot: z.number().int().nonnegative(),
        })
        .describe('Replay a recorded dynamic-macro slot.'),
    z
        .object({
            type: z.literal('leader'),
            windowMs: z.number().int().nonnegative().optional(),
        })
        .describe('Start a leader sequence (capture window in ms).'),
    z
        .object({
            type: z.literal('peripheral'),
            kind: PeripheralKindSchema,
            code: z.number().int().nonnegative(),
        })
        .describe('Fire a hardware-peripheral verb (kind + code).'),
])

export const ActionSchema = z.union([KeyTokenSchema, ActionObjectSchema])

/* ── structure ─────────────────────────────────────────────────────────── */

export const GeometrySchema = z.object({
    // x/y default to 0 so a config can omit them (a key at the origin, or in
    // row/col 0): normalize fills them back. See firmware/config/defaults.ts.
    x: z.number().default(0),
    y: z.number().default(0),
    w: z.number().positive().default(1),
    h: z.number().positive().default(1),
    r: z.number().default(0),
    rx: z.number().optional(),
    ry: z.number().optional(),
    matrix: z
        .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
        .optional()
        .describe(
            'Electrical matrix position [row, col]; authoritative when set, else derived from geometry on export.',
        ),
    variant: z
        .string()
        .optional()
        .describe(
            'Physical-layout variant id this key belongs to ("" = common).',
        ),
    side: z
        .number()
        .int()
        .min(0)
        .max(254)
        .optional()
        .describe('Cluster side of a split board (0 left, 1 right); keys grouped by side.'),
    pin: z
        .string()
        .optional()
        .describe('Optional per-key direct GPIO pin label (builder metadata).'),
    element: z
        .enum(['encoder', 'slider', 'button'])
        .optional()
        .describe('Input element type (absent = key); builder metadata.'),
    motor: z
        .object({
            follow: z.enum(['level', 'layer', 'app', 'off']).optional(),
            feel: z.enum(['smooth', 'notches', 'spring']).optional(),
            touchStops: z.boolean().optional(),
            pins: z
                .object({
                    in1: z.string().optional(),
                    in2: z.string().optional(),
                    touch: z.string().optional(),
                })
                .optional(),
        })
        .optional()
        .describe('A motorized slider: what moves it, its feel and its pins.'),
    option: z
        .tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
        .optional()
        .describe(
            'VIA/Vial layout-option tag [group, choice]; key exists only for that choice.',
        ),
})

export const EncoderSchema = z.object({
    x: z.number(),
    y: z.number(),
    key: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('The knob key this slot turns (its binding is the press).'),
})

export const EncoderBindingSchema = z.object({
    cw: ActionSchema,
    ccw: ActionSchema,
    press: ActionSchema.optional(),
})

export const SliderSlotSchema = z.object({
    x: z.number(),
    y: z.number(),
    key: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('The slider key this slot is.'),
})

export const SliderBindingSchema = z.object({
    map: z.enum([
        'volume',
        'brightness',
        'backlight',
        'rgb_brightness',
        'rgb_hue',
        'mouse_wheel',
        'keys',
        'custom',
    ]),
    min: z.number().optional(),
    max: z.number().optional(),
    steps: z.number().int().positive().optional(),
    up: ActionSchema.optional(),
    down: ActionSchema.optional(),
    action: ActionSchema.optional(),
})

export const LayerSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    bindings: z.array(ActionSchema),
    encoders: z.array(EncoderBindingSchema).optional(),
    /** Older per-key turn bindings; moved into `encoders` on load. */
    encoderBindings: z.record(z.string(), EncoderBindingSchema).optional(),
    sliders: z
        .array(SliderBindingSchema.nullable())
        .optional()
        .describe(
            'What each slider does on this layer, index-aligned to keyboard.sliders; null = as on the base layer.',
        ),
    /** Older per-key slider bindings; moved into `sliders` on load. */
    sliderBindings: z.record(z.string(), SliderBindingSchema).optional(),
    rgb: z
        .record(z.string(), z.string().regex(/^#[0-9a-fA-F]{6}$/, 'per-key color must be #rrggbb'))
        .optional()
        .describe(
            'Per-key colors while this layer is the top one, by key position, over keyboard.lighting.perKey (TBL_RGB per-layer map).',
        ),
})

export const ComboSchema = z.object({
    name: z.string(),
    keys: z.array(z.number().int().nonnegative()).min(2),
    action: ActionSchema,
    timeoutMs: z.number().int().positive().optional(),
    layers: z.array(z.string()).optional(),
})

export const TapDanceSchema = z.object({
    id: z.string(),
    description: z.string().optional(),
    tappingTermMs: z.number().int().positive().optional(),
    taps: z
        .array(
            z.object({
                count: z.number().int().positive(),
                action: ActionSchema,
            }),
        )
        .min(1),
    hold: HoldTargetSchema.optional(),
})

export const MacroStepSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('tap'), key: KeycodeSchema }),
    z.object({ type: z.literal('press'), key: KeycodeSchema }),
    z.object({ type: z.literal('release'), key: KeycodeSchema }),
    z.object({ type: z.literal('wait'), ms: z.number().int().nonnegative() }),
    z.object({ type: z.literal('text'), text: z.string() }),
    z
        .object({
            type: z.literal('param'),
            from: z.union([z.literal(1), z.literal(2)]).optional(),
            to: z.union([z.literal(1), z.literal(2)]).optional(),
        })
        .describe(
            'Forward a macro argument to the next behavior (&macro_param_<from>to<to>); defaults 1→1.',
        ),
    z
        .object({
            type: z.literal('tap_time'),
            ms: z.number().int().positive(),
        })
        .describe('Override how long tapped behaviors are held.'),
    z
        .object({ type: z.literal('pause_for_release') })
        .describe('Wait for the triggering key to be released.'),
    z
        .object({ type: z.literal('call'), macro: z.string().min(1) })
        .describe('Run another macro (by id) inline, then continue.'),
])

export const MacroSchema = z.object({
    id: z.string(),
    description: z.string().optional(),
    params: z
        .union([z.literal(0), z.literal(1), z.literal(2)])
        .optional()
        .describe('Binding-cells: 0 = plain, 1 = one-param, 2 = two-param.'),
    steps: z.array(MacroStepSchema).min(1),
    private: z
        .boolean()
        .optional()
        .describe(
            'Write-only: the device runs it but never returns its steps (e.g. a password).',
        ),
})

export const HoldTapDefSchema = z
    .object({
        id: z.string(),
        description: z.string().optional(),
        flavor: FlavorSchema.optional(),
        tappingTermMs: z.number().int().positive().optional(),
        quickTapMs: z.number().int().nonnegative().optional(),
        requirePriorIdleMs: z.number().int().nonnegative().optional(),
        holdTriggerKeyPositions: z
            .array(z.number().int().nonnegative())
            .optional(),
        holdTriggerOnRelease: z.boolean().optional(),
        holdWhileUndecided: z
            .boolean()
            .optional()
            .describe('Send the hold at once, while tap or hold is still undecided; replaced by the tap if it was one.'),
        retroTap: z.boolean().optional(),
        bindings: z.tuple([z.string(), z.string()]),
    })
    .describe(
        'Custom hold-tap: bindings are the two inner behavior tokens (e.g. "&kp", "&mo").',
    )

export const ModMorphSchema = z
    .object({
        id: z.string(),
        description: z.string().optional(),
        mods: z.array(ModifierSchema).min(1),
        keepMods: z.array(ModifierSchema).optional(),
        bindings: z.tuple([ActionSchema, ActionSchema]),
    })
    .describe(
        'Mod-morph: bindings[0] normally, bindings[1] while any `mods` modifier is held.',
    )

export const ConditionalLayerSchema = z
    .object({
        ifLayers: z.array(z.string()).min(1),
        thenLayer: z.string(),
    })
    .describe(
        'Activate thenLayer while every layer in ifLayers is simultaneously active.',
    )

// pattern-check: skip — declarative zod schemas for the key-override / leader
// authoring DTOs; validation data, no behavior or abstraction.
export const KeyOverrideSchema = z
    .object({
        trigger: KeycodeSchema,
        triggerMods: z.array(ModifierSchema),
        negativeMods: z.array(ModifierSchema).optional(),
        suppressedMods: z.array(ModifierSchema).optional(),
        replacement: KeycodeSchema.optional(),
        replacementMods: z.array(ModifierSchema).optional(),
        layers: z.array(z.string()).optional(),
    })
    .describe(
        'Key override (QMK key_overrides): emit replacement+mods instead of ' +
            'trigger+mods while an enabled layer is active.',
    )

export const LeaderSequenceSchema = z
    .object({
        // The wire holds up to 255 keys; how many a build captures is its
        // REMAPPR_BEHAVIOR_LEADER_MAX (5 by default), which the compiler checks.
        sequence: z.array(KeycodeSchema).min(1).max(255),
        action: ActionSchema,
    })
    .describe(
        'Leader sequence: the exact key sequence (1..5 keys on a default ' +
            'firmware build) that fires `action` after the leader key opens capture.',
    )

// pattern-check: skip — declarative zod schema for the §F semantic-action DTO
// (a raw mirror of the firmware action.h record); validation data, no abstraction.
const u16 = z.number().int().min(0).max(0xffff)
const u8 = z.number().int().min(0).max(0xff)
export const SemanticActionSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('keyboard'), usage: u16, mods: u8.optional() }),
    z.object({ kind: z.literal('consumer'), usage: u16 }),
    z.object({
        kind: z.literal('pointer'),
        op: u16,
        code: u16.optional(),
        magnitude: u16.optional(),
    }),
    z.object({ kind: z.literal('system'), action: u16 }),
    z.object({
        kind: z.literal('output'),
        action: u16,
        profile: u8.optional(),
    }),
    z.object({
        kind: z.literal('lighting'),
        action: u8,
        target: u8,
        hue: u8.optional(),
        sat: u8.optional(),
        val: u8.optional(),
    }),
    z.object({ kind: z.literal('device'), action: u8, value: u16.optional() }),
    z.object({ kind: z.literal('gamepadButton'), button: u16 }),
    z.object({ kind: z.literal('gamepadHat'), dir: u16 }),
    z.object({
        kind: z.literal('gamepadAxis'),
        axis: u16,
        value: z.number().int().min(-32768).max(32767),
    }),
])

export const ActionBindingSchema = z
    .object({
        position: u16,
        action: SemanticActionSchema,
    })
    .describe(
        'What a key position does on its own, on top of the layer bindings ' +
            '(for example a mouse button or a joystick button).',
    )

/* ── alternate-repeat pairs (TBL_ALT_REPEAT) ──────────────────────────────── */

const HidKeyboardUsage = z.number().int().min(1).max(0xff)

export const AltRepeatPairSchema = z
    .object({
        a: HidKeyboardUsage.describe('HID keyboard usage of one key.'),
        b: HidKeyboardUsage.describe('HID keyboard usage of its opposite.'),
    })
    .describe(
        'Two keys that are each other\'s opposite for &altrepeat. Omit the list ' +
            'to keep the built-in pairs; an empty list turns them all off.',
    )

/* ── autocorrect dictionary (§5.2-E, TBL_AUTOCORRECT) ──────────────────── */

/**
 * One {typo → correction} pair. The alphabets are the encoder's own (imported so
 * the two cannot drift): the device tracks only characters it can recover from
 * HID usages, and can only replace with what it can type. Typos match
 * case-insensitively, so they are lowercased on the way to the trie.
 */
export const AutocorrectEntrySchema = z
    .object({
        typo: z
            .string()
            .min(1)
            .max(AUTOCORRECT_MAX_TYPO)
            .refine((s) => TYPO_ALPHABET.test(s.toLowerCase()), {
                message: "typo may only contain a-z 0-9 ' -",
            })
            .describe(
                'The misspelling, as typed (matched case-insensitively).',
            ),
        correction: z
            .string()
            .max(255)
            .refine((s) => REPL_ALPHABET.test(s), {
                message: "correction may only contain A-Z a-z 0-9 ' -",
            })
            .describe('What replaces the typo once it has been deleted.'),
    })
    .describe('A single autocorrect dictionary entry.')

export const AutocorrectSchema = z
    .object({
        entries: z.array(AutocorrectEntrySchema),
    })
    .describe(
        'Autocorrect dictionary stored on the device. An empty list is still ' +
            'sent — that is how a device is told to drop a dictionary it ' +
            'already holds.',
    )

/* ── board hardware (kscan wiring + electrical transform) ──────────────── */

/** A raw devicetree GPIO phandle+specifier, kept verbatim. */
export const GpioSpecSchema = z
    .string()
    .min(1)
    .describe(
        'Devicetree GPIO spec, e.g. "&gpio0 4 (GPIO_ACTIVE_HIGH | GPIO_PULL_DOWN)".',
    )

export const KscanSchema = z
    .discriminatedUnion('type', [
        z.object({
            type: z.literal('matrix'),
            diodeDirection: z.enum(['row2col', 'col2row']),
            rowGpios: z.array(GpioSpecSchema).min(1),
            colGpios: z.array(GpioSpecSchema).min(1),
            debouncePressMs: z.number().int().nonnegative().optional(),
            debounceReleaseMs: z.number().int().nonnegative().optional(),
        }),
        z.object({
            type: z.literal('direct'),
            inputGpios: z.array(GpioSpecSchema).min(1),
            debouncePressMs: z.number().int().nonnegative().optional(),
            debounceReleaseMs: z.number().int().nonnegative().optional(),
        }),
    ])
    .describe(
        'Key-scan wiring: matrix (row/col GPIOs) or direct (one per key).',
    )

export const MatrixTransformSchema = z
    .object({
        rows: z.number().int().positive(),
        columns: z.number().int().positive(),
        map: z
            .array(
                z.tuple([
                    z.number().int().nonnegative(),
                    z.number().int().nonnegative(),
                ]),
            )
            .min(1),
    })
    .describe(
        'Real electrical matrix-transform: [row, col] per key in binding order.',
    )

// pattern-check: skip declarative zod schemas mirroring config DTOs, no abstraction
export const BacklightPwmSchema = z
    .object({
        instance: z.string(),
        channel: z.number().int().nonnegative(),
        pin: z.string(),
        inverted: z.boolean().optional(),
        periodMs: z.number().positive().optional(),
    })
    .describe('Backlight PWM peripheral (drives zmk,backlight).')

export const Ws2812Schema = z
    .object({
        spi: z.string(),
        dataPin: z.string(),
        chainLength: z.number().int().positive(),
        colorOrder: z.enum(['GRB', 'RGB', 'BGR', 'RGBW', 'GRBW']).optional(),
        spiMaxFrequency: z.number().int().positive().optional(),
        // STM32-only raw wiring: ws2812-over-SPI needs GPDMA + the SPI node's own
        // pinctrl (board/SoC-specific, can't be derived). Presence selects the
        // STM32 emit path in the remappr-board compiler.
        stm32: z
            .object({
                pinctrl: z.array(z.string()),
                dmas: z.string().optional(),
                deleteCs: z.boolean().optional(),
            })
            .optional(),
    })
    .describe(
        'WS2812 underglow strip on an SPI peripheral (drives zmk,underglow).',
    )

export const ExtPowerCtrlSchema = z
    .object({
        controlGpio: z.string(),
        activeLow: z.boolean().optional(),
        initDelayMs: z.number().int().nonnegative().optional(),
    })
    .describe('zmk,ext-power-generic control GPIO (drives zmk,ext-power).')

export const BatterySchema = z
    .object({
        pin: z.string(),
        outputOhms: z.number().int().positive().optional(),
        fullOhms: z.number().int().positive().optional(),
    })
    .describe('Battery sense pin (an analog pin behind a resistor divider).')

export const DisplaySchema = z
    .object({
        module: z.string().optional(),
        chip: z.string(),
        bus: z.enum(['i2c', 'spi', 'uart']),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        address: z.number().int().min(0).max(127).optional(),
        rotation: z
            .union([
                z.literal(0),
                z.literal(90),
                z.literal(180),
                z.literal(270),
            ])
            .optional(),
    })
    .describe('A screen: controller chip, bus and size.')

export const PartSchema = z
    .object({
        id: z.string().min(1),
        kind: z.enum(['display', 'stick', 'hat', 'trigger']),
        name: z.string(),
        x: z.number(),
        y: z.number(),
        w: z.number().positive(),
        h: z.number().positive(),
        r: z.number().optional(),
        variant: z.string().optional(),
        pins: z.record(z.string(), z.string()).optional(),
        display: DisplaySchema.optional(),
        ownSize: z
            .boolean()
            .optional()
            .describe('A screen sized by hand instead of by its module.'),
    })
    .describe(
        'A part on the board that is not a keymap position (screen, stick…).',
    )

export const HardwareSchema = z
    .object({
        board: z.string().optional(),
        shield: z.string().optional(),
        kscan: KscanSchema.optional(),
        transform: MatrixTransformSchema.optional(),
        backlightPwm: BacklightPwmSchema.optional(),
        ws2812: Ws2812Schema.optional(),
        extPowerCtrl: ExtPowerCtrlSchema.optional(),
        battery: BatterySchema.optional(),
        studioAcm: z.boolean().optional(),
    })
    .describe(
        'Board hardware (kscan + electrical transform + peripheral pins + target) for a flashable export.',
    )

export const FirmwareConfigSchema = z
    .object({
        usb: z.boolean().optional(),
        ble: z.boolean().optional(),
        studio: z.boolean().optional(),
        studioLocking: z.boolean().optional(),
        studioUsbCdc: z.boolean().optional(),
        softOff: z.boolean().optional(),
        extPower: z.boolean().optional(),
        pointing: z.boolean().optional(),
        backlight: z.boolean().optional(),
        underglow: z.boolean().optional(),
        usbLogging: z.boolean().optional(),
        sleep: z.boolean().optional(),
        encoders: z.boolean().optional(),
        display: z.boolean().optional(),
        qmkFeatures: z
            .record(z.string(), z.boolean())
            .optional()
            .describe('QMK keyboard.json `features` overrides by key.'),
        kconfig: z.string().optional(),
        configH: z.string().optional(),
        rulesMk: z.string().optional(),
    })
    .describe(
        'Firmware feature toggles (tri-state: undefined = auto-derive) + free-text .conf/config.h overrides.',
    )

export const ControllerSchema = z
    .object({
        board: z.string().optional(),
        shield: z.string().optional(),
        processor: z.string().optional(),
        bootloader: z.string().optional(),
        developmentBoard: z.string().optional(),
        deviceVersion: z.string().optional(),
    })
    .describe(
        'Controller / MCU identity: ZMK board/shield · QMK processor/bootloader/board/development_board · USB device version.',
    )

export const VialSchema = z
    .object({
        uid: z
            .array(z.number().int().min(0).max(255))
            .length(8)
            .optional()
            .describe('8-byte Vial keyboard UID.'),
        unlockKeys: z
            .array(
                z.tuple([
                    z.number().int().nonnegative(),
                    z.number().int().nonnegative(),
                ]),
            )
            .optional()
            .describe('Matrix positions [row, col] of the unlock combo.'),
        insecure: z.boolean().optional(),
    })
    .describe(
        'Vial security identity: keyboard UID + unlock combo (emitted to the vial keymap config.h).',
    )

/* ── builder board metadata (lighting + layout variants) ───────────────── */

export const LightingSchema = z
    .object({
        underglow: z
            .object({
                effect: z.string().optional(),
                hue: z.number().int().min(0).max(360).optional(),
                sat: z.number().int().min(0).max(100).optional(),
                brightness: z.number().int().min(0).max(100).optional(),
                speed: z.number().int().min(0).max(100).optional(),
            })
            .optional()
            .describe('Underglow boot state (Remappr TBL_LIGHTING; ZMK export).'),
        backlight: z
            .object({
                effect: z.string().optional(),
                hue: z.number().int().min(0).max(360).optional(),
                sat: z.number().int().min(0).max(100).optional(),
                brightness: z.number().int().min(0).max(100).optional(),
                speed: z.number().int().min(0).max(100).optional(),
                breathing: z.boolean().optional(),
            })
            .optional()
            .describe('Backlight boot state (Remappr TBL_LIGHTING).'),
        perKey: z
            .record(
                z.string(),
                z
                    .string()
                    .regex(
                        /^#[0-9a-fA-F]{6}$/,
                        'per-key color must be #rrggbb',
                    ),
            )
            .optional()
            .describe(
                'Fixed per-key RGB colors by key position, as "#rrggbb"; ' +
                    'written into the device lighting settings.',
            ),
    })
    .describe(
        'Board-level lighting config from the builder (export-only metadata).',
    )

export const LayoutSchema = z
    .object({ id: z.string(), name: z.string() })
    .describe('A named physical-layout variant; keys tag in via `variant`.')

export const LayoutOptionSchema = z
    .object({
        label: z.string(),
        choices: z.array(z.string()).optional(),
    })
    .describe(
        'A VIA/Vial layout option (boolean toggle, or multi-choice when `choices` is set).',
    )

// pattern-check: skip — declarative zod schemas for new open config sections, no abstraction
export const BoardControllerSchema = z
    .union([
        z.string(),
        z.strictObject({
            custom: z.literal(true),
            soc: z.string(),
            name: z.string(),
            target: z
                .string()
                .optional()
                .describe('The Zephyr board target to build for (default: name).'),
        }),
    ])
    .describe(
        'A known Zephyr board id, or a custom board on any Zephyr-supported SoC.',
    )

/* ── whole-node config sections (v2) ───────────────────────────────────────
 * These describe the ENTIRE node, beyond the keymap: which personality the node
 * runs, per-target firmware knobs, and the build-time board definition. They are
 * validated + preserved verbatim (open objects), but consumed by later phases —
 * `node`/`firmware` do not yet reach the blob and `board` feeds the future
 * DT/Kconfig generator, so the keymap compiler ignores them for now. */
/** A same-image split's side a part is on (§5.2): the other half leaves it off. */
const PartSideSchema = z
    .enum(['left', 'right'])
    .optional()
    .describe('A same-image split: the half this part is on; the other leaves it off.')

/** A USB string descriptor: printable ASCII (the firmware sends ASCII as
 *  UTF-16), no quote or backslash (a Kconfig string), at most 126 characters. */
export const USB_STRING = /^[\x20\x21\x23-\x5b\x5d-\x7e]{1,126}$/
const USB_STRING_MESSAGE = '1 to 126 printable ASCII characters, no " or \\'

export const BoardSchema = z
    .strictObject({
        controller: BoardControllerSchema.optional(),
        matrix: z
            .strictObject({
                diode: z.enum(['row2col', 'col2row']).optional(),
                rows: z.array(z.string()).optional(),
                cols: z.array(z.string()).optional(),
                pollMs: z.number().int().positive().optional(),
                sleepPollMs: z
                    .number()
                    .int()
                    .positive()
                    .optional()
                    .describe('Scan period while the device sleeps, ms (default 10).'),
                settleUs: z
                    .number()
                    .int()
                    .nonnegative()
                    .optional()
                    .describe('Wait after driving a strobe line before reading, us (default 50).'),
                debouncePressMode: z
                    .enum(['eager', 'defer'])
                    .optional()
                    .describe('eager reports a press on the first active scan (default).'),
                debouncePressMs: z.number().int().nonnegative().optional(),
                debounceReleaseMs: z.number().int().nonnegative().optional(),
            })
            .optional(),
        storage: z.enum(['zms', 'nvs']).optional(),
        maxLayers: z
            .number()
            .int()
            .min(1)
            .max(32)
            .optional()
            .describe(
                'Layers the app may fill without a reflash (max-layers). ' +
                    'Default: the authored layers, at least 4.',
            ),
        encoders: z
            .array(
                z.object({
                    a: z.string().min(1).describe('Phase-A GPIO.'),
                    b: z.string().min(1).describe('Phase-B GPIO.'),
                    steps: z.number().int().positive().optional(),
                    axis: z
                        .string()
                        .regex(/^(INPUT_[A-Z0-9_]+|\d+)$/)
                        .optional()
                        .describe('Relative axis code, e.g. "INPUT_REL_WHEEL".'),
                    sampleTimeUs: z
                        .number()
                        .int()
                        .positive()
                        .optional()
                        .describe('Phase sample period while turning, us (default 2000).'),
                    idleTimeoutMs: z
                        .number()
                        .int()
                        .positive()
                        .optional()
                        .describe('No step this long ends active sampling, ms (default 200).'),
                    idlePollTimeUs: z
                        .number()
                        .int()
                        .nonnegative()
                        .optional()
                        .describe(
                            'Poll period while idle instead of a pin interrupt, us ' +
                                '(default 5000; 0 leaves it out, so the pins interrupt).',
                        ),
                    side: PartSideSchema,
                }),
            )
            .optional()
            .describe('Rotary encoders (gpio-qdec) for the board generator.'),
        sensor: z.lazy(() => BoardSensorSchema).optional(),
        battery: z.lazy(() => BoardBatterySchema).optional(),
        statusLeds: z.array(z.lazy(() => BoardStatusLedSchema)).optional(),
        powerOff: z.lazy(() => BoardPowerOffSchema).optional(),
        nodeBus: z.array(z.lazy(() => BoardNodeBusPortSchema)).optional(),
        clusterPorts: z
            .array(z.lazy(() => BoardClusterPortSchema))
            .optional()
            .describe("A same-image split's link (remappr,cluster-port, direction auto)."),
        usbSide: z
            .enum(['left', 'right'])
            .optional()
            .describe(
                'The side a half with no side takes when USB is its host link ' +
                    '(usb-side on each node-bus port). Default: left.',
            ),
        radioLink: z.lazy(() => BoardRadioLinkSchema).optional(),
        radio: z.lazy(() => BoardRadioSchema).optional(),
        ble: z
            .strictObject({
                appearance: z
                    .union([z.enum(['hid', 'keyboard', 'mouse', 'joystick', 'gamepad']), z.number().int().min(0).max(0xffff)])
                    .optional()
                    .describe('What a host shows the device as (BLE GAP appearance; default keyboard).'),
                hosts: z
                    .number()
                    .int()
                    .min(1)
                    .max(5)
                    .optional()
                    .describe('Hosts the device keeps a bond with, one per profile slot (default 5).'),
            })
            .optional()
            .describe('Bluetooth host link settings (needs "ble" in the wireless list).'),
        buttons: z.array(z.lazy(() => BoardButtonSchema)).optional(),
        sliders: z.array(z.lazy(() => BoardSliderSchema)).optional(),
        analogAxes: z.lazy(() => BoardAnalogAxesSchema).optional(),
        inputLayout: z.lazy(() => BoardInputLayoutSchema).optional(),
        haptic: z.lazy(() => BoardHapticSchema).optional(),
        ledZones: z.array(z.lazy(() => BoardLedZoneSchema)).optional(),
        displays: z.array(z.lazy(() => BoardDisplaySchema)).optional(),
        pinMap: z
            .record(z.string().min(1), z.string().min(1))
            .optional()
            .describe(
                "The board's own pin labels: label → phandle and pin, e.g. " +
                    '{ "D10": "&arduino_header 10", "LED": "&gpio0 13" }. ' +
                    'Looked up before the built-in board tables.',
            ),
        reservedPins: z
            .array(
                z.object({
                    pin: z.string().min(1),
                    use: z.string().min(1),
                }),
            )
            .optional()
            .describe(
                'Pins the board already uses (console or node-bus UART, a ' +
                    'coprocessor SPI): the generator refuses a key, encoder or ' +
                    'sensor on one.',
            ),
        update: z
            .strictObject({
                bootloader: z
                    .string()
                    .min(1)
                    .optional()
                    .describe(
                        'The bootloader this board updates through, by firmware ' +
                            'catalog name (st-rom-stm32u5, nordic-open-dfu, ' +
                            'adafruit-nrf52), or "none". Omitted: the controller\'s ' +
                            'default, if it has one.',
                    ),
                mcuboot: z
                    .boolean()
                    .optional()
                    .describe('MCUboot in front of the app (default: the firmware\'s; off in front of a bootloader that must stay first).'),
                mcubootDfu: z
                    .enum(['none', 'usb'])
                    .optional()
                    .describe('MCUboot\'s own update mode (default "none").'),
                flashmap: z
                    .string()
                    .min(1)
                    .optional()
                    .describe(
                        'The memory map: one of the controller\'s maps by name ("default", ' +
                            '"store"), or an overlay path in the bundle. Default: the controller\'s "default".',
                    ),
                retainedEntry: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('Retained-RAM node label the app writes the entry marker to (default: the controller\'s).'),
                entryResetPin: z
                    .string()
                    .min(1)
                    .optional()
                    .describe('A pin tied to the reset line that enters the bootloader (default: the controller\'s).'),
                confirmChecks: z
                    .array(z.enum(['usb', 'app']))
                    .optional()
                    .describe('What a new image waits for before it keeps itself (default: the controller\'s).'),
                safeMode: z
                    .strictObject({
                        threshold: z.number().int().min(1).max(255).optional()
                            .describe('Boots that never get marked good before the next one starts in safe mode (default 3).'),
                        markGoodMs: z.number().int().min(0).optional()
                            .describe('Uptime after which a boot counts as good, in ms (default 8000).'),
                    })
                    .optional()
                    .describe('Safe mode after a crash loop (a keyboard with a safe-boot button).'),
            })
            .optional()
            .describe('Firmware update routes (firmware update plan, "Configuration").'),
        safeBoot: z
            .union([z.string().min(1), z.literal(false)])
            .optional()
            .describe('Button node label held at power-on for safe mode (safe-boot alias); false for none. Default: the controller\'s.'),
        watchdog: z
            .union([z.string().min(1), z.literal(false)])
            .optional()
            .describe('Watchdog node label the image turns on; false for none. Default: the controller\'s.'),
        usb: z
            .strictObject({
                vendorId: z
                    .string()
                    .regex(/^0x[0-9a-fA-F]{1,4}$/)
                    .optional()
                    .describe(
                        'USB vendor id the board maker owns, hex e.g. "0x1234" (USB-IF, a chip ' +
                            'vendor\'s PID program, or pid.codes for open hardware). Default: the ' +
                            'firmware\'s development VID 0x1209, for development only.',
                    ),
                productId: z
                    .string()
                    .regex(/^0x[0-9a-fA-F]{1,4}$/)
                    .optional()
                    .describe('USB product id under that vendor id, hex e.g. "0x0001". Default: the firmware\'s development PID for the image.'),
                manufacturer: z
                    .string()
                    .regex(USB_STRING, USB_STRING_MESSAGE)
                    .optional()
                    .describe('USB manufacturer string. Default: the firmware\'s ("Remappr").'),
                product: z
                    .string()
                    .regex(USB_STRING, USB_STRING_MESSAGE)
                    .optional()
                    .describe(
                        'USB product string; a BLE device advertises it as its name too (29 bytes at ' +
                            'most then). Default: the firmware\'s for the image ("Remappr Keyboard"…).',
                    ),
                dfuProductId: z
                    .string()
                    .regex(/^0x[0-9a-fA-F]{1,4}$/)
                    .optional()
                    .describe(
                        'USB product id of MCUboot\'s DFU mode (board.update.mcubootDfu "usb") under ' +
                            'board.usb.vendorId, hex. Default: 0x0005.',
                    ),
                maxPowerMa: z
                    .number()
                    .int()
                    .min(0)
                    .max(500)
                    .optional()
                    .describe('Bus power the device asks the host for, mA (default 500).'),
                maximumSpeed: z
                    .enum(['full', 'high'])
                    .optional()
                    .describe('The speed the USB device enumerates at (default: the controller\'s).'),
                interfaces: z
                    .array(
                        z.union([
                            z.string().min(1),
                            z.strictObject({
                                name: z.string().min(1),
                                enabled: z.boolean().optional(),
                                in: z.number().int().min(0).optional(),
                                out: z.number().int().min(0).optional(),
                            }),
                        ]),
                    )
                    .optional()
                    .describe(
                        'The HID interfaces the image keeps (keyboard, nkro, consumer, system, mouse, ' +
                            'gamepad, control); the rest of its preset\'s are turned off. Default: all ' +
                            'that fit the USB endpoints.',
                    ),
            })
            .optional(),
        allowReservedPins: z
            .array(z.string().min(1))
            .optional()
            .describe('Controller-reserved pins this board uses anyway.'),
        hwId: z
            .string()
            .min(1)
            .optional()
            .describe('The product hardware id, <maker>/<device>[@rev]; build.json names each image <maker>/<device>/<image>[@rev].'),
    })
    .describe(
        'Board definition used to generate the firmware build files (never sent to the device).',
    )

/** One half of a split board (§3.6): its own board fields over the shared ones. */
export const BoardSideSchema = BoardSchema.extend({
    side: z.number().int().min(0).max(254).describe('0 left, 1 right, 2+ for N members.'),
})

/** The parts a same-image split may hold back per side: each is its own
 *  device node the firmware can start late (§5.2, D7). A display panel comes
 *  up only at boot and a haptic actuator is no device, so neither is here. */
const SIDE_GATEABLE = new Set(['encoders', 'sliders', 'sensor'])

const SIDE_ON_SIDES =
    'on a board.sides board each side lists its own parts: list it under board.sides instead'
const sideNotGateable = (field: string): string =>
    `"side" holds back a part the firmware can start late (encoders, sliders, sensor); ` +
    `board.${field} cannot be`

/** The parts in one board block that carry `side`, with their field. */
function sideTagged(
    block: Record<string, unknown>,
    path: (string | number)[],
): { field: string; path: (string | number)[] }[] {
    return Object.entries(block).flatMap(([field, value]) => {
        if (field === 'sides') return []
        const items: unknown[] = Array.isArray(value) ? value : [value]
        return items.flatMap((item, i) =>
            item !== null && typeof item === 'object' && 'side' in item
                ? [{ field, path: [...path, field, ...(Array.isArray(value) ? [i] : [])] }]
                : [],
        )
    })
}

/** Why a `side` on board.<field> is refused, or undefined when it is not. */
function sideTagMessage(field: string, onSidesBoard: boolean): string | undefined {
    if (onSidesBoard) return SIDE_ON_SIDES
    if (SIDE_GATEABLE.has(field)) return undefined
    return sideNotGateable(field)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v)

export const BoardWithSidesSchema = z.preprocess(
    (raw, ctx) => {
        // On the raw JSON: each part schema drops the keys it does not know, so
        // a `side` on a part would vanish and the part land on every half.
        if (!isRecord(raw)) return raw
        const sides = Array.isArray(raw.sides) ? raw.sides : []
        const tagged = [
            ...sideTagged(raw, []),
            ...sides.flatMap((s, i) => (isRecord(s) ? sideTagged(s, ['sides', i]) : [])),
        ]
        for (const { field, path } of tagged) {
            const message = sideTagMessage(field, sides.length > 0)
            if (message) ctx.addIssue({ code: 'custom', message, path, input: raw })
        }
        return raw
    },
    BoardSchema.extend({
        sides: z
            .array(BoardSideSchema)
            .optional()
            .describe('A split board: one shield per side, each side its own fields.'),
    }),
)

// pattern-check: skip declarative zod schema for one mouse button action
const DPI = z.number().int().min(1).max(0xffff)
export const MouseButtonActionSchema = z
    .object({
        action: z.enum([
            'dpiCycle',
            'dpiUp',
            'dpiDown',
            'dpiSet',
            'sniper',
            'batteryShow',
            'unpair',
            'peerPair',
            'factoryReset',
        ]),
        dpi: DPI.optional(),
    })
    .refine(
        (a) => a.dpi !== undefined || !['dpiSet', 'sniper'].includes(a.action),
        {
            message: 'dpiSet and sniper need a dpi',
            path: ['dpi'],
        },
    )
    .describe('A DEVICE action on a mouse button (DPI stages, sniper).')

export const MouseSchema = z
    .looseObject({
        cpi: z.number().int().min(0).max(0xffff).optional(),
        autoLayerTimeoutMs: z.number().int().min(0).max(0xffff).optional(),
        accel: z
            .array(
                z.tuple([
                    z.number().int().min(0).max(0xffff),
                    z.number().int().min(0).max(0xffff),
                ]),
            )
            .max(255)
            .optional(),
        invertX: z.boolean().optional(),
        invertY: z.boolean().optional(),
        invertWheel: z.boolean().optional(),
        invertHwheel: z.boolean().optional(),
        swapXY: z
            .boolean()
            .optional()
            .describe('Swap X and Y (before the inverts).'),
        scrollDivisor: z
            .number()
            .int()
            .min(1)
            .max(16)
            .optional()
            .describe('Wheel counts per reported step (default 1).'),
        buttonMap: z
            .array(z.number().int().min(0).max(7).nullable())
            .length(8)
            .optional()
            .describe(
                'Physical button i reports as buttonMap[i] (0..7), or null to ' +
                    'drop it.',
            ),
        dpiStages: z
            .array(z.number().int().min(1).max(0xffff))
            .min(1)
            .max(5)
            .optional()
            .describe('DPI values the DPI buttons step through.'),
        dpiStage: z
            .number()
            .int()
            .min(0)
            .max(4)
            .optional()
            .describe('The stage the mouse starts on (index into dpiStages).'),
        reportRateHz: z
            .number()
            .int()
            .min(0)
            .max(8000)
            .optional()
            .describe(
                'The report rate the mouse starts at, Hz (0 = unpaced). A rate ' +
                    'set on the device wins over it.',
            ),
        buttonActions: z
            .array(MouseButtonActionSchema.nullable())
            .length(8)
            .optional()
            .describe(
                'A mouse, or a keyboard with a pointer: what physical button i does instead of what ' +
                    'buttonMap says; null = the button map.',
            ),
    })
    .superRefine((m, ctx) => {
        if (
            m.dpiStage !== undefined &&
            m.dpiStage >= (m.dpiStages?.length ?? 1)
        ) {
            ctx.addIssue({
                code: 'custom',
                path: ['dpiStage'],
                message: 'dpiStage must index into dpiStages',
            })
        }
    })
    .describe(
        'Mouse settings: sensor CPI, auto mouse-layer timeout, an ' +
            'acceleration curve of [speedIn, multX100] points, axis inverts / ' +
            'swap, scroll divisor and button map, DPI stages, and a mouse ' +
            "image's button actions.",
    )

// pattern-check: skip declarative zod schemas for sensor settings (sensor-settings plan §4b)
const SensorValueSchema = z.union([z.boolean(), z.number().int(), z.string()])

/** Why `value` does not suit setting `key`, or null when it does: a BOOL takes
 *  a boolean (or 0 / 1), an INT a number, an ENUM a code or an option name. A
 *  hex key (`0x16`, an id with no registry name) takes a number or boolean. */
function sensorValueIssue(key: string, value: unknown): string | null {
    const reg = registrySetting(key)
    if (!reg) {
        return typeof value === 'string'
            ? `"${key}" has no option names: give its value as a number`
            : null
    }
    if (typeof value !== 'string') return null
    if (reg.options?.some((o) => o.name === value)) return null
    const names = reg.options?.map((o) => o.name).join(', ')
    return names
        ? `"${value}" is not an option of ${key} (${names})`
        : `${key} takes a ${reg.type === 'bool' ? 'boolean' : 'number'}`
}

/** Sensor settings by registry name. `strict` also refuses a name the
 *  registry does not have (and that is not a hex id). */
function sensorValuesSchema(strict: boolean) {
    return z
        .record(z.string(), SensorValueSchema)
        .superRefine((values, ctx) => {
            for (const [key, value] of Object.entries(values)) {
                if (strict && sensorSettingId(key) === undefined) {
                    ctx.addIssue({
                        code: 'custom',
                        path: [key],
                        message: `"${key}" is not a sensor setting name`,
                    })
                    continue
                }
                const issue = sensorValueIssue(key, value)
                if (issue)
                    ctx.addIssue({
                        code: 'custom',
                        path: [key],
                        message: issue,
                    })
            }
        })
}

export const DeviceSensorSchema = z
    .object({
        index: z
            .number()
            .int()
            .min(0)
            .max(255)
            .optional()
            .describe("Which of the device's sensors (default 0, the first)."),
        settings: sensorValuesSchema(false)
            .optional()
            .describe(
                'Values the user set, by registry name (liftCutoff, angleSnap, …): a ' +
                    'BOOL as a boolean, an INT as a number, an ENUM as its code or ' +
                    'option name. A setting left out stays on the device default; a ' +
                    'name the device does not list is kept but not compiled.',
            ),
    })
    .describe("A device's sensor settings.")

export const NodeSensorSchema = z
    .looseObject({
        part: z
            .number()
            .int()
            .min(0)
            .max(255)
            .optional()
            .describe(
                "Which of the device's parts the defaults are for, by part index " +
                    '(its place among the board parts; default 0).',
            ),
        defaults: sensorValuesSchema(true)
            .optional()
            .describe(
                "The product's defaults for the sensor, by registry name: built " +
                    'into the board and written to the device, under any value ' +
                    'the user sets.',
            ),
    })
    .describe("The node's sensor.")

export const BoardSensorSchema = z
    .object({
        part: z
            .string()
            .min(1)
            .describe('The sensor part id, e.g. "pixart,paw3395".'),
        bus: z
            .string()
            .min(1)
            .describe(
                'Node label of the SPI bus it sits on, e.g. "arduino_spi".',
            ),
        cs: z
            .string()
            .optional()
            .describe(
                "Chip-select GPIO; written as the bus's cs-gpios. Leave it out when " +
                    'the bus already lists it first.',
            ),
        motion: z.string().min(1).describe('MOTION (interrupt) GPIO.'),
        reset: z.string().optional().describe('NRESET GPIO, when wired.'),
        spiMaxHz: z
            .number()
            .int()
            .positive()
            .optional()
            .describe('SPI clock, Hz (default 8000000).'),
        cpi: z
            .object({
                native: z
                    .number()
                    .int()
                    .positive()
                    .describe('Counts per inch the sensor reports as wired.'),
                min: z.number().int().positive().optional(),
                max: z.number().int().positive().optional(),
                step: z.number().int().positive().optional(),
            })
            .refine((c) => (c.min ?? 100) <= (c.max ?? 3200), {
                message: 'cpi.min is above cpi.max',
            })
            .optional()
            .describe(
                'The pointer (remappr,mouse): the native resolution and the DPI ' +
                    'range a config or the app may pick (default 100..3200 by 100).',
            ),
        side: PartSideSchema,
    })
    .describe('A motion sensor on SPI, for the board generator.')

// pattern-check: skip declarative zod schemas mirroring the extra-input and slider bindings
export const BoardButtonSchema = z
    .object({
        key: z
            .number()
            .int()
            .nonnegative()
            .describe('The keyboard.keys index of the button (after every matrix key; see docs/json-config.md for the order).'),
        pin: z.string().min(1).describe('The button pin, wired to ground.'),
        code: z
            .string()
            .regex(/^INPUT_(KEY|BTN)_[A-Z0-9_]+$/, 'an INPUT_KEY_* or INPUT_BTN_* code')
            .optional()
            .describe('The input code it reports (default INPUT_KEY_F13 onward).'),
    })
    .describe('An off-matrix button on its own pin (gpio-keys + remappr,extra-input).')

export const BoardSliderSchema = z
    .object({
        adc: z.lazy(() => BoardAdcChannelSchema),
        function: z
            .enum(['rgb-brightness'])
            .optional()
            .describe('What it controls while the config binds it to nothing.'),
        deadband: z.number().int().min(0).max(255).optional(),
        pollMs: z.number().int().positive().optional(),
        side: PartSideSchema,
    })
    .describe('An analog slider on an ADC channel (remappr,slider).')

export const AXES = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const

export const BoardAnalogAxesSchema = z
    .object({
        pollMs: z.number().int().positive().optional().describe('How often the axes are read (default 15 ms).'),
        axes: z
            .array(
                z.object({
                    adc: z.lazy(() => BoardAdcChannelSchema),
                    axis: z.enum(AXES).describe('The joystick axis it drives (INPUT_ABS_*).'),
                    inMin: z.number().int().describe('Raw ADC reading at one end.'),
                    inMax: z.number().int().describe('Raw ADC reading at the other end.'),
                    deadzone: z.number().int().min(0).optional().describe('Raw counts around the centre that read as centred.'),
                    invert: z.boolean().optional(),
                }),
            )
            .min(1),
    })
    .describe("A joystick's analog axes, one ADC channel each (Zephyr analog-axis).")

export const INPUT_FORMS = ['keyboard', 'macropad', 'mouse', 'gamepad', 'flightstick'] as const
export const INPUT_CLASSES = [
    'key', 'button', 'encoder', 'wheel', 'sensor', 'stick', 'trigger', 'hat', 'axis', 'slider', 'display',
] as const
export const INPUT_SHAPES = [
    'auto', 'key', 'round', 'pill', 'stick', 'dpad', 'hat', 'trigger', 'trigger-side', 'wheel', 'ring', 'knob',
    'sensor', 'mouse-left', 'mouse-right', 'screen',
] as const

export const BoardInputLayoutSchema = z
    .object({
        form: z.enum(INPUT_FORMS).optional().describe('The physical form; default: from the personality.'),
        controls: z
            .array(
                z.object({
                    class: z.enum(INPUT_CLASSES),
                    shape: z.enum(INPUT_SHAPES).optional(),
                    x: z.number(),
                    y: z.number(),
                    w: z.number().positive(),
                    h: z.number().positive(),
                    r: z.number().optional().describe('Rotation in degrees, clockwise.'),
                    position: z.number().int().min(0).optional().describe('Binding position (a button\'s index).'),
                    label: z.string().min(1).max(32).optional(),
                }),
            ),
    })
    .describe(
        'Where every input of a mouse or joystick sits, for the app to draw it (remappr,input-layout). ' +
            'Key units, top-left corner, like keyboard.keys. A keyboard needs none.',
    )

// pattern-check: skip declarative zod schemas mirroring the firmware power bindings
/** A devicetree macro token (`ADC_GAIN_1_6`, `NRF_SAADC_AIN4`) or a number. */
const DtToken = z.union([
    z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'a devicetree macro like ADC_GAIN_1_6'),
    z.number().int().nonnegative(),
])

export const BoardAdcChannelSchema = z
    .object({
        adc: z
            .string()
            .min(1)
            .describe('Node label of the ADC, e.g. "adc" (nRF) or "adc1" (STM32).'),
        channel: z.number().int().min(0).max(31).describe('ADC channel number.'),
        setup: z
            .object({
                gain: z
                    .string()
                    .regex(/^ADC_GAIN_[0-9_]+$/, 'an ADC_GAIN_* name')
                    .describe('zephyr,gain, e.g. "ADC_GAIN_1_6".'),
                reference: z
                    .string()
                    .regex(/^ADC_REF_[A-Z0-9_]+$/, 'an ADC_REF_* name')
                    .describe('zephyr,reference, e.g. "ADC_REF_INTERNAL".'),
                acquisitionTime: DtToken.optional().describe(
                    'zephyr,acquisition-time (default ADC_ACQ_TIME_DEFAULT).',
                ),
                inputPositive: DtToken.optional().describe(
                    'zephyr,input-positive, e.g. "NRF_SAADC_AIN4"; required on nRF.',
                ),
                resolution: z
                    .number()
                    .int()
                    .min(1)
                    .max(24)
                    .describe(
                        'zephyr,resolution in bits, e.g. 12. Required: without it ' +
                            'the channel setup fails and the channel is never read.',
                    ),
                oversampling: z.number().int().min(0).max(8).optional(),
            })
            .optional()
            .describe(
                'The channel node to write on the ADC. Leave it out when the ' +
                    'board already configures the channel.',
            ),
    })
    .describe('One ADC channel, for the board generator.')

export const BoardBatterySchema = z
    .object({
        adc: BoardAdcChannelSchema.optional().describe(
            'The ADC channel the cell is read on, behind `divider`.',
        ),
        divider: z
            .object({
                outputOhms: z.number().int().positive(),
                fullOhms: z.number().int().positive(),
            })
            .refine((d) => d.outputOhms <= d.fullOhms, {
                message: 'outputOhms is part of fullOhms, so it cannot be larger',
            })
            .optional()
            .describe('Vadc = Vcell * outputOhms / fullOhms (default 1 / 2).'),
        fuelGauge: z
            .string()
            .min(1)
            .optional()
            .describe('Node label of a fuel gauge or PMIC the board defines.'),
        charging: z
            .string()
            .min(1)
            .optional()
            .describe('Charger status pin, active while charging.'),
        chargingActiveHigh: z
            .boolean()
            .optional()
            .describe(
                'The charger drives the status pin high while charging. Default: ' +
                    'active low with a pull-up (an open-drain CHRG output).',
            ),
        ocvCurve: z
            .array(
                z.tuple([
                    z.number().int().min(0).max(10000),
                    z.number().int().min(0).max(100),
                ]),
            )
            .min(2)
            .optional()
            .describe(
                '[millivolts, percent] breakpoints by strictly descending voltage.',
            ),
    })
    .superRefine((b, ctx) => {
        if (b.chargingActiveHigh !== undefined && !b.charging)
            ctx.addIssue({
                code: 'custom',
                path: ['chargingActiveHigh'],
                message: 'chargingActiveHigh goes with charging',
            })
        if (!b.adc === !b.fuelGauge)
            ctx.addIssue({
                code: 'custom',
                message: 'set exactly one of adc and fuelGauge',
            })
        if (b.divider && !b.adc)
            ctx.addIssue({
                code: 'custom',
                path: ['divider'],
                message: 'divider goes with adc',
            })
        const mv = (b.ocvCurve ?? []).map(([v]) => v)
        if (mv.some((v, i) => i > 0 && v >= mv[i - 1]))
            ctx.addIssue({
                code: 'custom',
                path: ['ocvCurve'],
                message: 'ocvCurve voltages must strictly descend',
            })
    })
    .describe('The battery and where its charge is measured (remappr,battery).')

export const STATUS_LED_FUNCTIONS = [
    'link',
    'pairing',
    'bonded',
    'heartbeat',
    'activity',
    'battery',
] as const

export const BoardStatusLedSchema = z
    .object({
        function: z.enum(STATUS_LED_FUNCTIONS),
        pin: z
            .string()
            .min(1)
            .optional()
            .describe('The LED pin; the generator declares the LED.'),
        activeLow: z
            .boolean()
            .optional()
            .describe('With `pin`: the LED lights when the pin is low.'),
        led: z
            .string()
            .min(1)
            .optional()
            .describe('Node label of an LED the board already declares, e.g. "led0".'),
        blinkMs: z.number().int().min(0).max(60000).optional(),
        flashMs: z.number().int().min(0).max(60000).optional(),
    })
    .superRefine((s, ctx) => {
        if (!s.pin === !s.led)
            ctx.addIssue({ code: 'custom', message: 'set exactly one of pin and led' })
        if (s.activeLow !== undefined && !s.pin)
            ctx.addIssue({
                code: 'custom',
                path: ['activeLow'],
                message: 'activeLow goes with pin',
            })
    })
    .describe('A status LED and what it shows (remappr,status-led).')

export const BoardPowerOffSchema = z
    .object({
        partialWake: z
            .boolean()
            .optional()
            .describe('Power off even when only some inputs can wake the device.'),
        wakeFirst: z
            .array(z.string().min(1))
            .optional()
            .describe(
                'Input pins that take their wake-up line before others on it ' +
                    '(chips with dedicated wake lines).',
            ),
    })
    .describe('Power-off choices the chip leaves open (remappr,power-off).')

// pattern-check: skip declarative zod schemas mirroring the node-bus and radio bindings
export const BoardNodeBusPortSchema = z
    .object({
        uart: z
            .string()
            .min(1)
            .describe('Node label of the UART/USART the port runs on, e.g. "usart2".'),
        direction: z
            .enum(['downstream', 'upstream'])
            .optional()
            .describe('upstream faces the main (at most one); default downstream.'),
        detect: z
            .string()
            .min(1)
            .optional()
            .describe('Presence-detect pin, asserted while a node is plugged in.'),
        detectActiveLow: z
            .boolean()
            .optional()
            .describe(
                'The detect pin reads low while a node is plugged in (pulled up). ' +
                    'Default: high, pulled down.',
            ),
        sideStrap: z
            .string()
            .min(1)
            .optional()
            .describe('Side strap pin fixed by the PCB: asserted = right half.'),
        sideStrapActiveLow: z
            .boolean()
            .optional()
            .describe('The strap reads low on the right half (default high).'),
        label: z.string().min(1).max(16).optional().describe('Port name for logs.'),
        currentSpeed: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("The UART's baud rate (current-speed)."),
        pinctrl: z
            .array(z.string().min(1))
            .optional()
            .describe('The UART pinctrl phandles, e.g. ["&usart2_tx_pd5", "&usart2_rx_pd6"].'),
        dmas: z
            .string()
            .optional()
            .describe('The UART tx and rx DMA channels, raw "<...>, <...>" (STM32).'),
    })
    .describe('One node-bus port: an inter-node link on a UART (remappr,node-bus-port).')

export const BoardUartClusterPortSchema = BoardNodeBusPortSchema.omit({ direction: true })
    .extend({ transport: z.literal('uart').optional().describe('Default.') })
    .describe("A same-image split's link on a UART (remappr,cluster-port, direction auto).")

export const BoardBlePeerPortSchema = z
    .object({
        transport: z
            .enum(['ble-peer', 'esb-peer'])
            .describe('The radio the halves talk over: BLE (§8.5) or ESB (§8.4).'),
        sideStrap: z
            .string()
            .min(1)
            .optional()
            .describe('Side strap pin fixed by the PCB: asserted = right half.'),
        sideStrapActiveLow: z
            .boolean()
            .optional()
            .describe('The strap reads low on the right half (default high).'),
        label: z.string().min(1).max(16).optional().describe('Port name for logs.'),
    })
    .describe(
        "A same-image split's radio peer link (remappr,cluster-port): half to half over BLE " +
            '(§8.5; adds at least 7.5 ms, not for gaming) or ESB (§8.4), single-chip nRF only.',
    )

export const BoardClusterPortSchema = z.union([BoardBlePeerPortSchema, BoardUartClusterPortSchema])

export const BoardRadioLinkSchema = z
    .object({
        spi: z.string().min(1).describe('Node label of the SPI bus to the radio chip.'),
        cs: z
            .string()
            .optional()
            .describe("Chip select; written as the bus's cs-gpios. Leave out when the bus lists it."),
        dataReady: z.string().min(1).describe('DATA_READY pin, driven by the radio chip.'),
        reset: z.string().optional().describe('Reset pin of the radio chip, when wired.'),
        spiMaxHz: z.number().int().positive().optional().describe('SPI clock, Hz (default 8000000).'),
    })
    .describe('The radio chip on SPI (remappr,spi-link): the 2.4 GHz link of a split board.')

export const BoardRadioSchema = z
    .strictObject({
        channelSeed: z
            .array(z.number().int().min(0).max(100))
            .min(8, 'at least 8 channels: the hop map is the first 8 (REMAPPR_RADIO_HOP_MIN)')
            .max(101, 'at most 101 channels: there are 101 (0..100)')
            .refine((a) => new Set(a).size === a.length, {
                message: 'a channel is listed twice; the radio refuses a seed with duplicates',
            })
            .describe(
                'RF channels (0..100, no duplicates, at least 8) the dongle seeds its ' +
                    'hop map from (the first 8) and a node hunts; dongle and node ' +
                    'should agree.',
            )
            .optional(),
        txPowerDbm: z
            .number()
            .int()
            .min(-40)
            .max(8)
            .optional()
            .describe('Transmit power of every 2.4 GHz frame, dBm (default +8 on the nRF52840, else 0).'),
        autoPair: z
            .boolean()
            .optional()
            .describe('Pair with a dongle on its own while unbonded (default on); off waits for a pair request.'),
        rateCapHz: z
            .number()
            .int()
            .min(125)
            .max(8000)
            .optional()
            .describe('A mouse: the highest report rate over the dongle, Hz (default 1000).'),
        gamepad: z
            .boolean()
            .optional()
            .describe('A dongle: its gamepad interface for joysticks paired over the radio (default on).'),
    })
    .describe('2.4 GHz radio facts (remappr,radio-config) and build settings.')

// pattern-check: skip declarative zod schemas mirroring the haptic, led-zone and display bindings
export const BoardHapticSchema = z
    .object({
        pwm: z.string().min(1).describe('Node label of the PWM controller, e.g. "pwm0".'),
        channel: z.number().int().min(0).max(31),
        periodNs: z
            .number()
            .int()
            .positive()
            .describe('PWM period, ns: a fact of the actuator and its driver.'),
        inverted: z.boolean().optional().describe('Inverted PWM polarity.'),
        pinctrl: z
            .array(z.string().min(1))
            .optional()
            .describe("The PWM controller's pinctrl phandles, when the board sets none."),
    })
    .describe('A haptic actuator on a PWM channel (remappr,haptic).')

export const LED_ZONE_TARGETS = ['underglow', 'backlight', 'per-key', 'indicator'] as const

export const BoardLedZoneSchema = z
    .object({
        target: z.enum(LED_ZONE_TARGETS),
        offset: z.number().int().nonnegative(),
        length: z.number().int().positive(),
    })
    .describe('A slice of the LED strip for one lighting role (remappr,led-zone).')

/** A devicetree property value for a panel driver: a number, a cell list,
 *  a flag (true) or a string. */
const DtPropValue = z.union([
    z.number().int().nonnegative(),
    z.array(z.number().int().nonnegative()),
    z.boolean(),
    z.string(),
])

export const BoardPanelSchema = z
    .object({
        part: z.string().min(1).describe('The panel driver compatible, e.g. "solomon,ssd1306fb".'),
        bus: z.string().min(1).describe('Node label of its I2C or SPI bus.'),
        reg: z.number().int().nonnegative().describe('Its address (I2C) or chip select (SPI).'),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        busHz: z.number().int().positive().optional().describe("The bus's clock-frequency."),
        props: z
            .record(z.string().regex(/^[a-z][a-z0-9,-]*$/), DtPropValue)
            .optional()
            .describe("The driver's own properties, by devicetree name."),
    })
    .describe('A display panel node the shield declares.')

export const BoardDisplaySchema = z
    .object({
        panel: z
            .union([z.string().min(1), BoardPanelSchema])
            .describe('Node label of a panel the board has, or a panel to declare.'),
        defaults: z
            .record(z.string(), z.union([z.boolean(), z.number().int(), z.string()]))
            .optional()
            .describe('The part defaults (brightness, invert, rotation) by registry name.'),
    })
    .describe('A display part on a panel (remappr,display).')

// pattern-check: skip declarative zod schemas mirroring TBL_JOYSTICK and the gamepad actions
const JOYSTICK_AXES = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const
/** Binding positions a joystick takes (firmware JOYSTICK_POSITIONS_MAX). */
export const JOYSTICK_POSITIONS = 40

export const JoystickAxisSchema = z
    .object({
        input: z.number().int().min(0).max(5),
        out: z.enum(JOYSTICK_AXES).nullable(),
        invert: z.boolean().optional(),
        radial: z
            .boolean()
            .optional()
            .describe(
                'With its partner input (input ^ 1, the other axis of the stick): ' +
                    "deadzones and curve on the stick's distance from centre.",
            ),
        curve: z
            .enum(['linear', 'aggressive', 'relaxed', 'precise'])
            .optional(),
        inner: z.number().int().min(0).max(99).optional(),
        outer: z.number().int().min(0).max(99).optional(),
    })
    .refine((a) => (a.inner ?? 0) + (a.outer ?? 0) < 100, {
        message: 'inner + outer must stay under 100',
        path: ['outer'],
    })
    .describe('What one analog input does: its axis, invert, curve, deadzones.')

export const JoystickButtonActionSchema = z
    .discriminatedUnion('action', [
        z.object({ action: z.literal('none') }),
        z.object({
            action: z.literal('button'),
            button: z.number().int().min(1).max(32),
        }),
        z.object({
            action: z.literal('hat'),
            dir: z.number().int().min(0).max(7),
        }),
        z.object({ action: z.literal('batteryShow') }),
        z.object({ action: z.literal('unpair') }),
        z.object({ action: z.literal('peerPair') }),
        z.object({ action: z.literal('factoryReset') }),
        z.object({
            action: z.literal('axis'),
            axis: z.enum(JOYSTICK_AXES),
            value: z.number().int().min(-32767).max(32767),
        }),
    ])
    .describe('A gamepad action on a joystick button.')

export const JoystickSchema = z
    .object({
        hatWays: z
            .union([z.literal(4), z.literal(8)])
            .optional()
            .describe(
                '4 or 8 (default 8); a 4-way hat reports a diagonal as its vertical.',
            ),
        axes: z
            .array(JoystickAxisSchema)
            .max(6)
            .optional()
            .describe(
                'One entry per analog input that differs from its default.',
            ),
        buttonActions: z
            .array(JoystickButtonActionSchema.nullable())
            .max(JOYSTICK_POSITIONS)
            .optional()
            .describe(
                'By binding position: what the button does instead of its ' +
                    'default; null = the default.',
            ),
    })
    .superRefine((j, ctx) => {
        const seen = new Set<number>()
        for (const [i, a] of (j.axes ?? []).entries()) {
            if (seen.has(a.input)) {
                ctx.addIssue({
                    code: 'custom',
                    path: ['axes', i, 'input'],
                    message: `input ${a.input} is listed twice`,
                })
            }
            seen.add(a.input)
        }
    })
    .describe(
        'Joystick settings: hat ways, ' +
            'per-input axis mapping, curve and deadzones, and button actions. ' +
            'Calibration stays on the device.',
    )

// pattern-check: skip plain zod wire-DTO schema mirroring TBL_CLUSTER
export const ClusterNodeSchema = z
    .object({
        uid: z
            .string()
            .regex(/^[0-9a-fA-F]*$/, 'uid must be hex')
            .describe('Hardware UID, hex string (≤16 bytes / 32 hex chars).'),
        positionBase: z.number().int().nonnegative(),
        rows: z.number().int().nonnegative(),
        cols: z.number().int().nonnegative(),
        encoderBase: z.number().int().nonnegative().optional(),
        pointerBase: z.number().int().nonnegative().optional(),
    })
    .describe(
        "One node's hardware UID and where its keys, knobs and pointers start " +
            'in the shared position list (used when followers send key positions).',
    )

// pattern-check: skip plain zod wire-DTO schema mirroring one TBL_CLUSTER v2 side entry
export const ClusterSideSchema = z
    .object({
        side: z.number().int().min(0).max(254),
        rows: z.number().int().min(0).max(255),
        cols: z.number().int().min(0).max(255),
        encoders: z.number().int().min(0).max(255).optional(),
        sliders: z.number().int().min(0).max(255).optional(),
    })
    .describe("One side of the cluster side map (§5.3): its key, encoder and slider span.")

// pattern-check: skip plain zod wire-DTO schema mirroring TBL_LINK_PROFILE
export const LinkProfileSchema = z
    .object({
        profile: z.enum(['balanced', 'gaming', 'powerSave']),
        overrides: z
            .array(
                z.object({
                    knob: z.number().int().min(0).max(8),
                    value: z.number().int().nonnegative(),
                }),
            )
            .optional(),
    })
    .describe(
        'Link and latency profile between wired nodes: a base profile plus ' +
            'per-setting overrides (wire speed, how fast a main node is chosen, ' +
            'power tier, Bluetooth link to the computer). Left out = the balanced default.',
    )

// pattern-check: skip plain zod wire-DTO schema mirroring TBL_RADIO
// Ranges mirror the firmware (radio_settings.h REMAPPR_RADIO_*), so a config
// that passes here is never refused by the node.
export const RadioSettingsSchema = z
    .object({
        autoPair: z
            .boolean()
            .optional()
            .describe(
                'Arm pairing on its own while the node has no dongle bond (default ' +
                    'on). Off: pairing waits for an explicit request.',
            ),
        inputRepeats: z
            .number()
            .int()
            .min(1)
            .max(8)
            .optional()
            .describe(
                'Sends per input change, keyboard state and media/system keys ' +
                    'alike (default 3).',
            ),
        keepaliveMs: z
            .number()
            .int()
            .min(20)
            .max(1000)
            .optional()
            .describe(
                'Idle re-send period, ms (default 40). Keep it below the dongle ' +
                    'failsafe with room for one lost frame, or the dongle releases ' +
                    'a key held without change.',
            ),
        beaconLossMs: z
            .number()
            .int()
            .min(200)
            .max(10000)
            .optional()
            .describe(
                'No dongle beacon for this long means the link is lost, ms ' +
                    '(default 600).',
            ),
        pollMs: z
            .number()
            .int()
            .min(0)
            .max(40)
            .optional()
            .describe(
                'Poll period while a relayed request is open, ms (default 1; 0 = ' +
                    'no polling). Each poll collects a waiting request from the dongle.',
            ),
        pollLingerMs: z
            .number()
            .int()
            .min(0)
            .max(5000)
            .optional()
            .describe('Keep polling this long after the last reply, ms (default 250).'),
    })
    .describe(
        "The node's 2.4 GHz link settings. A field left out keeps " +
            'the firmware default. On a split board the main MCU forwards them to ' +
            'the radio chip.',
    )

// pattern-check: skip plain zod wire-DTO schema mirroring TBL_POWER
// Ranges mirror the firmware (power.h REMAPPR_POWER_*_MS_MIN/MAX): 0 = never.
const powerTimeout = (min: number, max: number, what: string) =>
    z
        .union([z.literal(0), z.number().int().min(min).max(max)])
        .optional()
        .describe(what)

export const PowerSettingsSchema = z
    .object({
        idleMs: powerTimeout(
            1000,
            3_600_000,
            'No input this long dims the outputs and rests the sensors, ms ' +
                '(0 = never, else 1 s..1 h; default 5 s).',
        ),
        sleepMs: powerTimeout(
            10_000,
            86_400_000,
            'No input this long puts the device to sleep; the next input wakes ' +
                'it, ms (0 = never, else 10 s..24 h; default 5 min).',
        ),
        offMs: powerTimeout(
            60_000,
            604_800_000,
            'No input this long powers the device off; a key or a move restarts ' +
                'it, ms (0 = never, else 1 min..7 days; default never).',
        ),
    })
    .describe(
        'When the device dims, sleeps and powers off on battery. ' +
            'A field left out keeps the firmware default. On external power ' +
            'nothing sleeps.',
    )

// pattern-check: skip plain zod wire-DTO schema mirroring TBL_UPDATE
// Ranges mirror the firmware (config_blob.h REMAPPR_UPDATE_*).
export const UpdateSettingsSchema = z
    .strictObject({
        confirmWindowS: z
            .number()
            .int()
            .min(5)
            .max(600)
            .optional()
            .describe('Seconds a new image has to pass its checks before it reverts (5..600; default 60).'),
        confirmChecks: z
            .array(z.enum(['usb', 'app']))
            .optional()
            .describe(
                'What a new image waits for before it keeps itself: usb (a host ' +
                    'configured it), app (the app confirmed it). Default: the board\'s.',
            ),
        bootloaderRoute: z
            .number()
            .int()
            .min(0)
            .max(254)
            .optional()
            .describe('The update route the bootloader key enters (default: the first software can enter).'),
    })
    .describe('How a firmware update confirms itself. A field left out keeps the firmware default.')

// pattern-check: skip adding well-known optional fields to an existing zod schema
const px = (min: number) => z.number().int().min(min).max(255)

const ScreenWidgetSchema = z
    .object({
        kind: z.enum(['text', 'value', 'bar', 'image', 'clock', 'rect']),
        x: px(0),
        y: px(0),
        w: px(1),
        h: px(1),
        font: z.enum(['small', 'large']).optional(),
        align: z.enum(['left', 'centre', 'right']).optional(),
        invert: z.boolean().optional(),
        frame: z.boolean().optional(),
        text: z.string().max(255).optional(),
        source: z.string().optional(),
        max: z.number().int().min(1).max(65535).optional(),
        format: z.enum(['hm', 'hms', 'date']).optional(),
        image: z
            .object({ width: px(1), height: px(1), data: z.string() })
            .optional(),
    })
    .superRefine((w, ctx) => {
        // What each kind needs to draw anything.
        const needs: Record<string, (keyof typeof w)[]> = {
            text: ['text'],
            value: ['source'],
            bar: ['source', 'max'],
            image: ['image'],
        }
        for (const key of needs[w.kind] ?? []) {
            if (w[key] === undefined) {
                ctx.addIssue({
                    code: 'custom',
                    path: [key],
                    message: `a ${w.kind} widget needs "${key}"`,
                })
            }
        }
    })
    .describe('One widget of a screen page, in the panel\'s logical pixels.')

export const DisplaysSchema = z
    .array(
        z.object({
            part: z.number().int().min(0).max(255),
            pages: z
                .array(
                    z.object({
                        default: z.boolean().optional(),
                        widgets: z.array(ScreenWidgetSchema),
                    }),
                )
                .min(1),
            settings: sensorValuesSchema(false)
                .optional()
                .describe(
                    "The display part's own settings by registry name (brightness, " +
                        'invert, rotation, ...); a setting left out stays on the default.',
                ),
        }),
    )
    .describe('What each display shows: its part index and its pages (TBL_DISPLAY).')

// pattern-check: skip declarative zod schema moved from device.ts so node.dongle can use it
export const DongleSettingsSchema = z
    .object({
        nkro: z
            .boolean()
            .optional()
            .describe(
                'Route keystrokes out the NKRO interface (true) or the boot 6KRO ' +
                    'interface (false, BIOS-safe). A live NKRO switch made after ' +
                    'this config is saved stands until the next config.',
            ),
        pairWindowMs: z
            .number()
            .int()
            .min(5000)
            .max(600000)
            .optional()
            .describe('How long the pairing window stays open, ms (default 30000).'),
        pairDoneReplayMs: z
            .number()
            .int()
            .min(0)
            .max(30000)
            .optional()
            .describe(
                'After a bond, how long a lost PAIR_DONE is replayed to the node, ms ' +
                    '(default 2000).',
            ),
        failsafeMs: z
            .number()
            .int()
            .min(50)
            .max(2000)
            .optional()
            .describe(
                'A node silent this long gets an all-keys-up report, ms (default 100).',
            ),
        rosterLiveMs: z
            .number()
            .int()
            .min(100)
            .max(60000)
            .optional()
            .describe(
                'A node silent this long is listed offline, ms (default 1500). Not ' +
                    'below the failsafe.',
            ),
        hidSubmitTimeoutMs: z
            .number()
            .int()
            .min(0)
            .max(50)
            .optional()
            .describe(
                'How long a USB report waits for the host to read the previous ' +
                    'one before it is held for later, ms (default 2).',
            ),
    })
    .superRefine((d, ctx) => {
        const failsafe = d.failsafeMs ?? 100
        if (d.rosterLiveMs !== undefined && d.rosterLiveMs < failsafe) {
            ctx.addIssue({
                code: 'custom',
                path: ['rosterLiveMs'],
                message: `rosterLiveMs (${d.rosterLiveMs}) must not be below the failsafe (${failsafe} ms)`,
            })
        }
    })
    .describe('2.4 GHz dongle settings.')


export const NodeSchema = z
    .looseObject({
        functions: z
            .array(z.enum(NODE_FUNCTIONS))
            .optional()
            .describe(
                'What the node does, each at most once. A pointer or a gamepad can share a node ' +
                    'with a keyboard, not with each other alone. Absent: what the personality means.',
            ),
        personality: z
            .enum(['keyboard', 'mouse', 'joystick', 'dongle'])
            .optional()
            .describe('Derived from `functions` when that is written.'),
        mouse: MouseSchema.optional(),
        role: z.enum(['coordinator', 'follower']).optional(),
        forwardMode: z.enum(['resolved', 'physical']).optional(),
        clusterMode: z.enum(['auto', 'alone']).optional(),
        clusterPower: z.enum(['auto', 'follow', 'own']).optional(),
        cluster: z.array(ClusterNodeSchema).optional(),
        clusterSides: z.array(ClusterSideSchema).optional(),
        linkProfile: LinkProfileSchema.optional(),
        radio: RadioSettingsSchema.optional(),
        power: PowerSettingsSchema.optional(),
        update: UpdateSettingsSchema.optional(),
        sensor: NodeSensorSchema.optional(),
        displays: DisplaysSchema.optional(),
        joystick: JoystickSchema.optional(),
        dongle: DongleSettingsSchema.optional(),
        security: z
            .strictObject({
                hostAuth: z
                    .literal(true)
                    .optional()
                    .describe('Host authentication on the control channel in every build (a release build has it anyway).'),
                clusterId: z
                    .number()
                    .int()
                    .min(1)
                    .max(0xffffffff)
                    .optional()
                    .describe('A cluster id built in, for halves sold together (an id the app sets beats it).'),
                clusterIdLock: z.boolean().optional().describe('The app cannot change the built-in cluster id.'),
                clusterKey: z
                    .enum(['app', 'device', 'off'])
                    .optional()
                    .describe(
                        'Who makes the cluster key that signs the election: the app (default) or the ' +
                            'devices; off runs an unauthenticated election. The key itself is never in a file.',
                    ),
            })
            .optional()
            .describe('Security settings built into the image (never a key).'),
    })
    .superRefine((node, ctx) => {
        for (const { path, message } of functionListProblems(node)) ctx.addIssue({ code: 'custom', path, message })
    })
    .describe(
        'Per-personality node configuration; a dongle has a limited surface, a ' +
            'mouse node carries pointer settings, etc. Extra fields preserved.',
    )

export const FirmwareSettingsSchema = z
    .record(z.string(), z.looseObject({}))
    .describe(
        'Per-target firmware settings keyed by compiler-target id (remappr/zmk/…).',
    )

// pattern-check: skip declarative zod schema for the device links (boards plan §4.2)
const LinkTransport = z.enum(['esb', 'usart', 'uart', 'ble', 'i2c', 'spi'])

export const CommunicationSchema = z
    .strictObject({
        nodeBus: z
            .strictObject({
                role: z.enum(['main', 'follower']),
                transport: LinkTransport.describe('usart runs on a plain UART where the SoC has no USART.'),
                bus: z.string().min(1).optional().describe('The peripheral\'s node label ("usart2", "uart0").'),
                nodeId: z
                    .number()
                    .int()
                    .min(0)
                    .max(65534)
                    .optional()
                    .describe('This node\'s static node-bus id (the main is 0); a fixed member sets its own.'),
                priority: z
                    .number()
                    .int()
                    .min(0)
                    .max(255)
                    .optional()
                    .describe('With failover "election": this node\'s election priority, higher wins (default 0).'),
                failover: z
                    .enum(['none', 'degrade', 'election'])
                    .optional()
                    .describe(
                        'When the main is lost: none; degrade (followers go standalone); election ' +
                            '(a scored, authenticated election picks a new main).',
                    ),
            })
            .optional()
            .describe('The wired node bus: a main hosts followers, a follower forwards to its main.'),
        wireless: z
            .strictObject({
                protocols: z.array(z.enum(['esb', 'ble'])).optional(),
                coproc: z
                    .strictObject({
                        controller: z.string().min(1).describe('Catalog controller id or Zephyr target of the radio MCU.'),
                        bus: z.string().min(1).describe('SPI node label on this board ("spi1").'),
                        cs: z.string().min(1),
                        irq: z.string().min(1).describe('The radio MCU\'s DATA_READY line.'),
                        reset: z.string().min(1).optional(),
                    })
                    .optional()
                    .describe('A companion radio MCU on SPI: board-gen adds its `coproc` image.'),
            })
            .optional(),
        split: z
            .strictObject({ link: LinkTransport })
            .optional()
            .describe('How a split board\'s halves link.'),
    })
    .describe('How the device talks to other devices (boards plan §4.2).')

const BaseKeymapSchema = z.object({
    schemaVersion: z.literal(1),
    kind: z.literal('remappr.keymap'),
    meta: z.object({
        name: z.string(),
        author: z.string().optional(),
        version: z.string().optional(),
        description: z.string().optional(),
        target: z.enum(BUILTIN_TARGETS).nullable().default(null),
        vendorId: z
            .string()
            .optional()
            .describe('USB vendor id, hex string e.g. "0xFEED".'),
        productId: z
            .string()
            .optional()
            .describe('USB product id, hex string e.g. "0x0001".'),
    }),
    defaults: z
        .object({
            tappingTermMs: z.number().int().positive().optional(),
            quickTapMs: z.number().int().nonnegative().optional(),
            comboTimeoutMs: z.number().int().positive().optional(),
            // §20 runtime debounce (LAYER timing tail); 0/absent = keep the
            // firmware/devicetree value.
            releaseDebounceMs: z.number().int().nonnegative().optional(),
            pressDebounceMs: z.number().int().nonnegative().optional(),
            matrixPressDebounceMs: z.number().int().nonnegative().optional(),
            matrixReleaseDebounceMs: z.number().int().nonnegative().optional(),
            // v3 engine timing tail (LAYER dlen >= 24); 0/absent = firmware
            // default. Honored by remappr-firmware since #58.
            capsWordIdleMs: z.number().int().nonnegative().optional(),
            stickyReleaseDefaultMs: z.number().int().nonnegative().optional(),
            macroDefaultWaitMs: z.number().int().nonnegative().optional(),
            macroDefaultTapMs: z.number().int().nonnegative().optional(),
            matrixPollPeriodMs: z.number().int().nonnegative().optional(),
            // v4 tail (LAYER dlen >= 30, device JSON v2 F2/F4).
            mouseKeyStep: z.number().int().min(0).max(0xffff).optional(),
            scrollStep: z.number().int().min(0).max(0xffff).optional(),
        })
        .optional(),
    keyboard: z.object({
        id: z.string(),
        name: z.string(),
        keys: z.array(GeometrySchema).min(1),
        encoders: z.array(EncoderSchema).optional(),
        sliders: z.array(SliderSlotSchema).optional(),
        matrix: z
            .object({
                rows: z.number().int().positive(),
                cols: z.number().int().positive(),
                diodeDirection: z.enum(['row2col', 'col2row']).optional(),
                mode: z.enum(['matrix', 'direct']).optional(),
            })
            .optional()
            .describe(
                'Board matrix descriptor: dimensions + diode direction + scan mode.',
            ),
        controller: ControllerSchema.optional(),
        vial: VialSchema.optional(),
        hardware: HardwareSchema.optional(),
        pins: z
            .object({
                rows: z.array(z.string()),
                cols: z.array(z.string()),
            })
            .optional()
            .describe(
                'Friendly row/column GPIO labels (e.g. "GP4"), index-aligned to the transform.',
            ),
        firmware: z
            .array(z.string())
            .optional()
            .describe(
                'Raw builder firmware targets (qmk/via/vial/zmk/remappr); via/vial compile via QMK, remappr via the remappr-board shield.',
            ),
        lighting: LightingSchema.optional(),
        firmwareConfig: FirmwareConfigSchema.optional(),
        features: z
            .array(
                z.enum([
                    'wireless',
                    'liveEdit',
                    'battery',
                    'lighting',
                    'pointing',
                    'encoders',
                    'analog',
                    'display',
                ]),
            )
            .optional()
            .describe(
                'What the board does (feature cards); each firmware turns its own options on from these.',
            ),
        layouts: z.array(LayoutSchema).optional(),
        layoutOptions: z.array(LayoutOptionSchema).optional(),
        split: z
            .boolean()
            .optional()
            .describe('Two-piece / split keyboard (builder capability flag).'),
        parts: z.array(PartSchema).optional(),
    }),
    layers: z.array(LayerSchema).min(1),
    combos: z.array(ComboSchema).optional(),
    tapDances: z.array(TapDanceSchema).optional(),
    macros: z.array(MacroSchema).optional(),
    modMorphs: z.array(ModMorphSchema).optional(),
    holdTaps: z.array(HoldTapDefSchema).optional(),
    conditionalLayers: z.array(ConditionalLayerSchema).optional(),
    keyOverrides: z.array(KeyOverrideSchema).optional(),
    leaderSequences: z.array(LeaderSequenceSchema).optional(),
    actionBindings: z.array(ActionBindingSchema).optional(),
    autocorrect: AutocorrectSchema.optional(),
    altRepeat: z.array(AltRepeatPairSchema).optional(),
    host: z
        .object({
            unicode: z.enum(['off', 'linux', 'macos', 'windows', 'wincompose']).optional(),
        })
        .optional()
        .describe('What the device assumes about its host (TBL_LAYER v4 tail).'),
    // Whole-node config sections (v2) — validated + preserved, consumed later.
    node: NodeSchema.optional(),
    firmware: FirmwareSettingsSchema.optional(),
    board: BoardWithSidesSchema.optional(),
    communication: CommunicationSchema.optional(),
})

/* ── cross-reference + structural checks ───────────────────────────────── */

type SurfaceAction = z.infer<typeof ActionSchema>

export const KeymapSchema = BaseKeymapSchema.superRefine((km, ctx) => {
    const layerNames = new Set(km.layers.map((l) => l.name))
    const macroIds = new Set((km.macros ?? []).map((m) => m.id))
    const danceIds = new Set((km.tapDances ?? []).map((t) => t.id))
    const morphIds = new Set((km.modMorphs ?? []).map((m) => m.id))
    const holdTapIds = new Set((km.holdTaps ?? []).map((h) => h.id))
    const keyCount = km.keyboard.keys.length
    const encCount = km.keyboard.encoders?.length ?? 0
    const sliderCount = km.keyboard.sliders?.length ?? 0

    // Pattern check: no GoF pattern (-) — rejected — declarative cross-reference
    // checks appended to the existing superRefine; data validation, no abstraction.
    // hardware: the electrical transform must cover every key, its RC() indices
    // must fit the declared matrix size, and (for a matrix kscan) that size must
    // agree with the GPIO counts.
    const hw = km.keyboard.hardware
    if (hw?.transform) {
        const { rows, columns, map } = hw.transform
        if (map.length !== keyCount) {
            ctx.addIssue({
                code: 'custom',
                message: `matrix-transform map has ${map.length} entries but the board has ${keyCount} keys`,
                path: ['keyboard', 'hardware', 'transform', 'map'],
            })
        }
        map.forEach(([r, c], i) => {
            if (r >= rows || c >= columns) {
                ctx.addIssue({
                    code: 'custom',
                    message: `matrix-transform entry RC(${r},${c}) is out of range for ${rows}×${columns}`,
                    path: ['keyboard', 'hardware', 'transform', 'map', i],
                })
            }
        })
        if (hw.kscan?.type === 'matrix') {
            if (hw.kscan.rowGpios.length !== rows) {
                ctx.addIssue({
                    code: 'custom',
                    message: `matrix-transform declares ${rows} rows but kscan has ${hw.kscan.rowGpios.length} row GPIOs`,
                    path: ['keyboard', 'hardware', 'transform', 'rows'],
                })
            }
            if (hw.kscan.colGpios.length !== columns) {
                ctx.addIssue({
                    code: 'custom',
                    message: `matrix-transform declares ${columns} columns but kscan has ${hw.kscan.colGpios.length} column GPIOs`,
                    path: ['keyboard', 'hardware', 'transform', 'columns'],
                })
            }
        }
    }
    if (
        hw?.kscan?.type === 'direct' &&
        hw.kscan.inputGpios.length !== keyCount
    ) {
        ctx.addIssue({
            code: 'custom',
            message: `direct kscan has ${hw.kscan.inputGpios.length} input GPIOs but the board has ${keyCount} keys`,
            path: ['keyboard', 'hardware', 'kscan', 'inputGpios'],
        })
    }

    const layerRef = (name: string, path: (string | number)[]): void => {
        if (!layerNames.has(name)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown layer "${name}"`,
                path,
            })
        }
    }

    const checkAction = (b: SurfaceAction, p: (string | number)[]): void => {
        if (typeof b === 'string') return // bare key/combo — no refs to check
        if (b.type === 'tap_hold' && b.hold.type === 'layer') {
            layerRef(b.hold.layer, [...p, 'hold', 'layer'])
        }
        if (b.type === 'layer_tap') layerRef(b.layer, [...p, 'layer'])
        if (b.type === 'layer') layerRef(b.layer, [...p, 'layer'])
        if (b.type === 'macro' && !macroIds.has(b.ref)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown macro "${b.ref}"`,
                path: [...p, 'ref'],
            })
        }
        if (b.type === 'tap_dance' && !danceIds.has(b.ref)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown tap dance "${b.ref}"`,
                path: [...p, 'ref'],
            })
        }
        if (b.type === 'mod_morph' && !morphIds.has(b.ref)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown mod-morph "${b.ref}"`,
                path: [...p, 'ref'],
            })
        }
        if (b.type === 'hold_tap' && !holdTapIds.has(b.ref)) {
            ctx.addIssue({
                code: 'custom',
                message: `unknown hold-tap "${b.ref}"`,
                path: [...p, 'ref'],
            })
        }
        if (
            b.type === 'output' &&
            b.action !== 'bluetooth' &&
            b.action !== 'bluetooth_disconnect' &&
            b.profile !== undefined
        ) {
            ctx.addIssue({
                code: 'custom',
                message: `profile is only valid with action "bluetooth" or "bluetooth_disconnect"`,
                path: [...p, 'profile'],
            })
        }
        if (b.type === 'lighting') {
            // 'color' needs an HSB triple; 'set' needs a level (done here rather
            // than on the object schema, which must stay a plain discriminated
            // union member).
            if (
                b.action === 'color' &&
                (b.hue === undefined ||
                    b.saturation === undefined ||
                    b.brightness === undefined)
            ) {
                ctx.addIssue({
                    code: 'custom',
                    message:
                        'lighting action "color" requires hue, saturation and brightness',
                    path: [...p, 'action'],
                })
            }
            if (b.action === 'set' && b.level === undefined) {
                ctx.addIssue({
                    code: 'custom',
                    message: 'lighting action "set" requires a level',
                    path: [...p, 'action'],
                })
            }
        }
    }

    km.layers.forEach((layer, li) => {
        // A layer may UNDER-specify bindings: trailing transparents are dropped
        // on serialize and padded back on normalize, so fewer-than-keyCount is
        // valid (the gap is implicitly transparent). Only MORE than keyCount —
        // bindings with no key to land on — is an error.
        if (layer.bindings.length > keyCount) {
            ctx.addIssue({
                code: 'custom',
                message: `layer "${layer.name}" has ${layer.bindings.length} bindings but the board has only ${keyCount} keys`,
                path: ['layers', li, 'bindings'],
            })
        }
        if (layer.encoders && layer.encoders.length !== encCount) {
            ctx.addIssue({
                code: 'custom',
                message: `layer "${layer.name}" has ${layer.encoders.length} encoder bindings but the board has ${encCount} encoders`,
                path: ['layers', li, 'encoders'],
            })
        }
        if (layer.sliders && layer.sliders.length !== sliderCount) {
            ctx.addIssue({
                code: 'custom',
                message: `layer "${layer.name}" has ${layer.sliders.length} slider bindings but the board has ${sliderCount} sliders`,
                path: ['layers', li, 'sliders'],
            })
        }
        layer.sliders?.forEach((s, si) => {
            if (!s) return
            if (s.min !== undefined && s.max !== undefined && s.min > s.max) {
                ctx.addIssue({
                    code: 'custom',
                    message: `slider ${si} on layer "${layer.name}" has min ${s.min} > max ${s.max}`,
                    path: ['layers', li, 'sliders', si, 'min'],
                })
            }
            for (const slot of ['action', 'up', 'down'] as const) {
                const a = s[slot]
                if (a) checkAction(a, ['layers', li, 'sliders', si, slot])
            }
        })
        layer.bindings.forEach((b, bi) =>
            checkAction(b, ['layers', li, 'bindings', bi]),
        )
        layer.encoders?.forEach((e, ei) => {
            checkAction(e.cw, ['layers', li, 'encoders', ei, 'cw'])
            checkAction(e.ccw, ['layers', li, 'encoders', ei, 'ccw'])
            if (e.press)
                checkAction(e.press, ['layers', li, 'encoders', ei, 'press'])
        })
        Object.entries(layer.encoderBindings ?? {}).forEach(([k, e]) => {
            const ki = Number(k)
            if (!Number.isInteger(ki) || ki < 0 || ki >= keyCount) {
                ctx.addIssue({
                    code: 'custom',
                    message: `layer "${layer.name}" has an encoder binding for key ${k}, out of range 0..${keyCount - 1}`,
                    path: ['layers', li, 'encoderBindings', k],
                })
                return
            }
            checkAction(e.cw, ['layers', li, 'encoderBindings', k, 'cw'])
            checkAction(e.ccw, ['layers', li, 'encoderBindings', k, 'ccw'])
            if (e.press)
                checkAction(e.press, [
                    'layers',
                    li,
                    'encoderBindings',
                    k,
                    'press',
                ])
        })
        Object.entries(layer.sliderBindings ?? {}).forEach(([k, s]) => {
            const ki = Number(k)
            if (!Number.isInteger(ki) || ki < 0 || ki >= keyCount) {
                ctx.addIssue({
                    code: 'custom',
                    message: `layer "${layer.name}" has a slider binding for key ${k}, out of range 0..${keyCount - 1}`,
                    path: ['layers', li, 'sliderBindings', k],
                })
                return
            }
            if (s.min !== undefined && s.max !== undefined && s.min > s.max) {
                ctx.addIssue({
                    code: 'custom',
                    message: `slider binding for key ${k} has min ${s.min} > max ${s.max}`,
                    path: ['layers', li, 'sliderBindings', k, 'min'],
                })
            }
            for (const slot of ['action', 'up', 'down'] as const) {
                const a = s[slot]
                if (a) checkAction(a, ['layers', li, 'sliderBindings', k, slot])
            }
        })
    })
    ;(km.combos ?? []).forEach((combo, ci) => {
        combo.keys.forEach((k, ki) => {
            if (k >= keyCount) {
                ctx.addIssue({
                    code: 'custom',
                    message: `combo "${combo.name}" references key ${k}, out of range 0..${keyCount - 1}`,
                    path: ['combos', ci, 'keys', ki],
                })
            }
        })
        checkAction(combo.action, ['combos', ci, 'action'])
        ;(combo.layers ?? []).forEach((ln, lni) =>
            layerRef(ln, ['combos', ci, 'layers', lni]),
        )
    })
    ;(km.tapDances ?? []).forEach((td, ti) => {
        td.taps.forEach((t, tj) =>
            checkAction(t.action, ['tapDances', ti, 'taps', tj, 'action']),
        )
    })
    ;(km.modMorphs ?? []).forEach((mm, mi) => {
        mm.bindings.forEach((b, bi) =>
            checkAction(b, ['modMorphs', mi, 'bindings', bi]),
        )
    })
    ;(km.conditionalLayers ?? []).forEach((cl, ci) => {
        cl.ifLayers.forEach((ln, li) =>
            layerRef(ln, ['conditionalLayers', ci, 'ifLayers', li]),
        )
        layerRef(cl.thenLayer, ['conditionalLayers', ci, 'thenLayer'])
    })
    ;(km.keyOverrides ?? []).forEach((ko, ki) => {
        ;(ko.layers ?? []).forEach((ln, li) =>
            layerRef(ln, ['keyOverrides', ki, 'layers', li]),
        )
    })
    ;(km.leaderSequences ?? []).forEach((ls, li) =>
        checkAction(ls.action, ['leaderSequences', li, 'action']),
    )
    // Two entries for the same typo would collide in the trie, which the encoder
    // throws on — a field-level error naming the row is far more useful.
    const seenTypos = new Set<string>()
    ;(km.autocorrect?.entries ?? []).forEach((e, ei) => {
        const typo = e.typo.toLowerCase()
        if (seenTypos.has(typo)) {
            ctx.addIssue({
                code: 'custom',
                message: `duplicate autocorrect entry for typo "${typo}"`,
                path: ['autocorrect', 'entries', ei, 'typo'],
            })
        }
        seenTypos.add(typo)
    })
    // A usage in two pairs (or paired with itself) has no single opposite.
    const seenUsages = new Set<number>()
    ;(km.altRepeat ?? []).forEach((p, pi) => {
        if (p.a === p.b)
            ctx.addIssue({
                code: 'custom',
                message: 'an alternate-repeat pair needs two different keys',
                path: ['altRepeat', pi, 'b'],
            })
        for (const f of ['a', 'b'] as const) {
            if (seenUsages.has(p[f]) && !(f === 'b' && p.a === p.b))
                ctx.addIssue({
                    code: 'custom',
                    message: `key 0x${p[f].toString(16)} is already in another alternate-repeat pair`,
                    path: ['altRepeat', pi, f],
                })
            seenUsages.add(p[f])
        }
    })
})

/* ── types + helpers ───────────────────────────────────────────────────── */

export type SurfaceKeymap = z.infer<typeof KeymapSchema>
export type { SurfaceAction }

/** Surface action `type` names for the editor palette (bare keys map to key_press). */
export const ACTION_TYPES = [
    'key_press',
    ...ActionObjectSchema.options.map((o) => o.shape.type.value),
] as const

/**
 * Migrate a raw (pre-validation) object to the current v1 surface. A v2 document
 * (ergonomic, hand-authorable — see docs/json-config.md) is down-converted to
 * the identical v1 shape so normalize/compile stay byte-for-byte unchanged; a v1
 * document passes through untouched.
 */
export function migrate(raw: unknown): unknown {
    return dropRetiredFields(migrateToV1(fromDeviceJson(raw)))
}

/** Fields board-gen never read, taken out of the schema (json-config-coverage
 *  plan G14): an older file that has them still loads, without them. */
function dropRetiredFields(raw: unknown): unknown {
    const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
    const without = (o: Record<string, unknown>, key: string) => {
        const { [key]: _gone, ...rest } = o
        return rest
    }
    if (!obj(raw)) return raw
    const out = { ...raw }
    if (obj(out.board) && 'split' in out.board) out.board = without(out.board, 'split')
    const comm = out.communication
    if (obj(comm)) {
        const c = { ...comm }
        if (obj(c.wireless) && 'role' in c.wireless) c.wireless = without(c.wireless, 'role')
        if (obj(c.split) && 'main' in c.split) c.split = without(c.split, 'main')
        out.communication = c
    }
    return out
}

/** Parse + validate JSON source into a validated SURFACE doc. Throws on invalid. */
export function parseSurface(source: string): SurfaceKeymap {
    return KeymapSchema.parse(migrate(JSON.parse(source)))
}

/** Non-throwing variant — returns the SafeParse result for UI error surfacing. */
export function safeParseSurface(
    source: string,
): z.ZodSafeParseResult<SurfaceKeymap> {
    let raw: unknown
    try {
        raw = migrate(JSON.parse(source))
    } catch (e) {
        return {
            success: false,
            error: new z.ZodError([
                {
                    code: 'custom',
                    message: `JSON parse error: ${(e as Error).message}`,
                    path: [],
                    input: source,
                },
            ]),
        } as z.ZodSafeParseResult<SurfaceKeymap>
    }
    return KeymapSchema.safeParse(raw)
}
