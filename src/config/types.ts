// Pattern check: no GoF pattern (-) — rejected — canonical post-normalize data interfaces; plain discriminated unions, no abstraction.
//
// The CANONICAL config form. `normalizeKeymap` expands every surface shorthand
// (bare-string keys, mod_tap/layer_tap presets, "Ctrl+C" combo strings) into
// these explicit nodes, so lower/raise/compile never branch on surface sugar.
// Fields prefixed `_` are serialize hints (original spelling / preset) — never
// read by the compiler, only by denormalize on re-save.

import type { CanonicalKeyId } from '../catalog/types'
import type { Modifier } from './keycodes'

// Built-in targets are the string literals; `(string & {})` keeps their
// autocompletion while admitting external/third-party firmware targets that
// register their own compiler/adapter at runtime. See registerBuiltinFirmwares.
/** Built-in compile-target families — the single source of truth for the valid
 *  `meta.target` values, the firmware capability-matrix keys, and the allowed-
 *  target resolution. Add a family here and the zod enum + matrix coverage guard
 *  update with it. A board may still target a custom string (see `Target`). */
export const BUILTIN_TARGETS = ['zmk', 'qmk', 'keychron', 'remappr'] as const
export type BuiltinTarget = (typeof BUILTIN_TARGETS)[number]
export type Target = BuiltinTarget | (string & {})

export type Resolve = 'timeout' | 'prefer-hold' | 'prefer-tap'

/** ZMK hold-tap `flavor` (the devicetree string values). */
export type HoldTapFlavor =
    'hold-preferred' | 'balanced' | 'tap-preferred' | 'tap-unless-interrupted'

export type LightingTarget = 'underglow' | 'backlight' | 'per_key'

export type LightingAction =
    | 'toggle'
    | 'on'
    | 'off'
    | 'brightness_up'
    | 'brightness_down'
    | 'hue_up'
    | 'hue_down'
    | 'saturation_up'
    | 'saturation_down'
    | 'effect_next'
    | 'effect_previous'
    | 'speed_up'
    | 'speed_down'
    | 'cycle'
    // Value-carrying: 'color' sets an absolute HSB (underglow → RGB_COLOR_HSB);
    // 'set' sets an absolute brightness level (backlight → BL_SET).
    | 'color'
    | 'set'

export type OutputAction =
    | 'usb'
    | 'bluetooth'
    | 'bluetooth_clear'
    | 'bluetooth_next'
    | 'bluetooth_prev'
    | 'bluetooth_disconnect'
    | 'toggle'
    | 'none'

export type LayerMode = 'momentary' | 'toggle' | 'to' | 'sticky'

export type PowerAction = 'toggle' | 'on' | 'off'

export type MouseButton = 'left' | 'right' | 'middle' | 'mb4' | 'mb5'

export type Direction = 'up' | 'down' | 'left' | 'right'

/** Lock-action argument shared by gui_lock / secure / autocorrect (§5.2). */
export type LockAction = 'off' | 'on' | 'toggle'

/** Hardware-peripheral verb kind for the `peripheral` catch-all (§5.2-J). */
export type PeripheralKind =
    | 'encoder'
    | 'dipswitch'
    | 'haptic'
    | 'audio'
    | 'joystick'
    | 'midi'
    | 'steno'
    | 'sequencer'
    | 'wpm'
    | 'rawhid'

export interface CanonKeyPress {
    type: 'key_press'
    key: CanonicalKeyId
    mods?: Modifier[]
    /** Original key token, kept so serialize can preserve a canonical id / alias the user typed. */
    _keySrc?: string
}

export type CanonHoldTarget =
    { type: 'modifier'; modifier: Modifier } | { type: 'layer'; layer: string }

// pattern-check: skip — additive optional fields on an existing interface, no abstraction
export interface CanonTapHold {
    type: 'tap_hold'
    tap: CanonKeyPress
    hold: CanonHoldTarget
    tappingTermMs?: number
    quickTapMs?: number
    /** Require the keyboard idle this long before the hold can trigger (§28);
     *  0/absent = firmware default. Rides BEHAVIOR record r[12]. */
    requirePriorIdleMs?: number
    /** Retro-tap: emit the tap if the hold resolved but nothing was pressed
     *  during it. Rides the RETRO_TAP behavior flag. */
    retroTap?: boolean
    /** §28 positional hold-trigger: only interrupting keys at these physical
     *  positions count toward the hold decision. Rides TBL_POSHOLD — the
     *  decoder restores the list onto the inline tap-hold by behavior index. */
    holdTriggerKeyPositions?: number[]
    /** Trigger the hold on the interrupting key's *release* instead of its
     *  press. Needs firmware ≥ Phase 2 (REMAPPR_BHF_HOLD_TRIGGER_ON_RELEASE);
     *  until then the compiler warns and drops it (no wire bit yet). */
    holdTriggerOnRelease?: boolean
    resolve?: Resolve
    /** Interrupt flavor. When this or a timing is set, ZMK gets a dedicated
     *  generated hold-tap node instead of the global &mt/&lt. */
    flavor?: HoldTapFlavor
    /** How the user wrote it, so serialize can re-emit the preset form. */
    _preset?: 'mod_tap' | 'layer_tap'
}

/** Set by the Remappr blob decoder on an action whose 16-byte behavior record
 *  the canonical form cannot hold in full: a type or sub-code with no canonical
 *  form, a usage the catalog does not know, or a flag or field the form has no
 *  slot for. It is the record as hex; the Remappr compiler writes it back so a
 *  binding the user did not touch survives a save. Never authored by hand, and
 *  dropped by serialize (an edited binding is a new action without it). */
export interface CanonWireCarry {
    _wire?: string
}

export type CanonAction = (
    | CanonKeyPress
    | CanonTapHold
    | {
          type: 'layer'
          mode: LayerMode
          layer: string
          /** mode 'sticky': release the one-shot layer after this long, ms
           *  (0/absent = `defaults.stickyReleaseDefaultMs`). */
          releaseAfterMs?: number
      }
    | {
          type: 'sticky_key'
          key: CanonicalKeyId
          _keySrc?: string
          /** Release the one-shot after this long, ms (0/absent =
           *  `defaults.stickyReleaseDefaultMs`). */
          releaseAfterMs?: number
      }
    | { type: 'caps_word' }
    | { type: 'transparent' }
    | { type: 'none' }
    | { type: 'output'; action: OutputAction; profile?: number }
    | {
          type: 'lighting'
          target: LightingTarget
          action: LightingAction
          /** action 'color': absolute HSB (hue 0–360, saturation/brightness 0–100). */
          hue?: number
          saturation?: number
          brightness?: number
          /** action 'set': absolute brightness level 0–100. */
          level?: number
      }
    | { type: 'bootloader' }
    | { type: 'reset' }
    | { type: 'soft_off' }
    /** Show the battery's charge on the device's own lights / display. */
    | { type: 'battery_show' }
    /** Pair the two halves over their wireless peer link. */
    | { type: 'peer_pair' }
    /** Wipe the config, bonds and cluster settings, then reboot. */
    | { type: 'factory_reset' }
    | { type: 'studio_unlock' }
    | { type: 'grave_escape' }
    | { type: 'key_repeat' }
    | { type: 'key_toggle'; key: CanonicalKeyId; _keySrc?: string }
    | { type: 'ext_power'; action: PowerAction }
    | { type: 'mouse_key'; button: MouseButton }
    | { type: 'mouse_move'; direction: Direction }
    | { type: 'mouse_scroll'; direction: Direction }
    | { type: 'macro'; ref: string; param?: CanonicalKeyId; _paramSrc?: string }
    | { type: 'tap_dance'; ref: string }
    | { type: 'mod_morph'; ref: string }
    | { type: 'hold_tap'; ref: string; holdParam: string; tapParam: string }
    // §5.2 vocabulary (firmware behavior_type 20..36) — per-key actions.
    | {
          type: 'auto_shift'
          key: CanonicalKeyId
          mods: Modifier[]
          _keySrc?: string
          /** Hold this long to add the modifiers, ms (absent = the default
           *  tapping term). */
          timeoutMs?: number
          /** A re-press within this window taps (no shift), ms. */
          quickTapMs?: number
          /** Typing faster than this taps (no shift), ms. */
          requirePriorIdleMs?: number
      }
    | { type: 'alt_repeat' }
    | { type: 'layer_lock' }
    | { type: 'layer_mod'; layer: string; mods: Modifier[] }
    | {
          type: 'tap_toggle'
          layer: string
          /** Hold past this to make the layer momentary, ms (absent = the
           *  default tapping term). */
          tappingTermMs?: number
      }
    | { type: 'set_base_saved'; layer: string }
    | { type: 'auto_layer'; layer: string }
    | { type: 'gui_lock'; action: LockAction }
    | { type: 'secure'; action: LockAction }
    | { type: 'autocorrect'; action: LockAction }
    | { type: 'tune_tap_term'; ms: number }
    | { type: 'unicode'; codepoint: number }
    | { type: 'macro_record'; slot: number }
    | { type: 'macro_play'; slot: number }
    | { type: 'leader'; windowMs?: number }
    | { type: 'peripheral'; kind: PeripheralKind; code: number }
) &
    CanonWireCarry

