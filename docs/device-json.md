# Device JSON v2 (`"remappr": 2`)

One compact file for every Remappr device: keyboard, mouse, joystick, dongle.
It is the format the firmware's device JSON v2 plan
(Remappr/firmware `docs/plans/device-json-v2-plan.md`) rules on. Phases 1 and 2,
this code, read and write it and close its JSON-side gaps; the app, builder,
catalog and template move to it in later phases.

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
    "ws2812": {"spi": "spi3", "dataPin": "P0.06"},
    "ledZones": [{"target": "underglow", "offset": 0, "length": 4}],
    "wireless": ["esb", "ble"],
    "ble": {"hosts": 3},
    "radio": {"txPowerDbm": 4}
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
| `node` (+ `link`, `sides`, `bus`, `security`) | `node` (`linkProfile`, `clusterSides`, `security`), `communication.nodeBus` |
| `board` (+ `ws2812`, `wireless`, `coproc`, `axes`, `form`, `controls`) | `board`, `keyboard.hardware.ws2812`, `communication.wireless`, `board.analogAxes`, `board.inputLayout` |
| `keys` | `keyboard.keys` |
| `layout` | the rest of `keyboard`: encoder / slider geometry, `parts`, `layoutOptions` (`options`), legacy `hardware`, `pins`, `matrix` |
| `layers` (dict by name; a list when a name is numeric) | `layers[]` |
| `holdTaps`, `tapDances`, `modMorphs`, `macros` (dicts by id) | arrays with `id` |
| `combos[].do`, `leaderSequences[].do`, `conditionalLayers[].if/then` | `action`, `ifLayers/thenLayer` |
| `autocorrect: {"teh": "the"}` | `autocorrect.entries[]` |
| `altRepeat: [["LEFT", "RIGHT"]]` | HID usages `{a, b}` |
| `lighting` | `keyboard.lighting` |
| `mouse`, `radio`, `power`, `displays`, `joystick`, `dongle` | `node.*` |
| `parts.sensor` | `node.sensor` (`part` + `defaults`) |
| `export` (`target`, `vendorId`, `productId`, `features`, `firmwareConfig`, `vial`, `layouts`, `controller`, `firmwareList`, `firmware`) | other-firmware facts from `meta` / `keyboard` / `firmware` |

Every personality uses the same file: a joystick or dongle board file carries
its `joystick` / `dongle` section, and its blob declares the personality and
writes TBL_JOYSTICK (with the button actions) or TBL_DONGLE beside the rest.

A file with `node.personality` `mouse`, `joystick` or `dongle` (or a
`node.functions` list that means one) and no `board`,
`keys` or `layers` is a settings file: it loads as a `remappr.device` document
(`parseDeviceConfig`), with `dongle`, `mouse`, `radio`, `joystick`, `power`,
`displays` and `parts.sensor` (`sensor.index` + `settings`).

## Keys

A key is `[x, y, row, col]`, or `[x, y, "pin"]` on a direct-pin board, with an
optional last object for everything else (`{"w": 2}`, `{"r": -15, "rx": 3,
"ry": 1}`, `{"encoder": 0}`). The object form `{"x": 0, "y": 0, "row":
0, "col": 0}` is read too. With no `keys` at all and a `board.matrix`, every
matrix cell is a key at `x = col, y = row`; on a board of buttons only, one
key per button.

A key's matrix cell is its only home (plan R4): there is no
`keyboard.hardware.transform`. Board-gen, ZMK and the hardware hash take the
transform from the keys' cells (`keyTransform` in `src/config/matrix.ts`), so a
v1 file that writes both builds the same as its v2 spelling, which writes only
the cells.

`{"encoder": i}` on a key makes it knob `i`'s key (v1 `element: "encoder"` and a
`keyboard.encoders` slot on the key).

## A node with several functions

`"node": {"functions": ["keyboard", "pointer", "gamepad"]}` is a keyboard with a
trackball and gamepad controls ([json-config.md](json-config.md) has the rules
and the order of the keys). The firmware has eight pointer positions whichever
buttons the board has; the file lists only the ones that exist:

