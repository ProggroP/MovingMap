# Moving Map

*A live street map of where you are, with the time on top.*

<img src="screenshots/shot_emery_city.png" alt="Emery"> <img src="screenshots/shot_gabbro_track.png" alt="Gabbro with track">

**Work in progress.** A Pebble watchface (v0.3.0) for Pebble Time 2 (emery) and Pebble Round 2 (gabbro).
The phone looks up your position, fetches OpenStreetMap vector tiles from
[OpenFreeMap](https://openfreemap.org) and sends the watch a ready-to-draw
map: roads, paths, parks, forests, rivers and lakes, an arrow for your
position and heading, today's steps at the top and the time at the bottom.

Get it from the [Repebble App Store](https://apps.rePebble.com/fe03764e69654fa7a0c45d81).

## Settings

- **Update position every**: 5, 15 or 30 seconds, or 1, 5 or 15 minutes (default 5 minutes). Shorter intervals give a closer track but use more battery; the second intervals are meant for walks, runs and rides.
- **Map width**: 200 m to 50 km across the screen (default 1 km). Ignored while the track is shown.
- **Show today's track**: draws the route since midnight, fits the map to it and shows its length next to the steps. Kilometres or miles follow the watch's unit setting.
- **Start a new track**: clears today's track on save and switches itself off again.

## How it works

| Part | Job |
|---|---|
| `src/pkjs/index.js` | Location, track since midnight (phone `localStorage`), tile download and cache, sending to the watch in 4000-byte chunks |
| `src/pkjs/mvt.js` | Small Mapbox Vector Tile decoder, reads only the layers the map needs |
| `src/pkjs/map.js` | Web Mercator projection, view and tile zoom, clipping, Douglas-Peucker simplification, scale-dependent filters, binary encoding |
| `src/c/movingmap.c` | Draws the buffer (filled areas, cased roads, track, arrow) and the halo text |

The buffer format is documented at the top of `map.js`: a 12-byte header
(marker position, heading, accuracy, track length) followed by features as
a first point plus 8-bit deltas. The watch keeps at most 24 000 bytes, and
the phone drops paths, minor roads and so on when a dense city does not fit.

Tile zoom follows the map width (z14 down to about z9). Tiles are cached in
memory on the phone, so walking within the same area costs no data. A dense
city tile at z14 is up to about 240 KB.

## Building

Requires the [Pebble SDK](https://developer.repebble.com/sdk/).

```bash
pebble build
pebble emu-set-location 53.5948 10.0210 --emulator gabbro   # optional
pebble install --emulator gabbro
```

If location fails in the emulator, the phone code falls back to a demo
position with a short track in Hamburg's Stadtpark, which the store
screenshots use.

## Release notes

### 0.3.0

Position updates every 5, 15 or 30 seconds for walks and rides, in addition to 1, 5 and 15 minutes. At short intervals the map is only resent when it visibly changes, to save battery. Your previous interval is kept.

### 0.2.0

Stronger map colours that stay visible with the backlight. The track now skips inaccurate, outdated and implausible positions instead of drawing jumps. Poor location accuracy is shown next to the date.

### 0.1.0

First test version: moving street map, position arrow, steps, today's track with length and reset.

## Status

- Published as 0.3.0 (work in progress) on 02.12.2026: https://apps.rePebble.com/fe03764e69654fa7a0c45d81
- Prototype; it works in the emulator for both platforms. On a real phone and watch (01.12.2026), the first map loads and draws, so location and binary tile download (`responseType: 'arraybuffer'`) work in the new Pebble app.
- First walk with 0.1.0 (5-minute interval): the map followed along in the background, but the track had a jump caused by one bad position, and pastel colours vanished under the backlight. 0.2.0 addresses both:
  - Track points need an accuracy of 40 m or better and must be at most 90 s old. Jumps faster than about 250 km/h are ignored. A single outlier that goes out and straight back is removed afterwards if it was inaccurate (worse than 20 m) or would need more than about 43 km/h.
  - If the accuracy is worse than 25 m, it is shown next to the date (for example "Tue 01 ±45 m").
- Second walk with 0.2.0 at 1 minute (02.12.2026): 7.6 km, clean track without jumps, no noticeable battery drain on watch or phone.
- 0.3.0 adds 5/15/30-second intervals. Below one minute the watch polls with an `AppTimer`, at one minute and above with the minute tick. The setting is now `UPDATE_SECS` in seconds; the old `INTERVAL` (minutes) is migrated on the watch (`persist` size check) and on the phone (`clay-settings` on `ready`). The phone asks for fixes at most half an interval old and resends the map only if it moved by 3 px or more, the heading turned by 15° or more, the accuracy ring changed, the track grew, or 5 minutes passed. Each skip logs `map: unchanged, not sent`.
- Open question: are 5 to 30 seconds reliable in the background, especially on iOS, and what do they cost in battery?
- Emulator: since pebble-tool 5.3 it guesses a location from the IP address (accuracy 1000 m); the phone code then uses the demo position as well.
- The emulator defaults to imperial units, so the store screenshots show miles. Its localStorage gets cut off after a hard kill (see `docs/emulator.md`), which is an emulator-only effect.
- Not yet: street names, dashed trails, holes in forests (only lakes get their islands), a staleness hint when the map is old, offline cache across restarts of the phone app.
- Dense cities at 5 to 20 km still hit the byte budget; the phone then drops green areas and waterways (see the `map:` log line).

## License

MIT, see [LICENSE](LICENSE). Map: OpenFreeMap © OpenMapTiles Data from OpenStreetMap (ODbL). This exact wording is what OpenFreeMap's terms require for non-MapLibre clients.