export interface CanonGeometry {
    x: number
    y: number
    w: number
    h: number
    r: number
    rx?: number
    ry?: number
    /** Physical-layout variant id this key belongs to ("" / absent = common to
     *  all variants). Set by the builder; compilers ignore unknown variants. */
    variant?: string
    /** Cluster side this key is wired to (0 left, 1 right, 2+ for N members)
     *  on a board with `board.sides`; keys are grouped by side, ascending. */
    side?: number
    /** Per-key electrical matrix position `[row, col]` — the generalized field
     *  every firmware needs (QMK `matrix:[r,c]`, VIA/Vial KLE legend, ZMK
     *  `RC(r,c)`). Friendly + co-located authoring source; when present it is
     *  authoritative, else the compiler derives it from geometry (see
     *  `materializeMatrix`). Keyboard-specific — never default-stripped. */
    matrix?: [number, number]
    /** Optional per-key direct GPIO pin label (builder metadata, e.g. "GP29").
     *  Used for direct-pin kscan; kept separate from the matrix wiring so editing
     *  a label never corrupts the electrical transform. */
    pin?: string
    /** Input element this position represents: absent / "key" = a normal switch;
     *  "encoder" = a rotary encoder; "slider" = an analog slider; "button" = a
     *  round push button off the key grid. Builder metadata — compilers treat
     *  every entry as a key for now. */
    element?: 'encoder' | 'slider' | 'button'
    /** A slider with a motor (`element: "slider"` only). */
    motor?: CanonSliderMotor
    /** VIA/Vial layout-option tag `[group, choice]`: this key exists only when
     *  layout-option `group` is set to `choice`. Indexes into
     *  `keyboard.layoutOptions`; absent = present in every variant. Emitted as the
     *  KLE index-3 legend `"group,choice"`. */
    option?: [number, number]
}

/** A knob's turn slot. `key` = the knob key (`element: "encoder"`) it belongs
 *  to, whose binding is the press; absent = a knob with no keymap position. The
 *  slot index is the encoder index every firmware uses (see knobs.ts). */
export interface CanonEncoderSlot {
    x: number
    y: number
    key?: number
}

/** A slider's slot. `key` = the slider key (`element: "slider"`) it is;
 *  absent = a slider with no key of its own (a device's fader, a decoded blob).
 *  The slot index is the slider index every firmware uses (see sliders.ts). */
export type CanonSliderSlot = CanonEncoderSlot

export interface CanonEncoderBinding {
    cw: CanonAction
    ccw: CanonAction
    press?: CanonAction
}

/** What an analog slider does. A level (`volume`, `brightness` = the computer's
 *  screen, `backlight` / `rgb_brightness` / `rgb_hue` = the keyboard's own), the
 *  mouse wheel, or `keys`: `up` / `down` sent once per step. `custom` is the
 *  older single-`action` form, kept as written. See sliders.ts. */
export type SliderMap =
    | 'volume'
    | 'brightness'
    | 'backlight'
    | 'rgb_brightness'
    | 'rgb_hue'
    | 'mouse_wheel'
    | 'keys'
    | 'custom'

/** A slider's value-mapping: the ADC sweep mapped onto an output. `min`/`max`
 *  bound the output range (firmware defaults when absent); `action` is the
 *  output behavior for `map: "custom"`. Analog input has no first-class keymap
 *  behavior in ZMK/QMK, so compilers emit this as guided scaffolding, not full
 *  codegen — see emitSliderInputs (ZMK) / emitSliderStub (QMK). Remappr
 *  compiles it to TBL_SLIDER (compilers/remappr/slider.ts). */
export interface CanonSliderBinding {
    map: SliderMap
    min?: number
    max?: number
    /** Steps across the whole travel (a level's resolution, or how many
     *  `up` / `down` presses a full slide sends). */
    steps?: number
    /** `keys`: sent once per step sliding up / down. */
    up?: CanonAction
    down?: CanonAction
    action?: CanonAction
}

/** A motorized slider's motor: where it moves the cap, how the travel feels,
 *  and its pins (driver inputs + optional touch sense). */
export interface CanonSliderMotor {
    /** `level` = the level the slider sets (as it changes elsewhere), `layer` =
     *  each layer's saved spot, `app` = a value the app sends, `off`. */
    follow?: 'level' | 'layer' | 'app' | 'off'
    feel?: 'smooth' | 'notches' | 'spring'
    /** Touching the cap stops the motor. */
    touchStops?: boolean
    pins?: { in1?: string; in2?: string; touch?: string }
}

export interface CanonLayer {
    name: string
    description?: string
    bindings: CanonAction[]
    /** Turn bindings, index-aligned to `keyboard.encoders[]`. A slot linked to
     *  a knob key carries no press (the key's binding is the press). */
    encoders?: CanonEncoderBinding[]
    /** What each slider does on this layer, index-aligned to
     *  `keyboard.sliders[]`. `null` = as on the base layer (on the base layer:
     *  nothing set). */
    sliders?: (CanonSliderBinding | null)[]
    /** Per-key colors on this layer over `keyboard.lighting.perKey`, by key
     *  position (TBL_RGB per-layer map). */
    rgb?: Record<number, string>
}

export interface CanonCombo {
    name: string
    keys: number[]
    action: CanonAction
    timeoutMs?: number
    layers?: string[]
}

export interface CanonTapDanceStep {
    count: number
    action: CanonAction
}

export interface CanonTapDance {
    id: string
    description?: string
    tappingTermMs?: number
    taps: CanonTapDanceStep[]
    hold?: CanonHoldTarget
}

export type CanonMacroStep =
    | { type: 'tap'; key: CanonicalKeyId; _keySrc?: string }
    | { type: 'press'; key: CanonicalKeyId; _keySrc?: string }
    | { type: 'release'; key: CanonicalKeyId; _keySrc?: string }
    | { type: 'wait'; ms: number }
    | { type: 'text'; text: string }
    /** Forward a macro argument to the next behavior (&macro_param_<from>to<to>).
     *  Defaults to 1→1 (the one-param case). */
    | { type: 'param'; from?: 1 | 2; to?: 1 | 2 }
    /** Override how long tapped behaviors are held (&macro_tap_time). */
    | { type: 'tap_time'; ms: number }
    /** Block until the triggering key is released (&macro_pause_for_release). */
    | { type: 'pause_for_release' }
    /** Run another macro (by its `id`, like a `macro` action's `ref`) inline,
     *  then continue. Calls may nest but not loop. */
    | { type: 'call'; macro: string }

export interface CanonMacro {
    id: string
    description?: string
    /** Binding-cells: 0 = plain, 1 = one-param, 2 = two-param macro. */
    params?: 0 | 1 | 2
    steps: CanonMacroStep[]
    /** §17 write-only macro (a password, say): the device runs it but never
     *  returns its steps over the control protocol. Written as TBL_MACRO v2. */
    private?: boolean
    /** Set by the Remappr blob decoder on a private macro read off a device:
     *  its steps came back blanked, so `steps` is empty and the macro cannot be
     *  saved until its steps are entered again. Never authored by hand. */
    _redacted?: boolean
    /** Step count of a `_redacted` macro on the device: a guarded save writes
     *  that many blank steps and the device copies the hidden ones back. */
    _redactedSteps?: number
}

/** A custom `zmk,behavior-hold-tap`. `bindings` are the two inner behavior
 *  tokens (e.g. "&kp", "&mo") invoked for hold and tap; a `hold_tap` action
 *  reference passes the hold/tap params. */
export interface CanonHoldTapDef {
    id: string
    description?: string
    flavor?: HoldTapFlavor
    tappingTermMs?: number
    quickTapMs?: number
    requirePriorIdleMs?: number
    holdTriggerKeyPositions?: number[]
    holdTriggerOnRelease?: boolean
    holdWhileUndecided?: boolean
    retroTap?: boolean
    bindings: [string, string]
}

/** A `zmk,behavior-mod-morph`: `bindings[0]` normally, `bindings[1]` while any
 *  `mods` modifier is held. `keepMods` passes those modifiers through. */
/** One alternate-repeat pair: HID keyboard usages (1..255). `&altrepeat`
 *  after `a` sends `b`, and after `b` sends `a`. Each usage appears in at most
 *  one pair. */
export interface CanonAltRepeatPair {
    a: number
    b: number
}

export interface CanonModMorph {
    id: string
    description?: string
    mods: Modifier[]
    keepMods?: Modifier[]
    bindings: [CanonAction, CanonAction]
}

export interface ConfigMeta {
    name: string
    author?: string
    version?: string
    description?: string
    target: Target | null
    /** USB vendor id, hex string e.g. "0xFEED" (builder identity). */
    vendorId?: string
    /** USB product id, hex string e.g. "0x0001" (builder identity). */
    productId?: string
}

export interface ConfigDefaults {
    tappingTermMs?: number
    quickTapMs?: number
    comboTimeoutMs?: number
    /** Engine release debounce (LAYER table byte 6); 0/absent = firmware
     *  default. */
    releaseDebounceMs?: number
    /** Engine eager-press debounce (LAYER timing tail); 0/absent = keep the
     *  devicetree value. */
    pressDebounceMs?: number
    /** Matrix-scan press debounce (LAYER timing tail); 0/absent = keep the
     *  devicetree value. */
    matrixPressDebounceMs?: number
    /** Matrix-scan release debounce (LAYER timing tail); 0/absent = keep the
     *  devicetree value. */
    matrixReleaseDebounceMs?: number
    /** Caps-word auto-exit idle timeout (LAYER v3 tail); 0/absent = no idle
     *  auto-exit (firmware default). */
    capsWordIdleMs?: number
    /** Default sticky one-shot release-after lifetime (LAYER v3 tail); 0/absent
     *  = firmware default (persist until the next key). */
    stickyReleaseDefaultMs?: number
    /** Default macro inter-step wait (LAYER v3 tail); 0/absent = firmware
     *  default. */
    macroDefaultWaitMs?: number
    /** Default macro tap hold-time (LAYER v3 tail); 0/absent = firmware
     *  default. */
    macroDefaultTapMs?: number
    /** Matrix scan poll period (LAYER v3 tail); 0/absent = keep the devicetree
     *  value. */
    matrixPollPeriodMs?: number
    /** Pointer counts per tick a mouse-move key without its own speed moves
     *  (LAYER v4 tail); 0/absent = firmware default (8). */
    mouseKeyStep?: number
    /** Wheel steps per scroll-key tick (LAYER v4 tail); 0/absent = firmware
     *  default (1). */
    scrollStep?: number
}