```json
"board": {
  "matrix": {"rows": ["P0.11"], "cols": ["P0.24", "P0.25"]},
  "buttons": [
    {"key": 2, "pin": "P1.02", "code": "LEFT"},
    {"key": 3, "pin": "P1.03", "code": "RIGHT"},
    {"key": 4, "pin": "P1.05", "code": "SOUTH"}
  ]
},
"keys": [[0, 0, 0, 0], [1, 0, 0, 1], [3, 0], [4, 0], [6, 0]]
```

A button's `code` says what its key is. Every key index in the file (`combos`,
`holdTriggerKeyPositions`, `rgb`, `perKey`, `actionBindings`, `board.buttons`)
counts the file's own `keys`; loading adds the missing six and moves the indices
(`SOUTH` above becomes position 10), saving takes them out again
(`src/config/pointerSlots.ts`). The file keeps all eight when

- a button the board lacks still holds a binding or is named by an index: the
  unpressed ones are then marked `"element": "button"`;
- there is no `board`, as in a file read off a device;
- the board is split (`board.sides`, or keys with a `side`; board-gen refuses it), or
  `layout.hardware` lists a cell or pin per key.

Whole boards: `bench14_trackball_pad.json` (STM32U5A5), `proto_trackball_pad_nrf.json`
(nRF52840 DK) and `proto_trackball_nrf.json` (no gamepad) in
`src/config/compilers/remappr/__golden__/`.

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
`softoff`/`softOff`, `battery`/`batteryShow`, `peerpair`/`peerPair`, `factoryreset`/`factoryReset`,
`graveescape`/`graveEscape`, `layerlock`/`layerLock`, `studiounlock`/`studioUnlock`.
The v2-sugar strings (`"mo:fn"`) and v1 action objects (`{"type": ...}`) still load.

Macro steps: a key string is a tap; `{"press": K}`, `{"release": K}`,
`{"wait": ms}`, `{"text": "..."}`, `{"tapTime": ms}`, `{"call": id}`, `"param"`,
`"pause"`.

Per-layer colors: `"fn": {"keys": [...], "rgb": {"0": "#ff0000"}}` lays the
layer's colors over `lighting.perKey` (TBL_RGB, one map per layer). A hold-tap
takes `holdWhileUndecided` (the record's HOLD_WHILE_UNDECIDED flag, ZMK's
`hold-while-undecided`).

`node.link` is a profile name, or the profile with knobs by name:
`{"profile": "gaming", "usartBaud": 1000000, "powerTier": "wired"}`. Knobs:
`usartBaud` (115200..2000000), `tElectMs` (20..1000), `electHeartbeatMs`
(40..1000), `electMissLimit` (1..16), `candidacyStableMs` (40..5000),
`demotionDelayMs` (100..10000), `handoverMinIntervalMs` (100..20000),
`powerTier` (`any` / `wired`), `bleHostMode` (`battery` / `fast`). The compiler
refuses a value the firmware would.

## Buttons, axes and device sections

- On a board with no matrix, button `i` is key `i`: `key` is left out. A
  button `code` without a prefix is a button code (`"SOUTH"` =
  `INPUT_BTN_SOUTH`).
- An analog axis on an nRF controller may give only its channel:
  `{"axis": "x", "adc": 1}` reads AIN1 at 12 bits against VDD/4, `inMin` 0 and
  `inMax` 4095 (written out when different). Other SoCs write the channel out.
- `board.form` alone is enough: `controls` (the drawing) is optional.
- `mouse.buttonActions` and `joystick.buttonActions` are by button index, an
  action alone as its name: `{"4": "dpiCycle"}`.

## Derived by board-gen, never written

- The default diode direction, a ws2812 `chainLength` the `ledZones` cover,
  and a `board.usb.product` equal to the name: the USB product (and BLE name)
  is the device name when it is a valid USB string of 29 characters or fewer.
- Build gates and capacities, raise only (`src/config/compilers/remappr/buildGates.ts`):
  a behavior the keymap uses that the image does not build by default
  (`CONFIG_REMAPPR_BH_<name>`), a rule-table family on a mouse or joystick
  (combos, conditional layers, key overrides), the autocorrect matcher when
  there is a dictionary, and a pool the config needs more of than the
  firmware default (`KB_CFG_*`, `NODE_ENGINE_CFG_*`, `COMBO_MAX`,
  `ALT_REPEAT_PAIRS`, `NODE_ENGINE_LAYERS`, `SCREEN_DISPLAYS_MAX`), counted from
  the compiled blob. Nothing is turned off: the app can still push what the
  image builds by default. The defaults come from the firmware's
  `app/remappr/build-facts.json` (`capacities`, `presetBehaviors`).
