# RigSim Web Remote

Control **RigSim**, the guitar amp simulator, from a tablet or phone browser on the same Wi‑Fi. You don't install an app. Presets, pedals, amp and cab, the looper, the drum machine, the metronome, the riff recorder and the pitch shifter all stay in sync with the desktop app in both directions.

The sound stays on the PC. The remote only sends control changes, so it adds no audio latency.

## Connecting a tablet

1. Put the tablet on the **same Wi‑Fi network** as the PC that runs RigSim.
2. In RigSim, open **Settings › Web remote** and switch **Web remote on**.
   - The first time, Windows asks whether RigSim may use the network. Tick **Private networks** and click **Allow**.
3. Scan the **QR code** with the tablet's camera. Or type the address shown, e.g. `http://192.168.0.6:8765/`, into the browser and enter the **pairing code**.
4. Optional: use **Add to Home Screen** to get a full‑screen, app‑like remote. It reconnects by itself.

### If the page won't open

- **Network profile:** check that Windows uses the *Private* profile for your network (Settings › Network & Internet › your network). Guest networks often block devices from talking to each other.
- **Firewall:** go to Windows Security › Firewall & network protection › Allow an app through firewall, and tick RigSim for *Private* networks.
- **Several addresses:** if RigSim lists more than one address (VPNs and virtual machines add some), try the others.
- **New code:** this disconnects every device. Scan the new QR code to reconnect.

## Hosted page (GitHub Pages)

**https://thetalkingweed.github.io/RigSimWebRemote/** is a launcher:
1. Enter the address and pairing code from RigSim's **Settings › Web remote**.
2. It remembers them and opens the remote that RigSim serves on your Wi‑Fi.

The hosted copy can't control RigSim itself. GitHub Pages is https, and browsers don't let an https page open the plain `ws://` connection RigSim uses on the local network. Scanning RigSim's QR code skips the launcher and is still the quickest way in.

Every push to `main` redeploys the page ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)).

## Security

- The remote works only on your local network.
- A device needs the 6‑character pairing code to control RigSim. Without it, the server answers `denied` and closes the connection.
- The code is shown only in RigSim's settings, and **New code** makes a fresh one and disconnects every device.
- The web remote is off until you switch it on.

## How it works

```
 tablet browser  ──HTTP──▶  RigSim (port 8765…8774)   serves these web files (compiled into RigSim.exe)
                 ◀──WebSocket /ws?k=CODE──▶            JSON messages, both ways
```

The files in [`web/`](web) are plain HTML, CSS and JavaScript with no build step and no dependencies. RigSim's CMake build compiles them into the exe with `juce_add_binary_data`, so the repos are expected side by side:

```
ProjectSim/
  RigSim/            desktop app (JUCE / C++)
  RigSimWebRemote/   this repo
```

If you keep it elsewhere, pass `-DRIGSIM_WEB_REMOTE_DIR=<path>/web` to CMake.

### Protocol

Every message is a JSON text frame.

**RigSim → remote**

| `t` | Sent | Contents |
|---|---|---|
| `hello` | on connect | `params` (id, name, kind, choices, range, value), `pedals` (layout and colours), `drums` (genres, variations, patterns), `presets`, `loopTracks` |
| `p` | parameters changed (up to 20×/s) | `v: { id: [normalised 0..1, "display text"] }` |
| `s` | status changed (up to 20×/s) | preset `pr`/`pn`/`fav`, mute `mu`, meters `m`, looper `lp`, drums `dr`, metronome beat `mb`, riff recorder `rf` |
| `presets` | preset list or favourites changed | `list`, `favs` |
| `denied` | wrong pairing code | followed by close code 4001 |

**Remote → RigSim**

| Message | Action |
|---|---|
| `{"t":"set","id":"ampGain","n":0.6}` | set a parameter (normalised) |
| `{"t":"setv","id":"metroBpm","v":140}` | set a parameter (real value) |
| `{"t":"preset","i":6}` | load preset by index |
| `{"t":"step","d":1,"fav":false}` | next / previous preset (optionally favourites only) |
| `{"t":"fav"}` | toggle favourite for the current preset |
| `{"t":"mute","v":true}` | mute / unmute the output |
| `{"t":"loop","a":"press","k":0}` | looper: `press`, `clear`, `reamp` (track `k`), `transport`, `clearAll` |
| `{"t":"riff"}` | start / stop the riff recorder |

## Developing

RigSim can serve the files straight from disk, so you don't have to rebuild the exe after each change:

```
RigSim.exe --remote-dir "E:\path\to\RigSimWebRemote\web"
```

Then reload the page in the browser.

Other URL options:

- `?k=CODE` pre-fills the pairing code; the QR code uses it.
- `?tab=drums` opens a tab: `presets`, `pedals`, `amp`, `looper`, `drums` or `tools`.
- `?launcher` shows the hosted launcher screen locally.
- `?host=192.168.0.6:8765` connects to a RigSim at another address, for example when you open `index.html` from a local dev server.

RigSim's test suite (`RigSimTest`) checks the server itself: the WebSocket handshake, framing, pairing denial and messages in both directions.