/** What the device assumes about its host (device JSON v2 `host`). */
export interface ConfigHost {
    /** The unicode input method the device starts on (TBL_LAYER v4 tail). A
     *  mode set on the device (the unicode control verb) wins. */
    unicode?: 'off' | 'linux' | 'macos' | 'windows' | 'wincompose'
}

/** ZMK matrix `diode-direction`. */
export type DiodeDirection = 'row2col' | 'col2row'

/** A raw devicetree GPIO phandle+specifier, e.g.
 *  `"&gpio0 4 (GPIO_ACTIVE_HIGH | GPIO_PULL_DOWN)"`. Stored verbatim — remappr
 *  does not model SoC pin-mux; the builder UI composes these strings and the
 *  compiler emits them unchanged into the kscan node. */
export type GpioSpec = string

/** A `zmk,kscan-gpio-matrix` definition. */
export interface CanonMatrixKscan {
    type: 'matrix'
    diodeDirection: DiodeDirection
    rowGpios: GpioSpec[]
    colGpios: GpioSpec[]
    debouncePressMs?: number
    debounceReleaseMs?: number
}

/** A `zmk,kscan-gpio-direct` definition (one GPIO per key, no matrix). */
export interface CanonDirectKscan {
    type: 'direct'
    inputGpios: GpioSpec[]
    debouncePressMs?: number
    debounceReleaseMs?: number
}

export type CanonKscan = CanonMatrixKscan | CanonDirectKscan

/** The REAL electrical `zmk,matrix-transform`: one [row, col] per physical key,
 *  in physical-layout / keymap-binding order. When present it REPLACES the
 *  geometry-derived scaffold the compiler otherwise emits. */
export interface CanonMatrixTransform {
    rows: number
    columns: number
    /** [row, col] per key, in binding order. */
    map: [number, number][]
}

/** Board hardware definition (kscan wiring + electrical transform + target).
 *  Supplied by the Keyboard Builder; lets the ZMK compiler emit a flashable
 *  config instead of the geometry-derived scaffold + "NOT GENERATED" checklist.
 *  Everything is optional so a keymap-only config stays valid. */
// pattern-check: skip pure config DTO additions — data shapes, no behavior/abstraction
export interface ConfigHardware {
    /** @deprecated Use `keyboard.controller.board`. Moved there on load and
     *  never saved (`migrateBoardFields`). Zephyr board target (e.g. "nice_nano_v2"). */
    board?: string
    /** @deprecated Use `keyboard.controller.shield`. Moved there on load and
     *  never saved (`migrateBoardFields`). ZMK shield on a controller board. */
    shield?: string
    kscan?: CanonKscan
    transform?: CanonMatrixTransform
    /** Backlight PWM peripheral — drives the ZMK `zmk,backlight` node. */
    backlightPwm?: CanonBacklightPwm
    /** WS2812 underglow strip on an SPI peripheral — drives `zmk,underglow`. */
    ws2812?: CanonWs2812
    /** External-power control GPIO — drives the `zmk,ext-power` node. */
    extPowerCtrl?: CanonExtPowerCtrl
    /** Battery sense pin, for a controller that can't measure the battery
     *  itself (builder; no compiler emits it yet). */
    battery?: CanonBattery
    /** Emit the `&zephyr_udc0 studio_acm` CDC-ACM endpoint (Studio over USB). */
    studioAcm?: boolean
}

/** Backlight PWM hardware: which PWM instance/channel + pin + polarity. Emits a
 *  `pwm-leds` node + a `&pwm<n>` override + the `&pinctrl` psels for the LED pin. */
export interface CanonBacklightPwm {
    /** PWM controller phandle label, e.g. "pwm0" (no leading &). */
    instance: string
    /** PWM channel index, e.g. 0. */
    channel: number
    /** LED pin: friendly nRF label "P0.13" (parsed to NRF_PSEL) or a verbatim
     *  `NRF_PSEL(...)` / psels string emitted unchanged. */
    pin: string
    /** Active-low LED (anode to VDD) → PWM_POLARITY_INVERTED. */
    inverted?: boolean
    /** PWM period in ms (PWM_MSEC). Default 10. */
    periodMs?: number
}

/** WS2812 addressable RGB strip on an SPI peripheral. Emits a `&spi<n>` block
 *  with a `worldsemi,ws2812-spi` led_strip child + the `&pinctrl` MOSI psels. */
export interface CanonWs2812 {
    /** SPI controller phandle label, e.g. "spi3" (no leading &). */
    spi: string
    /** Data (MOSI) pin: friendly nRF label "P1.13" or verbatim psels string. */
    dataPin: string
    /** Number of LEDs in the chain. */
    chainLength: number
    /** Wire color order. Default "GRB". */
    colorOrder?: 'GRB' | 'RGB' | 'BGR' | 'RGBW' | 'GRBW'
    /** SPI bit clock in Hz. Default 4_000_000 (nRF); 5_000_000 for STM32. */
    spiMaxFrequency?: number
    /** STM32-only wiring. WS2812-over-SPI on STM32 needs the SPI controller's
     *  own pinctrl + GPDMA (a CPU/FIFO-fed transfer inserts inter-byte gaps that
     *  latch as a WS2812 reset → dark). These are board/SoC-specific (exact GPDMA
     *  request lines, pin AF nodes), so they are supplied raw rather than derived.
     *  Presence of this field selects the STM32 emit path. */
    stm32?: {
        /** pinctrl-0 phandles for the SPI node, e.g.
         *  ["&spi1_sck_pa5", "&spi1_miso_pa6", "&spi1_mosi_pa7"]. */
        pinctrl: string[]
        /** Optional raw `dmas` value (tx then rx), e.g.
         *  "<&gpdma1 0 7 (STM32_DMA_PERIPH_TX | STM32_DMA_PRIORITY_HIGH)>, <&gpdma1 1 6 (STM32_DMA_PERIPH_RX | STM32_DMA_PRIORITY_HIGH)>".
         *  Omit for the basic (CPU/FIFO) path; GPDMA is only needed for gapless
         *  color-correct output on latch-sensitive strips. */
        dmas?: string
        /** Drop a pre-existing `cs-gpios` (e.g. the Arduino SPI bus defines one;
         *  a WS2812 strip has no chip-select). */
        deleteCs?: boolean
    }
}

/** `zmk,ext-power-generic` control node — a GPIO that gates peripheral power. */
export interface CanonExtPowerCtrl {
    /** Control GPIO: friendly nRF label "P0.14" or verbatim `&gpio0 14` core. */
    controlGpio: string
    /** GPIO_ACTIVE_LOW vs GPIO_ACTIVE_HIGH. */
    activeLow?: boolean
    /** init-delay-ms (settle time after enable). Default 0. */
    initDelayMs?: number
}

/** Where the battery is measured: an analog pin behind a resistor divider
 *  (Vpin = Vcell × outputOhms / fullOhms). */
export interface CanonBattery {
    /** Sense pin: a friendly board label ("D21"), like the matrix pins. */
    pin: string
    /** The divider's lower leg (pin to ground), Ω. */
    outputOhms?: number
    /** The divider's whole path (cell to ground), Ω. */
    fullOhms?: number
}

/** Firmware-level feature config — the modeled toggles that derive `.conf` (ZMK
 *  Kconfig) / `config.h` + `rules.mk` (QMK family) flags, plus free-text overrides
 *  for anything unmodeled. **Tri-state booleans**: `undefined` = auto-derive from
 *  used behaviors + hardware; explicit `true`/`false` = user override. */
export interface CanonFirmwareConfig {
    /** CONFIG_ZMK_USB. Default on. */
    usb?: boolean
    /** CONFIG_ZMK_BLE. Default off (opt-in for wireless boards). */
    ble?: boolean
    /** CONFIG_ZMK_STUDIO. Default on. */
    studio?: boolean
    /** CONFIG_ZMK_STUDIO_LOCKING. Default on (emits explicit `=n` when off). */
    studioLocking?: boolean
    /** Studio-over-USB CDC block (SERIAL/USB_DEVICE_STACK/CDC_ACM/TRANSPORT_UART).
     *  Default follows `studio`. */
    studioUsbCdc?: boolean
    /** CONFIG_ZMK_PM_SOFT_OFF. Default = a `soft_off` behavior is used. */
    softOff?: boolean
    /** CONFIG_ZMK_EXT_POWER. Default = `ext_power` used or `hardware.extPowerCtrl` set. */
    extPower?: boolean
    /** CONFIG_ZMK_POINTING. Default = a mouse behavior is used. */
    pointing?: boolean
    /** CONFIG_ZMK_BACKLIGHT (+ CONFIG_PWM). Default = backlight used or `hardware.backlightPwm` set. */
    backlight?: boolean
    /** CONFIG_ZMK_RGB_UNDERGLOW. Default = underglow used or `hardware.ws2812` set. */
    underglow?: boolean
    /** CONFIG_ZMK_USB_LOGGING. Default off (commented hint). */
    usbLogging?: boolean
    /** CONFIG_ZMK_SLEEP. Default = the `battery` design feature. */
    sleep?: boolean
    /** CONFIG_EC11 (+ global-thread trigger). Default = the `encoders` design
     *  feature or an encoder on the board. */
    encoders?: boolean
    /** CONFIG_ZMK_DISPLAY. Default = a screen on the board ZMK drives. */
    display?: boolean
    /** QMK `keyboard.json` `features` overrides, by feature key (`mousekey`,
     *  `rgblight`, …); absent keys are auto-derived. */
    qmkFeatures?: Record<string, boolean>
    /** Extra Kconfig lines appended verbatim after the derived ZMK `.conf` block. */
    kconfig?: string
    /** Extra `#define` lines appended to the QMK keymap `config.h`. */
    configH?: string
    /** Extra make assignments appended to the QMK `rules.mk`. */
    rulesMk?: string
}

