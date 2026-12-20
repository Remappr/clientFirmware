# Device JSON v2 (`"remappr": 2`)

One compact file for every Remappr device: keyboard, mouse, joystick, dongle.
It is the format the firmware's device JSON v2 plan
(Remappr/firmware `docs/plans/device-json-v2-plan.md`) rules on. Phase 1, this
code, reads and writes it; the app, builder, catalog and template move to it in
later phases.

Like the v2 sugar in [json-config.md](json-config.md), it lives only at the
edges: `fromDeviceJson` (`src/config/deviceJson.ts`) lowers a v2 file to the v1
surface before validation, and `serializeDeviceJson` lifts a loaded keymap back.
Every compiler (Remappr blob, board-gen, ZMK, QMK, Keychron, VIA, Vial) sees the
same document, so a v1 file and its v2 spelling build the same output. The test
`src/config/__tests__/deviceJson.test.ts` checks that for every fixture.

## Shape

```json
{
  "remappr": 2,
  "name": "Pad 15",
  "node": {"personality": "keyboard", "role": "coordinator", "link": "gaming"},
  "board": {
    "controller": "promicro_nrf52840",
    "matrix": {"rows": ["P1.15", "P1.13"], "cols": ["P0.31", "P0.29"]},
    "ws2812": {"spi": "spi3", "dataPin": "P0.06", "chainLength": 4},
    "wireless": ["esb", "ble"]
  },
  "keys": [
    [0, 0, 0, 0],
    [1, 0, 0, 1],
    [0, 1, 1, 0, {"w": 2}],
    [2, 1, 1, 1]
  ],
  "layers": {
    "base": [
      {"td": "esc"}, {"mt": "Shift", "tap": "A"},
      {"mo": "fn"}, "Space"
    ],
    "fn": ["bootloader", {"bt": 0}, {"rgb": "toggle"}]
  },
  "tapDances": {"esc": {"1": "ESCAPE", "2": "GRAVE"}},
  "power": {"idleMs": 30000}
}
```

| v2 | v1 |
|---|---|
| `remappr: 2`, `name`, `id?`, `author`, `version`, `description` | `schemaVersion`, `kind`, `meta`, `keyboard.id/name` (`id` defaults to the name as a shield slug) |
| `node` (+ `link`, `sides`, `bus`) | `node` (`linkProfile`, `clusterSides`), `communication.nodeBus` |
| `board` (+ `ws2812`, `wireless`, `coproc`, `axes`, `form`, `controls`) | `board`, `keyboard.hardware.ws2812`, `communication.wireless`, `board.analogAxes`, `board.inputLayout` |
| `keys` | `keyboard.keys` |
| `layout` | the rest of `keyboard`: encoder / slider geometry, `parts`, `layoutOptions` (`options`), legacy `hardware`, `pins`, `matrix` |
| `layers` (dict by name; a list when a name is numeric) | `layers[]` |
| `holdTaps`, `tapDances`, `modMorphs`, `macros` (dicts by id) | arrays with `id` |
| `combos[].do`, `leaderSequences[].do`, `conditionalLayers[].if/then` | `action`, `ifLayers/thenLayer` |
| `autocorrect: {"teh": "the"}` | `autocorrect.entries[]` |
| `altRepeat: [["LEFT", "RIGHT"]]` | HID usages `{a, b}` |
| `lighting` | `keyboard.lighting` |
| `mouse`, `radio`, `power`, `displays` | `node.*` |
| `parts.sensor` | `node.sensor` (`part` + `defaults`) |
| `export` (`target`, `vendorId`, `productId`, `features`, `firmwareConfig`, `vial`, `layouts`, `controller`, `firmwareList`, `firmware`) | other-firmware facts from `meta` / `keyboard` / `firmware` |

A file with `node.personality` `mouse`, `joystick` or `dongle` and no `board`,
`keys` or `layers` is a settings file: it loads as a `remappr.device` document
(`parseDeviceConfig`), with `dongle`, `mouse`, `radio`, `joystick`, `power`,
`displays` and `parts.sensor` (`sensor.index` + `settings`).