- The USB mouse interface (snippet `remappr-hid-mouse`) on a keyboard whose
  keymap drives the pointer, or whose `board.usb.interfaces` names `mouse`. A
  keyboard with the `pointer` function has it without the snippet.
- The input layout of a keyboard with the `pointer` or `gamepad` function: each of
  their buttons that no `board.controls` entry presses is drawn where its key is.

## Refused: features the image cannot run

Board-gen fails, naming the field, instead of building an image that ignores
it (the `UNSUPPORTED` table in `buildGates.ts`; an entry goes when the firmware
runs the feature on that image):

| Image | Refused |
|---|---|
| mouse, joystick | a key matrix; `layers[].encoders` / `layers[].sliders` slots past the encoders and sliders in `board` |
| a node without the pointer function | `board.sensor` |
| a node without the gamepad function | `board.axes` |
| a split board | `pointer` or `gamepad` in `node.functions` |

An encoder on a mouse is a wheel until a layer binds it: a `transparent` direction,
or no slot on that layer, keeps scrolling; `none` switches that direction off. On a
joystick an unbound encoder does nothing.

## Board build settings

Board-gen writes these as Kconfig lines in the shield's `.conf`, only on an
image that builds them, and refuses them elsewhere:

| v2 | Kconfig |
|---|---|
| `board.radio.txPowerDbm` (-40..8, nRF) | `REMAPPR_ESB_TX_POWER_DBM` |
| `board.radio.autoPair` (a node with `esb`) | `REMAPPR_RADIO_AUTOPAIR` |
| `board.radio.rateCapHz` (a mouse, 125..8000) | `REMAPPR_MOUSE_RADIO_RATE_CAP_HZ` |
| `board.radio.gamepad` (a dongle) | `REMAPPR_DONGLE_HID_GAMEPAD` |
| `board.ble.appearance` (`hid` `keyboard` `mouse` `joystick` `gamepad` or a number) | `BT_DEVICE_APPEARANCE` |
| `board.ble.hosts` (1..5) | `REMAPPR_PROFILE_SLOT_COUNT` |
| `board.usb.maxPowerMa` (0..500) | `REMAPPR_USBD_MAX_POWER` (2 mA units) |
| `board.update.safeMode.threshold` / `markGoodMs` (a keyboard, mouse or joystick with a safe-boot button) | `REMAPPR_SAFE_MODE_THRESHOLD` / `_MARK_GOOD_MS` |
| `node.bus.priority` (0..255, with failover `election`) | `REMAPPR_NODE_BUS_MAIN_PRIORITY` |
| `node.security.hostAuth: true` | `REMAPPR_CONTROL_AUTH_SVC` |
| `node.security.clusterId`, `clusterIdLock` (a cluster member) | `REMAPPR_CLUSTER_ID`, `REMAPPR_CLUSTER_ID_LOCK` |

`node.security.clusterKey` is `"app"` (the default: the app makes the key and
pushes it to every member), `"device"` (the coordinator makes it and sends it
to the members over encrypted links; it signs the failover election, so it
needs `communication.nodeBus.failover: "election"` and sets
`REMAPPR_CLUSTER_KEY_DEVICE`), or `"off"` (with an election: a warning, the
election and roster messages go unsigned). The key is never in a file, a build
or a config sync.

## Not read yet

The reader refuses these instead of dropping them: `host` fields other than
`unicode`, `parts` other than `sensor` (the firmware numbers parts in build
order, so a part cannot be named by kind yet), and `export.zmk` /
`export.qmk`. An unknown top-level section is refused too.

## Writing and formatting

`serializeDeviceJson(km, style)` writes short names and tuple keys by default;
pass `detectDeviceJsonStyle(raw)` of the loaded file to keep its forms (object
keys, long names, keys left out on a full grid). The formatter puts the header
first, keeps anything that fits in 100 columns on one line, lays per-key arrays
out one keyboard row per line and keys one per line.

`remappr-board-gen --format <file>...` rewrites files (v1 or v2) as formatted
v2; `--format --check` lists the ones that are not, for CI.