/** RGB underglow board-level config (builder metadata; export-only for now). */
export interface CanonUnderglow {
    /** Effect name. Remappr: off, solid, breathing, rainbow, cycle, gradient
     *  (TBL_LIGHTING); other firmwares read their own names. */
    effect?: string
    /** Hue 0–360. */
    hue?: number
    /** Saturation 0–100 (default 100). */
    sat?: number
    /** Brightness 0–100 (default 100). */
    brightness?: number
    /** Effect speed 0–100 (default 50). */
    speed?: number
}

/** Backlight boot state: the underglow fields, plus the older `breathing`
 *  flag (= effect "breathing"). */
export interface CanonBacklight extends CanonUnderglow {
    breathing?: boolean
}

/** Board lighting metadata supplied by the builder. Compilers emit lighting
 *  *actions*; this board-level config is additive (export-only) for now. */
export interface CanonLighting {
    underglow?: CanonUnderglow
    backlight?: CanonBacklight
    /** Per-key RGB colors decoded from TBL_RGB (id 7): physical position →
     *  "#rrggbb" (black/off omitted). Decode-only until Phase 4c wires the emit
     *  path; a per-layer table collapses to layer 0 with a diagnostic. */
    perKey?: Record<number, string>
}

/** A design feature: what the board does, independent of any firmware. */
export type DesignFeature =
    | 'wireless'
    | 'liveEdit'
    | 'battery'
    | 'lighting'
    | 'pointing'
    | 'encoders'
    | 'analog'
    | 'display'

/** How a screen is connected. */
export type DisplayBus = 'i2c' | 'spi' | 'uart'

/** A screen: its controller chip, bus and size (see config/displays.ts). */
export interface CanonDisplay {
    /** The module tile it was set from; absent = set by hand. */
    module?: string
    chip: string
    bus: DisplayBus
    width: number
    height: number
    /** I²C address. */
    address?: number
    /** Clockwise turn of the picture, degrees. */
    rotation?: 0 | 90 | 180 | 270
}

/** A part on the board that is not a keymap position. Keys, knobs, sliders
 *  and buttons are positions (keys with an `element`); these are not. */
export type PartKind = 'display' | 'stick' | 'hat' | 'trigger'

/** A part placed on the board, in key units like the keys. */
export interface CanonPart {
    id: string
    kind: PartKind
    name: string
    x: number
    y: number
    w: number
    h: number
    /** Clockwise turn about its own centre, degrees. */
    r?: number
    variant?: string
    /** Its pins by what they are for ("cs", "x"…), friendly labels. */
    pins?: Record<string, string>
    display?: CanonDisplay
    /** A screen drawn at a size of the designer's choosing (bezel, custom
     *  panel); otherwise its size follows the module and stays put. */
    ownSize?: boolean
}

/** A named physical-layout variant (keys tag into it via `CanonGeometry.variant`). */
export interface CanonLayout {
    id: string
    name: string
}

/** A VIA/Vial layout option (one selectable variation of the physical layout).
 *  `label` names the option; `choices` (≥2) makes it a multi-choice dropdown
 *  (else it is a boolean toggle). Keys reference it by index via
 *  `CanonGeometry.option [group, choice]`. */
export interface CanonLayoutOption {
    label: string
    choices?: string[]
}

/** Friendly per-row / per-column GPIO pin labels shown in the builder (e.g.
 *  "GP4"). Builder metadata, kept separate from `hardware.kscan` (the real
 *  devicetree GpioSpec wiring) so editing a label here never corrupts ZMK
 *  export; compilers map these to their firmware's pin syntax. `rows`/`cols`
 *  are index-aligned to the electrical transform's rows/columns. */
export interface ConfigPins {
    rows: string[]
    cols: string[]
}

/** Board-level matrix descriptor: dimensions + diode direction + scan mode.
 *  The friendly summary of the wiring (the per-key `[row,col]` lives on each
 *  key). `mode` picks matrix (row/col GPIOs) vs direct (one GPIO per key). */
export interface CanonKeyboardMatrix {
    rows: number
    cols: number
    diodeDirection?: DiodeDirection
    mode?: 'matrix' | 'direct'
}

/** Controller / MCU identity for a flashable build. ZMK uses `board` (a Zephyr
 *  board, e.g. "nice_nano_v2") + optional `shield`; QMK uses `processor` +
 *  `bootloader` (+ a `board` support file), or the `developmentBoard` shortcut
 *  (e.g. "promicro", "blackpill_f401") which sets all three, plus `deviceVersion`
 *  (USB bcdDevice, e.g. "1.0.0"). All optional so a keymap-only config stays
 *  valid. Supersedes `hardware.board` / `hardware.shield` (kept for back-compat). */
export interface CanonController {
    /** ZMK Zephyr board, or QMK `board` support-file name. */
    board?: string
    /** ZMK shield, when the keymap is a shield on a controller board. */
    shield?: string
    /** QMK MCU family, e.g. "atmega32u4", "STM32F103", "RP2040". */
    processor?: string
    /** QMK bootloader, e.g. "atmel-dfu", "rp2040", "uf2boot". */
    bootloader?: string
    /** QMK `development_board` shortcut (sets processor+bootloader+board),
     *  e.g. "promicro", "blackpill_f401". */
    developmentBoard?: string
    /** USB device version (bcdDevice), e.g. "0.0.1" / "1.0.0". */
    deviceVersion?: string
}

/** Vial security identity. Vial firmware refuses to expose its keymap to the GUI
 *  until unlocked; the `uid` ties a flashed board to its definition, and holding
 *  the `unlockKeys` (matrix positions) performs the unlock. Emitted to the vial
 *  keymap's `config.h` (VIAL_KEYBOARD_UID + VIAL_UNLOCK_COMBO_ROWS/COLS). All
 *  optional so a keymap-only config stays valid; `insecure` skips the lock. */
export interface CanonVial {
    /** 8-byte keyboard UID, e.g. [0xFE, 0x06, …] (each 0–255). */
    uid?: number[]
    /** Matrix positions [row, col] of the unlock combo (held together to unlock). */
    unlockKeys?: [number, number][]
    /** Build with `VIAL_INSECURE` — no unlock required (dev/testing only). */
    insecure?: boolean
}

export interface ConfigKeyboard {
    id: string
    name: string
    keys: CanonGeometry[]
    encoders?: CanonEncoderSlot[]
    /** Slider slots (see sliders.ts): the slot index is the slider index every
     *  firmware uses; `key` = the slider key (`element: "slider"`) it is. */
    sliders?: CanonSliderSlot[]
    /** Board-level matrix descriptor (dims + diode + scan mode). */
    matrix?: CanonKeyboardMatrix
    /** Controller / MCU identity (board/shield/processor/bootloader/…). */
    controller?: CanonController
    /** Vial security identity (UID + unlock combo); emitted to vial config.h. */
    vial?: CanonVial
    hardware?: ConfigHardware
    /** Friendly row/column GPIO labels (builder metadata). */
    pins?: ConfigPins
    /** Raw multi-select firmware targets from the builder (qmk/via/vial/zmk).
     *  Looser than `meta.target`; via/vial compile through the QMK family. */
    firmware?: string[]
    /** Board-level lighting config (builder). */
    lighting?: CanonLighting
    /** Firmware-level feature config — modeled .conf/config.h toggles + overrides. */
    firmwareConfig?: CanonFirmwareConfig
    /** What the board does, picked as feature cards (new-design step 3).
     *  Each firmware's switch table turns its own options on from these;
     *  absent = not picked (switches derive from the keymap only). */
    features?: DesignFeature[]
    /** Physical-layout variants (builder); keys tag in via `variant`. */
    layouts?: CanonLayout[]
    /** VIA/Vial layout options; keys tag in via `option [group, choice]`. The
     *  index in this array is the option's `group` number. */
    layoutOptions?: CanonLayoutOption[]
    /** Two-piece / split keyboard (builder capability flag; export metadata). */
    split?: boolean
    /** Parts on the board that are not keymap positions: screens, sticks… */
    parts?: CanonPart[]
}

/** Auto-activate `thenLayer` while every layer in `ifLayers` is active. */
export interface CanonConditionalLayer {
    ifLayers: string[]
    thenLayer: string
}

// pattern-check: skip — pure authoring DTOs mirroring the firmware key_override /
// leader_seq wire structs; data shapes with no behavior or abstraction.
/** A key override (§43.5; QMK key_overrides): while `trigger` is held with every
 *  modifier in `triggerMods` and none in `negativeMods`, and an enabled layer is
 *  active, the keyboard emits `replacement` + `replacementMods` instead of the
 *  trigger, masking `suppressedMods` from the report. `replacement` absent = emit
 *  nothing (pure mod-suppression / mod-swap). `layers` absent/empty = any layer. */
export interface CanonKeyOverride {
    trigger: CanonicalKeyId
    triggerMods: Modifier[]
    negativeMods?: Modifier[]
    suppressedMods?: Modifier[]
    replacement?: CanonicalKeyId
    replacementMods?: Modifier[]
    layers?: string[]
}

/** A leader sequence (§43.5; QMK/ZMK leader key): after a `leader` key opens
 *  capture, this exact `sequence` of key usages fires `action`. 1..5 keys. */
export interface CanonLeaderSequence {
    sequence: CanonicalKeyId[]
    action: CanonAction
}