## Keys

A key is `[x, y, row, col]`, or `[x, y, "pin"]` on a direct-pin board, with an
optional last object for everything else (`{"w": 2}`, `{"r": -15, "rx": 3,
"ry": 1}`, `{"element": "encoder"}`). The object form `{"x": 0, "y": 0, "row":
0, "col": 0}` is read too. With no `keys` at all and a `board.matrix`, every
matrix cell is a key at `x = col, y = row`.

## Bindings

Keys and keywords are strings (`"A"`, `"Ctrl+C"`, `"___"`, `"bootloader"`).
Every action with an argument is a one-field object named after the action,
written short or long (both are read):

| short | long | v1 |
|---|---|---|
| `mo` `tog` `to` `sl` | `momentary` `toggle` `toLayer` `stickyLayer` | `layer` + mode |
| `sk` | `stickyKey` | `sticky_key` |
| `td` `mm` `macro` `ht` | `tapDance` `modMorph` `macro` `holdTap` | `tap_dance`, `mod_morph`, `macro` (+ `param`), `hold_tap` (+ `hold`, `tap`) |
| `mt` `lt` | `modTap` `layerTap` | `mod_tap`, `layer_tap` (+ `tap`) |
| `bt` | `bluetooth` | `output` bluetooth: a number = profile, `clear` / `next` / `prev` / `disconnect` |
| `out` | `output` | `output` |
| `rgb` | `lighting` | `lighting` (`target` defaults to `underglow`; `hue`, `saturation`, `brightness`, `level`) |
| `mouse` `move` `scroll` | `mouseButton` `mouseMove` `mouseScroll` | `mouse_key`, `mouse_move`, `mouse_scroll` |
| `kt` `ep` `as` `lm` `tt` `sb` `al` | `keyToggle` `extPower` `autoShift` `layerMod` `tapToggle` `setBase` `autoLayer` | `key_toggle`, `ext_power`, `auto_shift`, `layer_mod`, `tap_toggle`, `set_base_saved`, `auto_layer` |
| `gl` `sec` `ac` `tune` | `guiLock` `secure` `autocorrect` `tuneTapTerm` | `gui_lock`, `secure`, `autocorrect`, `tune_tap_term` |
| `uc` | `unicode` | `unicode` (hex string `"2603"`) |
| `rec` `play` `lead` `dev` | `recordMacro` `playMacro` `leader` `peripheral` | `macro_record`, `macro_play`, `leader`, `peripheral` |

`{"tap": "Z", "hold": "LShift"}` is a generic tap-hold; the hold is a modifier
when it reads as one, else a layer name (`"layer:Shift"` forces a layer).
Keywords: `___`/`transparent`, `xxx`/`none`, `capsword`/`capsWord`,
`repeat`/`keyRepeat`, `altrepeat`/`altRepeat`, `bootloader`, `reset`,
`softoff`/`softOff`, `battery`/`batteryShow`, `peerpair`/`peerPair`,
`graveescape`/`graveEscape`, `layerlock`/`layerLock`, `studiounlock`/`studioUnlock`.
The v2-sugar strings (`"mo:fn"`) and v1 action objects (`{"type": ...}`) still load.

Macro steps: a key string is a tap; `{"press": K}`, `{"release": K}`,
`{"wait": ms}`, `{"text": "..."}`, `{"tapTime": ms}`, `{"call": id}`, `"param"`,
`"pause"`.

## Writing and formatting

`serializeDeviceJson(km, style)` writes short names and tuple keys by default;
pass `detectDeviceJsonStyle(raw)` of the loaded file to keep its forms (object
keys, long names, keys left out on a full grid). The formatter puts the header
first, keeps anything that fits in 100 columns on one line, lays per-key arrays
out one keyboard row per line and keys one per line.

`remappr-board-gen --format <file>...` rewrites files (v1 or v2) as formatted
v2; `--format --check` lists the ones that are not, for CI.
