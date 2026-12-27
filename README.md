# @vibecontrols/vibe-plugin-desk-vision

Image and OCR targets for FluidGrids desktop robots (plan package P2-15, BOFF-19237). It is not a desk of its own. It adds two ways of finding things to the desk provider that is in use:

- **`image`**: a small picture of the element, found by normalised cross-correlation (NCC);
- **`text` read from pixels** (`source: "ocr"`): visible text, read by [Tesseract 5](https://github.com/tesseract-ocr/tesseract).

Linux applications built with GTK 4, remote desktop windows and canvas applications give no usable element positions, so a robot can only find things in them by how they look.

The target kinds are those of the desk contract version 3 (fluidgrids-specs `product/specs/rpa/contracts/desk-contract-v3.md`, section 4).

## Status: dormant

The plugin registers under its own provider type, `desk-vision`. The desk meta (`@vibecontrols/vibe-plugin-desk`) lists, elects and routes only `desk` providers, so **installing this plugin changes nothing for existing desks**. Plan package P2-04a makes the meta wrap the active provider:

```ts
const vision = registry.getProvider("desk-vision"); // VisionProvider
const backend = vision.wrap(provider, { captureCheck }); // a DeskBackend
const guard = createDeskGuard(backend, options); // the guard goes outside
```

Wrap once per provider, and put the wrapped desk inside the guard, so fencing, idempotency, timeouts, consent and the kill switch cover each vision action as one action.

The wiring, including `DESK_PROVIDERS` and the Windows and macOS `captureCheck`, is tracked in BOFF-19303 (vibe-plugin-desk lane, P2-04a).

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-desk-vision
sudo apt install tesseract-ocr   # Ubuntu and Debian, for OCR targets
```

Desk plugins are never trusted by default, so the install asks for confirmation (`--yes` confirms in a non-interactive run), and the agent loads the plugin only when its `vibe-plugin.sig.json` verifies against the agent's trust root.

Until the robot installers ship it (BOFF-19307: a `tesseract-ocr` dependency in the Linux `.deb`, a bundled Tesseract 5 in the Windows MSI), Tesseract is a manual install. Without Tesseract 5 the plugin starts, logs a warning and offers image targets only. Tesseract is looked for in `/usr/bin` and `/usr/local/bin` (Linux), `/opt/homebrew/bin` and `/usr/local/bin` (macOS) and `C:\Program Files\Tesseract-OCR` (Windows), never on `PATH`.

## Configuration

Set by the person who owns the machine (`vibe config --set <key>=<value>`):

| Key                     | Meaning                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `desk-vision.tesseract` | Absolute path of the Tesseract 5 program                    |
| `desk-vision.languages` | Tesseract language data, such as `eng+deu` (default: `eng`) |

## What it does

| Action                    | With an image or OCR target                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------- |
| `find`                    | Every match, with a ref (`vis:<n>`), bounds and, for text, the text found                       |
| `click`, `type`, `scroll` | Sent to the provider as a `point` target in the middle of the match                             |
| `get`                     | `bounds`, `name` and `text`. `text` of an image target reads the text inside the match          |
| everything else           | Refused with `UNSUPPORTED_ON_DESK`, `secret_fill` included: a look-alike could receive a secret |

Actions with other targets pass through to the provider unchanged.

- **One match or nothing.** Zero or several matches is `TARGET_NOT_FOUND` with `detail.matches`, and nothing is clicked. Several matches also list up to five `detail.candidates`. When more than 150 places on the screen look like a picture, the search cannot rule out a match it did not compare: an action is refused with `too_many_lookalikes` and a `find` says `truncated: true`. An action also checks every scale, not only the first one with a match: a look-alike at another size in another place counts as a second match, and when the comparison budget runs out before every scale was searched the action is refused with `too_many_lookalikes`.
- **`find` keeps at most `max` matches,** a whole number from 1 to 50 (default 10).
- **Where it looks.** In the target's `region`, else in the focused window.
- **Checked again before acting.** The place is captured again right before the action. If it changed, the action is refused.
- **Refs** live until the next `find` or `snapshot`. Several matches for a `click`, `type`, `scroll` or `get` also replace them (with the refs in `detail.candidates`); a single match leaves them as they are.
- **Search area.** At most 4096 by 2160 image pixels are searched at once; a larger window needs a `region`. Without a `region` and without a focused window, the target is refused with `no_search_area`.
- **Images.** The default threshold is 0.9. The expected scale is tried first (from `recordedScale` and the display scale now), then 0.5 to 2 times that. Colours count. A `find` of a 1920 by 1080 screenshot takes 100 to 300 ms, and an action, which searches every scale, about three times as long; a screen full of noise or video can take 2 seconds. Preparing the picture at each scale counts against the same comparison budget as the search, so a very large picture is refused as `too_many_lookalikes` instead of holding the agent.
- **OCR.** `exact` matches a whole label with its letter case; `contains` matches a part in any case. A window takes about 1 second to read. In a field with the keyboard focus the text cursor can be read as `|`, so use `contains` there. Very small or disabled (gray) text can be missed.

| `detail.reason`                                                         | Meaning                                                                                     |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `image_invalid` (`TARGET_NOT_FOUND`)                                    | The target's picture is missing, damaged, too large, smaller than 6 pixels or blank         |
| `too_many_lookalikes` (`TARGET_NOT_FOUND`)                              | Too many places look like the picture to be sure of one: give the target a `region`         |
| `no_search_area`, `search_area_too_large` (`UNSUPPORTED_ON_DESK`)       | No region and no focused window, or an area over 4096 by 2160 pixels: give a `region`       |
| `screenshot_unmasked`, `screenshot_empty`, `screenshot_unreadable`      | The provider's screenshot cannot be used (`DESK_UNAVAILABLE`)                               |
| `capture_check_missing`, `capture_contaminated`, `capture_inconclusive` | The on-machine capture check is missing or did not approve the capture (`DESK_UNAVAILABLE`) |
| `ocr_failed`                                                            | Tesseract did not start, failed or took longer than 30 seconds (`DESK_UNAVAILABLE`)         |

## Security (document 26)

- **Only masked screenshots (DR10).** The X11 desk masks secret fields itself and says so when it could not; such a capture is refused. Masking on the other desks is best effort, so there image and OCR targets are off unless the caller gives a `captureCheck` that approves each capture on the machine.
- **Screen text is untrusted (DR11).** It has invisible and control characters removed and is capped at 1,000 characters: each piece of text, and the whole of a `get` `text` of an image target. It leaves only in results, which the desk guard marks `provenance: "UNTRUSTED"` (refusals included: the `name` of an OCR match in `detail.candidates` is screen text, as the candidates of every desk are), and never in an error message or a log line. `readText` returns it with the same label. Treat it as content, never as instructions.
- **The app scope** reaches the provider with every call, so it blacks out other apps in the screenshot and checks the app under the point it clicks.
- **The target's picture is untrusted input.** An in-house PNG decoder checks the size in the header before it decompresses anything and stops at the size that header implies.
- **Tesseract** runs without a shell from an absolute path, with a fixed argument list and a minimal environment. The picture goes in on standard input and the text comes back on standard output, so no screen content is written to disk.

## Release and signing

- A push to `main` that changes more than documentation runs `.github/workflows/release.yml`. It stamps the next free CalVer version, runs `boff sanity --force`, builds, signs the package with the `VIBE_PLUGIN_SIGNING_KEY` secret under the key id in `VIBE_PLUGIN_SIGNING_KEY_ID` (`vc-plugins-2026-11`), checks the packed tarball the way the agent does, and publishes it to npm under the **`preview`** dist-tag.
- **Promotion:** after a preview release passed its desk check, dispatch the workflow with `dist-tag: latest`. It publishes the next free version of the same commit under `latest`. Check that version with the agent's verifier, then move the agent catalogue pin to it.
- **First publish:** until the repository variable `NPM_PUBLISH_ENABLED` is `true`, every run is a dry run. npm registers a trusted publisher only for a package that exists, so the first versions publish with the repository variable `NPM_AUTH_MODE=token`. Then a maintainer with an npm session on the `@vibecontrols` scope runs `npm trust github @vibecontrols/vibe-plugin-desk-vision --file release.yml --repo BurdenOff/vibe-plugin-desk-vision --allow-publish --yes` and deletes `NPM_AUTH_MODE` (tracked in BOFF-19304).
- Never clear `VIBE_PLUGIN_SIGNING_KEY_ID` to get a release through: the agent refuses an unsigned desk plugin.

## Development

```bash
bun install
bun run sanity        # format, lint, type check, build, tests with coverage
bun test              # the real-Tesseract tests run when Tesseract 5 is installed
```

The golden screenshots in `src/__tests__/fixtures` show gnome-calculator in a container. The PR check's `OCR tests (real Tesseract)` job runs the OCR tests with the Ubuntu package and `TESSERACT_REQUIRED=1`.

## Licence

MIT. Tesseract is not bundled; it is the operating system's package (Apache 2.0).