// pattern-check: skip — pure data DTO mirroring the firmware action.h semantic-action
// record (kind + code/arg packing); discriminated union, no behavior/abstraction.
/** A semantic action (§F, TBL_ACTION_BINDING) — what a key POSITION emits at the
 *  personality-OUTPUT layer, resolved by the firmware personality adapter,
 *  independent of the behavior engine. A faithful typed view of the firmware's
 *  8-byte `struct remappr_action` {kind, code, arg0, arg1}: fields are the RAW
 *  wire values (HID usages, REMAPPR_MOD_* masks, enum ordinals), NOT the friendly
 *  keymap layer — this is the low-level output namespace. Kinds mirror
 *  `enum remappr_action_kind`. */
export type CanonSemanticAction =
    | { kind: 'none' }
    /** HID keyboard: `usage` 0x04..0xA7 (REMAPPR_KBD_USAGE_MAX; 0x78 and up
     *  only on firmware that sets the GET_LIMITS KBD_EXT bit) or a modifier
     *  0xE0..0xE7; `mods` = extra REMAPPR_MOD_* mask asserted with it. */
    | { kind: 'keyboard'; usage: number; mods?: number }
    /** HID consumer/media, page 0x0C, 16-bit `usage` (0 = release). */
    | { kind: 'consumer'; usage: number }
    /** Pointer: `op` = enum remappr_mouse_op; `code` = button (KEY) or dir
     *  (MOVE/SCROLL); `magnitude` = motion-rate hint (0/omitted = device default). */
    | { kind: 'pointer'; op: number; code?: number; magnitude?: number }
    /** Device system verb: `action` = enum remappr_system_action. */
    | { kind: 'system'; action: number }
    /** Connectivity route: `action` = enum remappr_output_action; `profile` = BLE
     *  profile (omitted = REMAPPR_OUTPUT_NO_PROFILE / 0xFF). */
    | { kind: 'output'; action: number; profile?: number }
    /** Lighting verb (lossless mirror of struct remappr_lighting_event). */
    | {
          kind: 'lighting'
          action: number
          target: number
          hue?: number
          sat?: number
          val?: number
      }
    /** The device's own setting: `action` = enum remappr_device_action (DPI
     *  stages, sniper); `value` = the DPI for DPI_SET / SNIPER. */
    | { kind: 'device'; action: number; value?: number }
    /** Gamepad button 1..32. */
    | { kind: 'gamepadButton'; button: number }
    /** Hat direction, 0 up and clockwise to 7. */
    | { kind: 'gamepadHat'; dir: number }
    /** Report axis 0..5 (X Y Z Rx Ry Rz) held at `value`. */
    | { kind: 'gamepadAxis'; axis: number; value: number }

/** One semantic action bound to a physical key POSITION (§F, TBL_ACTION_BINDING).
 *  A flat position-space with no layer dimension — matches the wire. ADDITIVE:
 *  sits alongside the layer bindings; the firmware decodes it and the personality
 *  output adapter resolves + routes it. */
export interface CanonActionBinding {
    position: number
    action: CanonSemanticAction
}

// pattern-check: skip — plain data interfaces for new open config sections, no abstraction
/** A known Zephyr board id, or a custom board on any Zephyr-supported SoC.
 *  The one board target for remappr; `keyboard.controller.board` is for the
 *  ZMK and QMK compilers. A custom board builds for `target`, else `name`. */
export type ConfigBoardController =
    | string
    | { custom: true; soc: string; name: string; target?: string }

/** Build-time board definition (v2) — consumed by the DT/Kconfig generator, never
 *  in the blob. Open shape: extra builder fields are preserved verbatim. */
/** A rotary encoder's HARDWARE wiring for the board generator: the two quadrature
 *  phase GPIOs (a friendly board label or a verbatim `&gpioN pin FLAGS` spec), the
 *  detent resolution, and the Zephyr relative axis the `gpio-qdec` driver emits.
 *  Emitted as a stock `gpio-qdec` node; what a turn does is `layers[].encoders`. */
/** The half a side-gated part is on. */
export type PartSide = 'left' | 'right'

export interface BoardEncoder {
    /** Phase-A GPIO (friendly label or verbatim `&`-spec). */
    a: string
    /** Phase-B GPIO (friendly label or verbatim `&`-spec). */
    b: string
    /** Quadrature steps per detent period. Default 4. */
    steps?: number
    /** Zephyr relative axis code the qdec emits, e.g. "INPUT_REL_WHEEL" (default). */
    axis?: string
    /** Phase sample period while turning, us. Default 2000. */
    sampleTimeUs?: number
    /** No step this long ends active sampling, ms. Default 200. */
    idleTimeoutMs?: number
    /** Idle poll period, us; 0 = pin interrupts. Default 5000. */
    idlePollTimeUs?: number
    /** A same-image split's side this part is on (§5.2): the other half
     *  leaves it off. */
    side?: PartSide
}

// pattern-check: skip plain data interfaces for the input board fields
/** An off-matrix button: a keyboard.keys entry after every matrix key. */
export interface BoardButton {
    key: number
    pin: string
    /** INPUT_KEY_* / INPUT_BTN_* code; default INPUT_KEY_F13 onward. */
    code?: string
}

export interface BoardHaptic {
    pwm: string
    channel: number
    /** PWM period, ns. */
    periodNs: number
    inverted?: boolean
    pinctrl?: string[]
}

export interface BoardLedZone {
    target: 'underglow' | 'backlight' | 'per-key' | 'indicator'
    offset: number
    length: number
}

/** A panel node the shield declares on its bus. */
export interface BoardPanel {
    part: string
    bus: string
    reg: number
    width: number
    height: number
    busHz?: number
    /** Driver properties by devicetree name. */
    props?: Record<string, number | number[] | boolean | string>
}

export interface BoardDisplay {
    /** A board panel's label, or a panel to declare. */
    panel: string | BoardPanel
    /** Part defaults by registry name. */
    defaults?: Record<string, ConfigSensorValue>
}

/** An analog slider on an ADC channel. */
export interface BoardSlider {
    adc: BoardAdcChannel
    function?: 'rgb-brightness'
    deadband?: number
    pollMs?: number
    /** A same-image split's side this part is on (§5.2): the other half
     *  leaves it off. */
    side?: PartSide
}

export interface BoardAnalogAxes {
    pollMs?: number
    axes: {
        adc: BoardAdcChannel
        axis: 'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz'
        inMin: number
        inMax: number
        deadzone?: number
        invert?: boolean
    }[]
}

export interface BoardInputLayout {
    form?: 'keyboard' | 'macropad' | 'mouse' | 'gamepad' | 'flightstick'
    controls: {
        class: 'key' | 'button' | 'encoder' | 'wheel' | 'sensor' | 'stick' | 'trigger' | 'hat' | 'axis' | 'slider' | 'display'
        shape?: string
        x: number
        y: number
        w: number
        h: number
        r?: number
        position?: number
        label?: string
    }[]
}

export interface ConfigBoard {
    controller?: ConfigBoardController
    matrix?: {
        diode?: DiodeDirection
        rows?: string[]
        cols?: string[]
        pollMs?: number
        /** Scan period while asleep, ms. */
        sleepPollMs?: number
        /** Strobe settle time, us. */
        settleUs?: number
        debouncePressMode?: 'eager' | 'defer'
        debouncePressMs?: number
        debounceReleaseMs?: number
    }
    /** The settings backend. The one storage field: `firmware.remappr.storage`
     *  is moved here on load and never saved (`migrateBoardFields`). */
    storage?: 'zms' | 'nvs'
    /** Layer capacity (`max-layers`): layers the app may fill without a
     *  reflash. Default: the authored layers, at least 4. */
    maxLayers?: number
    /** Rotary encoder hardware for the board generator (opt-in; emits gpio-qdec). */
    encoders?: BoardEncoder[]
    /** A motion sensor on SPI (opt-in; emits its node with the product's
     *  sensor defaults from node.sensor). */
    sensor?: BoardSensor
    /** The battery and where its charge is read (remappr,battery). */
    battery?: BoardBattery
    /** Status LEDs and what each shows (remappr,status-led). */
    statusLeds?: BoardStatusLed[]
    /** Power-off choices the chip leaves open (remappr,power-off). */
    powerOff?: BoardPowerOff
    /** Node-bus ports (remappr,node-bus-port), one per inter-node UART. */
    nodeBus?: BoardNodeBusPort[]
    /** A same-image split's link (remappr,cluster-port, direction auto):
     *  at most one, and no node-bus port beside it. */
    clusterPorts?: (BoardClusterPort | BoardBlePeerPort)[]
    /** The side a half with no side takes when USB is its host link (§5.2,
     *  the USB-half rule); the firmware's default is left. */
    usbSide?: 'left' | 'right'
    /** A split board's halves (§3.6): each side's own board fields over the
     *  shared ones above. Board-gen emits one shield per side. */
    sides?: BoardSide[]
    /** The radio chip on SPI (remappr,spi-link). */
    radioLink?: BoardRadioLink
    /** 2.4 GHz radio facts (remappr,radio-config). */
    radio?: {
        channelSeed?: number[]
        /** REMAPPR_ESB_TX_POWER_DBM. */
        txPowerDbm?: number
        /** REMAPPR_RADIO_AUTOPAIR. */
        autoPair?: boolean
        /** A mouse: REMAPPR_MOUSE_RADIO_RATE_CAP_HZ. */
        rateCapHz?: number
        /** A dongle: REMAPPR_DONGLE_HID_GAMEPAD. */
        gamepad?: boolean
    }
    /** Bluetooth host link: GAP appearance, host profile slots. */
    ble?: { appearance?: 'hid' | 'keyboard' | 'mouse' | 'joystick' | 'gamepad' | number; hosts?: number }
    /** Off-matrix buttons on their own pins (remappr,extra-input). */
    buttons?: BoardButton[]
    /** Analog sliders (remappr,slider). */
    sliders?: BoardSlider[]
    /** A joystick's analog axes (Zephyr analog-axis). */
    analogAxes?: BoardAnalogAxes
    /** Where a mouse's or joystick's inputs sit (remappr,input-layout). */
    inputLayout?: BoardInputLayout
    /** A haptic actuator on PWM (remappr,haptic). */
    haptic?: BoardHaptic
    /** LED strip slices per lighting role (remappr,led-zone). */
    ledZones?: BoardLedZone[]
    /** Display parts (remappr,display). */
    displays?: BoardDisplay[]
    /** The board's own pin labels: label → phandle and pin ("&gpio0 4",
     *  "&arduino_header 10"), looked up before the built-in tables. */
    pinMap?: Record<string, string>
    /** Pins the board already uses for a bus it owns (console or node-bus
     *  UART, a coprocessor SPI); the generator refuses any other use of one. */
    reservedPins?: { pin: string; use: string }[]
    /** Firmware update (compilers/remappr/boardUpdate.ts): the bootloader by
     *  catalog name, or "none" (default: the controller's); MCUboot in front
     *  of the app (default: the firmware's, off in front of a bootloader that
     *  must stay first); MCUboot's own update mode (default "none"); and the
     *  memory map, an overlay file in the bundle (default: the board's). */
    update?: {
        bootloader?: string
        mcuboot?: boolean
        mcubootDfu?: 'none' | 'usb'
        flashmap?: string
        /** Retained-RAM node label the app writes the entry marker to
         *  (default: the controller's `update.retainedEntry`). */
        retainedEntry?: string
        /** A pin tied to the reset line that enters the bootloader
         *  (default: the controller's `update.entryResetPin`). */
        entryResetPin?: string
        /** What a new image waits for before it keeps itself (default: the
         *  controller's `update.confirmChecks`; a config's TBL_UPDATE wins). */
        confirmChecks?: ('usb' | 'app')[]
        /** Safe mode after a crash loop: REMAPPR_SAFE_MODE_THRESHOLD / _MARK_GOOD_MS. */
        safeMode?: { threshold?: number; markGoodMs?: number }
    }
    /** Node label of the button held at power-on for safe mode (the
     *  `safe-boot` alias); false for none. Default: the controller's. */
    safeBoot?: string | false
    /** Node label of the watchdog the image turns on; false for none.
     *  Default: the controller's. */
    watchdog?: string | false
    /** USB device facts: the speed it enumerates at (default: the
     *  controller's) and, when written, the HID interfaces the image keeps
     *  (the rest are turned off). */
    usb?: {
        /** USB vendor / product id the board maker owns, hex ("0x1234").
         *  Default: the firmware's development ids. */
        vendorId?: string
        productId?: string
        /** MCUboot's USB DFU product id under vendorId (default 0x0005). */
        dfuProductId?: string
        /** USB manufacturer string. */
        manufacturer?: string
        /** USB product string; a BLE device advertises it as its name. */
        product?: string
        /** REMAPPR_USBD_MAX_POWER, in mA. */
        maxPowerMa?: number
        maximumSpeed?: 'full' | 'high'
        interfaces?: (string | { name: string; enabled?: boolean; in?: number; out?: number })[]
    }
    /** Controller-reserved pins this board uses anyway (hardware linter). */
    allowReservedPins?: string[]
    /** The product's hardware id, `<maker>/<device>[@rev]` (boards plan step
     *  11): each image is `<maker>/<device>/<image>[@rev]` in build.json. */
    hwId?: string
}

/** How a device talks to other devices (boards plan §4.2, §5 item 8). */
export interface ConfigCommunication {
    /** The wired node bus: main hosts followers, a follower forwards to its main. */
    nodeBus?: {
        role: 'main' | 'follower'
        /** `usart` runs on a plain UART where the SoC has no USART. */
        transport: 'usart' | 'uart' | 'esb' | 'ble' | 'i2c' | 'spi'
        /** The peripheral's node label ("usart2", "uart0"). */
        bus?: string
        /** This node's static node-bus id (the main is 0). */
        nodeId?: number
        /** When the main is lost: none, degrade (followers go standalone),
         *  election (scored, authenticated election of a new main). */
        failover?: 'none' | 'degrade' | 'election'
        /** With failover election: REMAPPR_NODE_BUS_MAIN_PRIORITY. */
        priority?: number
    }
    /** 2.4 GHz / Bluetooth, on the SoC or on a coprocessor radio MCU. */
    wireless?: {
        protocols?: ('esb' | 'ble')[]
        /** A companion radio MCU on this board, on SPI: a second image. */
        coproc?: {
            /** Catalog controller id or Zephyr target of the radio MCU. */
            controller: string
            /** SPI node label on this board ("spi1"). */
            bus: string
            cs: string
            /** The radio MCU's DATA_READY line. */
            irq: string
            reset?: string
        }
    }
    /** A split board's halves link. */
    split?: { link: 'esb' | 'usart' | 'uart' | 'ble' | 'i2c' | 'spi' }
}

/** A motion sensor on SPI for the board generator. Pins are friendly labels
 *  or verbatim `&`-specs, like the encoders'. */
export interface BoardSensor {
    /** The sensor's devicetree compatible, e.g. "pixart,paw3395". */
    part: string
    /** Node label of the SPI bus it sits on, e.g. "arduino_spi". */
    bus: string
    /** Chip select, written as the bus's cs-gpios; omit when the bus already
     *  lists it first. */
    cs?: string
    /** MOTION (interrupt) pin. */
    motion: string
    /** NRESET pin, when wired. */
    reset?: string
    /** SPI clock, Hz (default 8000000). */
    spiMaxHz?: number
    /** The pointer (remappr,mouse): native resolution and the DPI range. */
    cpi?: { native: number; min?: number; max?: number; step?: number }
    /** A same-image split's side this part is on (§5.2): the other half
     *  leaves it off. */
    side?: PartSide
}

/** A devicetree macro token (`ADC_GAIN_1_6`) or a number. */
export type DtToken = string | number

/** One ADC channel. `setup` is the channel node the generator writes on the
 *  ADC; leave it out when the board configures the channel itself. */
export interface BoardAdcChannel {
    /** Node label of the ADC ("adc", "adc1"). */
    adc: string
    channel: number
    setup?: {
        /** ADC_GAIN_* name. */
        gain: string
        /** ADC_REF_* name. */
        reference: string
        /** Default ADC_ACQ_TIME_DEFAULT. */
        acquisitionTime?: DtToken
        /** The analog input (`NRF_SAADC_AIN4`); required on nRF. */
        inputPositive?: DtToken
        /** zephyr,resolution in bits; the channel setup fails without it. */
        resolution: number
        oversampling?: number
    }
}

/** The battery: an ADC channel behind a divider, or a fuel gauge. */
export interface BoardBattery {
    adc?: BoardAdcChannel
    /** Vadc = Vcell * outputOhms / fullOhms. */
    divider?: { outputOhms: number; fullOhms: number }
    /** Node label of a fuel gauge or PMIC the board defines. */
    fuelGauge?: string
    /** Charger status pin, active while charging. */
    charging?: string
    /** The status pin is high while charging (default: low, pulled up). */
    chargingActiveHigh?: boolean
    /** [millivolts, percent] by strictly descending voltage. */
    ocvCurve?: [number, number][]
}

export type StatusLedFunction =
    | 'link'
    | 'pairing'
    | 'bonded'
    | 'heartbeat'
    | 'activity'
    | 'battery'

/** A status LED: a pin the generator declares an LED on, or an LED the
 *  board already has (`led`). */
export interface BoardStatusLed {
    function: StatusLedFunction
    pin?: string
    /** With `pin`: lit when the pin is low. */
    activeLow?: boolean
    /** Node label of a board LED ("led0"). */
    led?: string
    blinkMs?: number
    flashMs?: number
}

export interface BoardPowerOff {
    /** Power off even when only some inputs can wake the device. */
    partialWake?: boolean
    /** Input pins that take their wake-up line first. */
    wakeFirst?: string[]
}

// pattern-check: skip plain data interfaces for the node-bus and radio board fields
/** One node-bus port on a UART. */
/** One member of a split board: the board fields that differ on this side
 *  (controller, matrix pins, parts, node-bus ports). */
export interface BoardSide extends ConfigBoard {
    /** 0 left, 1 right, 2+ for an N-member cluster; matches the keys' `side`. */
    side: number
    /** A side does not nest sides. (Not `Omit`: over the index signature it
     *  would drop every named field.) */
    sides?: never
}

export interface BoardNodeBusPort {
    /** Node label of the UART ("usart2"). */
    uart: string
    /** upstream faces the main; default downstream. */
    direction?: 'downstream' | 'upstream'
    /** Presence-detect pin. */
    detect?: string
    /** The detect pin is low while a node is plugged in (default high). */
    detectActiveLow?: boolean
    /** Side strap pin, fixed by the PCB (§5.2): asserted = right. */
    sideStrap?: string
    /** The strap reads low on the right half (default high). */
    sideStrapActiveLow?: boolean
    label?: string
    currentSpeed?: number
    /** The UART's pinctrl phandles. */
    pinctrl?: string[]
    /** Raw `<...>, <...>` tx and rx DMA channels. */
    dmas?: string
}

/** A same-image split's port: a node-bus port with no fixed direction. */
export type BoardClusterPort = Omit<BoardNodeBusPort, 'direction'> & { transport?: 'uart' }

/** A same-image split's radio peer link: half to half over BLE (§8.5) or ESB
 *  (§8.4), no bus. */
export interface BoardBlePeerPort {
    transport: 'ble-peer' | 'esb-peer'
    /** Side strap pin, fixed by the PCB (§5.2): asserted = right. */
    sideStrap?: string
    /** The strap reads low on the right half (default high). */
    sideStrapActiveLow?: boolean
    label?: string
}

/** The radio chip on SPI. */
export interface BoardRadioLink {
    spi: string
    cs?: string
    dataReady: string
    reset?: string
    spiMaxHz?: number
}

/** A sensor setting's value in a document or JSON config: a boolean (BOOL), a
 *  number (INT, or an ENUM's code), or an ENUM option's registry name. */
export type ConfigSensorValue = number | boolean | string

/** The node's sensor (sensor-settings plan §4b). */
export interface ConfigNodeSensor {
    /** Which of the device's parts the defaults are for, by part index (its
     *  place among the board's parts). Absent = 0. */
    part?: number
    /** The product's defaults by registry name: built into the board and
     *  written into TBL_SENSOR. */
    defaults?: Record<string, ConfigSensorValue>
    [k: string]: unknown
}

/** Pointer/mouse-node settings compiled to TBL_MOUSE (§4b). */
export interface ConfigMouse {
    /** Sensor resolution, counts/inch. Omit to keep the firmware default. */
    cpi?: number
    /** How long the pointer stays idle before &autolayer pops its layer, ms.
     *  Omit / 0 = the firmware default (500 ms). */
    autoLayerTimeoutMs?: number
    /** Acceleration curve: each point is [speedIn, multX100], the multiplier
     *  scaled ×100 (so 100 = 1.0×). */
    accel?: Array<[number, number]>
    /* The fields below need TBL_MOUSE version 2 (a mouse image reads them; a
     * keyboard's key-driven pointer ignores them). */
    /** Flip the reported X / Y / wheel / horizontal wheel. */
    invertX?: boolean
    invertY?: boolean
    invertWheel?: boolean
    invertHwheel?: boolean
    /** Swap X and Y (before the inverts). */
    swapXY?: boolean
    /** Wheel counts per reported step, 1..16 (default 1). */
    scrollDivisor?: number
    /** Eight entries: physical button i reports as buttonMap[i] (0..7), or
     *  null to drop it. Omit to keep the buttons as wired. */
    buttonMap?: Array<number | null>
    /* TBL_MOUSE version 3 (input-layout plan §3). */
    /** 1..5 DPIs the DPI buttons step through; the mouse starts on
     *  dpiStages[dpiStage] (written as cpi too). */
    dpiStages?: number[]
    /** The stage the mouse starts on, an index into dpiStages (default 0). */
    dpiStage?: number
    /* TBL_MOUSE version 4 (device JSON v2 F3). */
    /** The report rate the mouse starts at, Hz; omit / 0 = unpaced. A rate set
     *  on the device (SET_REPORT_RATE) wins over it. */
    reportRateHz?: number
    /** A mouse, or a keyboard with a pointer (TBL_ACTION_BINDING): eight entries, what physical
     *  button i does instead of what buttonMap says; null = the button map. */
    buttonActions?: Array<MouseButtonAction | null>
    /** Open shape, like the schema (MouseSchema is a loose object). */
    [k: string]: unknown
}

/** What a mouse button can do besides report a button: a DEVICE action
 *  (firmware action.h enum remappr_device_action; `dpi` is required for
 *  dpiSet and sniper), or a SYSTEM verb: unpair (forget the dongle and pair
 *  afresh), peerPair (pair the halves over their peer link), factoryReset
 *  (wipe the config, bonds and cluster settings, then reboot) or batteryShow (show the charge on the
 *  mouse's LEDs / display). */
export interface MouseButtonAction {
    action:
        | 'dpiCycle'
        | 'dpiUp'
        | 'dpiDown'
        | 'dpiSet'
        | 'sniper'
        | 'batteryShow'
        | 'unpair'
        | 'peerPair'
        | 'factoryReset'
    dpi?: number
}

/** A joystick report axis (HID X, Y, Z, Rx, Ry, Rz). */
export type JoystickAxisId = 'x' | 'y' | 'z' | 'rx' | 'ry' | 'rz'

/** A joystick response curve (TBL_JOYSTICK curve). */
export type JoystickCurve = 'linear' | 'aggressive' | 'relaxed' | 'precise'

/** What one analog input of a joystick does (a TBL_JOYSTICK entry). */
export interface JoystickAxisConfig {
    /** The analog input, 0..5, in the order the device lists them. */
    input: number
    /** The report axis it moves; null = it reports nowhere. */
    out: JoystickAxisId | null
    invert?: boolean
    /** With its partner input (input ^ 1: the n-th stick reads inputs 2n and
     *  2n + 1) one round stick: when both are radial, each takes its
     *  deadzones and curve on the stick's distance from centre. An input with
     *  no entry is radial when the device declares a stick over it. */
    radial?: boolean
    /** Default linear. */
    curve?: JoystickCurve
    /** Centre deadzone and the edge band read as full, percent; together
     *  under 100. Default 0. */
    inner?: number
    outer?: number
}

/** What a joystick button can do (TBL_ACTION_BINDING, firmware action.h
 *  GAMEPAD_* kinds): report gamepad button 1..32, hold a hat direction
 *  (0 up, clockwise to 7), hold an axis at a value, show the battery on the
 *  joystick's LEDs / display (SYSTEM), or nothing. */
export type JoystickButtonAction =
    | { action: 'none' }
    | { action: 'button'; button: number }
    | { action: 'hat'; dir: number }
    | { action: 'axis'; axis: JoystickAxisId; value: number }
    | { action: 'batteryShow' }
    | { action: 'unpair' }
    | { action: 'peerPair' }
    | { action: 'factoryReset' }

/** Joystick settings compiled to TBL_JOYSTICK + TBL_ACTION_BINDING
 *  (input-layout plan §4). Calibration belongs to the unit and is never here. */
export interface ConfigJoystick {
    /** 4 or 8 (default 8): a 4-way hat reports a diagonal as its vertical. */
    hatWays?: 4 | 8
    /** One entry per analog input that differs from its default (input i on
     *  axis i, linear, no deadzone). */
    axes?: JoystickAxisConfig[]
    /** By binding position (a button's place among the device's buttons):
     *  what it does instead of its default (button position + 1; a d-pad
     *  direction moves the hat). null = the default. */
    buttonActions?: Array<JoystickButtonAction | null>
}

// pattern-check: skip plain wire-DTO interface mirroring the TBL_CLUSTER layout
/** One cluster node's address-space assignment, keyed by hardware UID (§N4c
 *  mode-A, TBL_CLUSTER). Mirrors the firmware struct remappr_cluster_node. */
export interface ConfigClusterNode {
    /** Stable hardware UID as a hex string (≤16 bytes / 32 hex chars) — the map
     *  key, since short-ids are assigned dynamically at join and are not stable. */
    uid: string
    /** Absolute cluster position of this node's local position 0. */
    positionBase: number
    /** This node's matrix dimensions within the cluster address space. */
    rows: number
    cols: number
    /** Absolute encoder-index base (omit / 0 = none). */
    encoderBase?: number
    /** Absolute pointer-index base (omit / 0 = none). */
    pointerBase?: number
}

// pattern-check: skip plain wire-DTO interface mirroring one TBL_CLUSTER v2 side entry
/** One side of the cluster side map (universal device model §5.3, TBL_CLUSTER
 *  v2): its key space and its encoders and sliders. Sides go in ascending
 *  order, and each starts where the sides before it end, so a coordinator
 *  swap moves no key. */
export interface ConfigClusterSide {
    /** 0 = left, 1 = right, 2 and up for an N-member cluster. */
    side: number
    rows: number
    cols: number
    encoders?: number
    sliders?: number
}

// pattern-check: skip plain wire-DTO mirroring one TBL_LINK_PROFILE override record
/** One per-knob override in a link profile (§8, N6, TBL_LINK_PROFILE): replaces
 *  the base profile's value for `knob`. Mirrors struct
 *  remappr_link_profile_override. `knob` is an enum remappr_link_profile_knob id
 *  (0..8, see LinkProfileKnob / LINK_KNOB_FIELDS); `value` is range-checked at
 *  COMMIT against the firmware constraint table (GET_LINK_LIMITS). */
export interface ConfigLinkProfileOverride {
    knob: number
    value: number
}

// pattern-check: skip plain wire-DTO mirroring the TBL_LINK_PROFILE layout
/** Node-bus link/latency profile (§8, N6, TBL_LINK_PROFILE): a base profile
 *  selector plus optional per-knob overrides that resolve to the effective link
 *  knobs (USART baud, §6 election cadence, power tier). Absent ⇒ the firmware
 *  resolves the balanced default (bit-identical to today's build), so a plain
 *  config stays byte-stable. */
export interface ConfigLinkProfile {
    /** Base profile the overrides layer onto (enum remappr_link_profile_id):
     *  'balanced' (today's tuned default), 'gaming' (low-latency, wired-only), or
     *  'powerSave' (slow cadences, battery-friendly). */
    profile: 'balanced' | 'gaming' | 'powerSave'
    /** Per-knob overrides onto the base profile; omit / empty for the base as-is. */
    overrides?: ConfigLinkProfileOverride[]
}

// pattern-check: skip plain wire-DTO mirroring the TBL_RADIO layout
/** The node's own 2.4 GHz link settings (TBL_RADIO, firmware
 *  include/remappr/radio_settings.h). Every field is optional: one left out
 *  keeps the firmware's build default. On a split board the main MCU forwards
 *  them to the radio chip. */
export interface ConfigRadioSettings {
    /** Arm pairing on its own while the node has no dongle bond (default on).
     *  Off: pairing waits for an explicit request. */
    autoPair?: boolean
    /** Sends per input change, keyboard state and media/system keys alike,
     *  1..8 (default 3). */
    inputRepeats?: number
    /** Idle re-send period, ms, 20..1000 (default 40). Keep it below the
     *  dongle's failsafe with room for one lost frame. */
    keepaliveMs?: number
    /** No dongle beacon for this long means the link is lost, ms, 200..10000
     *  (default 600). */
    beaconLossMs?: number
    /** Poll period while a relayed request is open, ms, 0..40 (default 1;
     *  0 = no polling): each poll collects a downlink from the dongle. */
    pollMs?: number
    /** Keep polling this long after the last reply, ms, 0..5000 (default
     *  250). */
    pollLingerMs?: number
}

// pattern-check: skip plain wire-DTO mirroring the TBL_POWER layout
/** When the device dims, sleeps and powers off on battery (TBL_POWER,
 *  firmware include/remappr/power.h). Every timeout is ms of no input; 0 =
 *  never; one left out keeps the firmware's build default (idle 5 s, sleep
 *  5 min, off never). On external power nothing sleeps, whatever these say. */
export interface ConfigPowerSettings {
    /** No input this long: outputs dim, sensors rest. 0 or 1 s..1 h. */
    idleMs?: number
    /** No input this long: the device sleeps and wakes on the next input.
     *  0 or 10 s..24 h. */
    sleepMs?: number
    /** No input this long: the device powers off (wake = reboot). 0 or
     *  1 min..7 days. */
    offMs?: number
}

// pattern-check: skip plain wire-DTO mirroring the TBL_UPDATE layout
/** How a new firmware image confirms itself, and where the keymap's
 *  bootloader key goes (TBL_UPDATE, firmware remappr/config_blob.h). A field
 *  left out keeps the firmware default: the board's confirm checks, the
 *  build's window (60 s), the first route software can enter. */
export interface ConfigUpdateSettings {
    /** Seconds a new image has to pass its checks before it reverts, 5..600. */
    confirmWindowS?: number
    /** What a new image waits for: `usb` (a host configured it), `app` (the
     *  app confirmed it). Empty: it confirms as soon as it boots. */
    confirmChecks?: ('usb' | 'app')[]
    /** Index of the update route (FW_GET_INFO) the bootloader key enters. */
    bootloaderRoute?: number
}

/** One {typo → correction} pair of the on-device dictionary (§5.2-E). */
export interface CanonAutocorrectEntry {
    typo: string
    correction: string
}

/** The dictionary as authored. An empty `entries` is meaningful: it emits an
 *  empty TBL_AUTOCORRECT, which clears whatever the device already holds. */
export interface ConfigAutocorrect {
    entries: CanonAutocorrectEntry[]
}

// pattern-check: skip adding well-known optional fields to an existing wire-DTO
/** Per-personality node configuration (v2). Open shape; `personality` and the
 *  `mouse` pointer block are well-known, the rest is preserved for later phases. */
/** One widget of a screen page (display part design §3, TBL_DISPLAY): a box in
 *  the panel's logical pixels (after its rotation) and what it shows. */
export interface ConfigScreenWidget {
    kind: 'text' | 'value' | 'bar' | 'image' | 'clock' | 'rect'
    x: number
    y: number
    w: number
    h: number
    /** small = 6x8 cells, large = 12x16 (default small). */
    font?: 'small' | 'large'
    align?: 'left' | 'centre' | 'right'
    /** The box inverted after drawing. */
    invert?: boolean
    /** A one-pixel outline around the box (rect: outline only). */
    frame?: boolean
    /** text: what it says (printable ASCII). */
    text?: string
    /** value / bar: a device value (`battery`, `activeLayer`, ...) or a host
     *  value (`host.cpu`, `host.user0`, ...) — screenRegistry.ts. */
    source?: string
    /** bar: the value that fills it. */
    max?: number
    /** clock: hm (14:05), hms (14:05:09) or date (2026-11-12). */
    format?: 'hm' | 'hms' | 'date'
    /** image: 1-bit rows (bit 7 = leftmost, rows of whole bytes), base64. */
    image?: { width: number; height: number; data: string }
}

export interface ConfigScreenPage {
    /** Shown first on its display (else the display's first page). */
    default?: boolean
    widgets: ConfigScreenWidget[]
}

/** What one display shows: its DISPLAY part (by part index) and its pages. */
export interface ConfigDisplay {
    part: number
    pages: ConfigScreenPage[]
    /** The display part's own settings by registry name (brightness, invert,
     *  rotation, ...), written to TBL_PART for that part. */
    settings?: Record<string, ConfigSensorValue>
}

/** What a node does. Several run in one node only beside a keyboard. */
export type NodeFunction = 'keyboard' | 'pointer' | 'gamepad'

export interface ConfigNode {
    /** What the node does; absent = what `personality` means. Read it through
     *  `nodeFunctions` (positions.ts). */
    functions?: NodeFunction[]
    /** Derived from `functions` on load when that is written: keyboard first,
     *  else pointer = mouse, else gamepad = joystick. */
    personality?: 'keyboard' | 'mouse' | 'joystick' | 'dongle'
    /** Pointer settings (§4b, TBL_MOUSE) — present on mouse / hybrid nodes. */
    mouse?: ConfigMouse
    /** Node-bus role (§N4b, TBL_PERSONALITY byte 1): 'coordinator' = cluster main,
     *  'follower' = forwards upstream. Absent leaves the firmware Kconfig default. */
    role?: 'coordinator' | 'follower'
    /** Cluster input-forward mode (§N4c, TBL_PERSONALITY byte 2): 'resolved'
     *  (mode B, the default — forward resolved HID) or 'physical' (mode A — forward
     *  raw matrix positions for the coordinator to resolve against a cluster keymap). */
    forwardMode?: 'resolved' | 'physical'
    /** Cluster mode (universal device model §5.4, TBL_PERSONALITY byte 3):
     *  'auto' (the default: a follower types through its coordinator, alone
     *  while the link is down) or 'alone' (always resolve and type locally).
     *  Needs firmware that sets GET_LIMITS Feature.CLUSTER_MODE. */
    clusterMode?: 'auto' | 'alone'
    /** Cluster power (§5.8, TBL_PERSONALITY byte 4): 'auto' (the default:
     *  follow on a wired link), 'follow' (a follower takes the coordinator's
     *  power level while coordinated) or 'own' (each member its own clock; a
     *  held key still keeps the coordinator awake). Needs firmware that sets
     *  GET_LIMITS Feature.CLUSTER_POWER. */
    clusterPower?: 'auto' | 'follow' | 'own'
    /** Mode-A cluster address map (§N4c, TBL_CLUSTER) — the coordinator's UID→
     *  address assignment for each cluster node. Present on a mode-A coordinator. */
    cluster?: ConfigClusterNode[]
    /** Side map (§5.3, TBL_CLUSTER v2): each side's key, encoder and slider
     *  range, in ascending side order. Needs firmware that sets GET_LIMITS
     *  Feature.TBL_CLUSTER_V2. */
    clusterSides?: ConfigClusterSide[]
    /** Node-bus link/latency profile (§8, N6, TBL_LINK_PROFILE) — base profile +
     *  per-knob overrides for the USART baud / §6 election cadence / power tier. */
    linkProfile?: ConfigLinkProfile
    /** The node's 2.4 GHz link settings (TBL_RADIO): auto-pair, repeats,
     *  keepalive, beacon loss. */
    radio?: ConfigRadioSettings
    /** Idle / sleep / off timeouts on battery (TBL_POWER). */
    power?: ConfigPowerSettings
    /** Firmware update settings (TBL_UPDATE). */
    update?: ConfigUpdateSettings
    /** The sensor's product defaults (TBL_SENSOR, the board's
     *  remappr,setting-defaults). */
    sensor?: ConfigNodeSensor
    /** What the device's displays show (TBL_DISPLAY). */
    displays?: ConfigDisplay[]
    /** A joystick's axes, hat and button actions (TBL_JOYSTICK). */
    joystick?: ConfigJoystick
    /** Security built into the image: host auth, the cluster id, who makes the
     *  cluster key (never the key itself). */
    security?: { hostAuth?: true; clusterId?: number; clusterIdLock?: boolean; clusterKey?: 'app' | 'device' | 'off' }
    /** A dongle's settings (TBL_DONGLE). */
    dongle?: import('./device').DongleSettings
    [k: string]: unknown
}

export interface ConfigKeymap {
    schemaVersion: 1
    kind: 'remappr.keymap'
    meta: ConfigMeta
    defaults?: ConfigDefaults
    keyboard: ConfigKeyboard
    layers: CanonLayer[]
    combos?: CanonCombo[]
    tapDances?: CanonTapDance[]
    macros?: CanonMacro[]
    modMorphs?: CanonModMorph[]
    holdTaps?: CanonHoldTapDef[]
    conditionalLayers?: CanonConditionalLayer[]
    keyOverrides?: CanonKeyOverride[]
    leaderSequences?: CanonLeaderSequence[]
    /** Position → semantic-action bindings (§F, TBL_ACTION_BINDING) — the
     *  personality-output layer, additive to the layer bindings. */
    actionBindings?: CanonActionBinding[]
    /** On-device autocorrect dictionary (§5.2-E, TBL_AUTOCORRECT). */
    autocorrect?: ConfigAutocorrect
    /** Alternate-repeat pairs (TBL_ALT_REPEAT). Absent = the firmware's
     *  built-in opposites; an empty list = no pairs at all. */
    altRepeat?: CanonAltRepeatPair[]
    /** Host assumptions (the unicode input method). */
    host?: ConfigHost
    // Whole-node config sections (v2) — preserved verbatim, consumed later.
    node?: ConfigNode
    firmware?: Record<string, Record<string, unknown>>
    board?: ConfigBoard
    /** Links to other devices (node bus, wireless, coprocessor, split). */
    communication?: ConfigCommunication
}
