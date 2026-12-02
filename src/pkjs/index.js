// PebbleKit JS fuer Moving Map.
//
// Ablauf: Uhr fragt im eingestellten Takt an (REQUEST) -> Standort holen ->
// Track fortschreiben -> Ausschnitt bestimmen -> fehlende Vektorkacheln von
// OpenFreeMap laden (Cache im Speicher) -> zuschneiden, vereinfachen ->
// Binaerpuffer in Stuecken an die Uhr.

var Clay = require('@rebble/clay');
var clayConfig = require('./config');
var mvt = require('./mvt');
var map = require('./map');

var clay = new Clay(clayConfig);

// ---- Konstanten ------------------------------------------------------------
var TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
var TILEJSON_MAX_AGE_MS = 24 * 3600 * 1000;   // Kachel-URL enthaelt eine Versionsnummer
var TILE_TIMEOUT_MS = 20000;
var TILE_CACHE_MAX = 12;
var CHUNK_BYTES = 4000;                       // Uhr-Inbox ist 4200
var SEND_DELAY_MS = 1500;                     // nach Clay, damit sich nichts ueberholt
var TRACK_KEY = 'mm_track';
var TRACK_MIN_STEP_M = 15;                    // kleinere Bewegungen sind GPS-Rauschen
var TRACK_MAX_ACC_M = 40;                     // ungenauere Fixe nicht in den Track
var FIX_MAX_AGE_MS = 90 * 1000;               // aeltere (zwischengespeicherte) Fixe auch nicht
var TRACK_MAX_SPEED_MS = 70;                  // ~250 km/h, schneller ist ein Ortungsfehler
var SPIKE_RATIO = 2.5;                        // Ausreisser: Umweg ueber B 2,5x so lang wie A-C
var SPIKE_MIN_M = 30;
var SPIKE_ACC_M = 20;                         // ... und B ungenauer als das
var SPIKE_SPEED_MS = 12;                      // ... oder Umweg schneller als ~43 km/h
var TRACK_MAX_POINTS = 1500;
var HEADING_MAX_AGE_MS = 20 * 60 * 1000;      // Richtung nur aus frischer Bewegung
var GEO_TIMEOUT_MS = 30000;
var GEO_MAX_AGE_MS = 30000;                   // hoechstens; bei kurzen Intervallen die Haelfte davon
var UPDATE_S_DEFAULT = 300;
// Karte nur neu schicken, wenn sich sichtbar etwas geaendert hat. Bei 5 s
// Takt waeren das sonst alle paar Sekunden rund 8 KB ueber Bluetooth.
var RESEND_SHIFT_PX = 3;                      // Karte um so viele Pixel verschoben
var RESEND_HEADING_DEG = 15;
var RESEND_ACC_PX = 3;
var RESEND_MAX_AGE_MS = 5 * 60 * 1000;        // sonst spaetestens nach dieser Zeit

var SCREEN = { emery: [200, 228], gabbro: [260, 260], chalk: [180, 180] };
var DEFAULT_SCREEN = [144, 168];

// Nur im Emulator: Ohne `pebble emu-set-location` raet er den Ort ueber die
// IP-Adresse (Genauigkeit dann 1000 m) oder scheitert. In beiden Faellen eine
// feste Demo-Position im Hamburger Stadtpark samt kurzem Track nehmen, damit
// Tests und Store-Screenshots eine sinnvolle Karte zeigen. Auf einem echten
// Telefon greift das nie.
var EMU_IP_GUESS_M = 1000;
var DEMO_POS = { lat: 53.5948, lon: 10.0210, acc: 8 };
var DEMO_TRACK = [
    [53.5935, 10.0080], [53.5945, 10.0115], [53.5955, 10.0150], [53.5962, 10.0190],
    [53.5965, 10.0230], [53.5972, 10.0262], [53.5975, 10.0290], [53.5968, 10.0315],
    [53.5960, 10.0330], [53.5950, 10.0305], [53.5945, 10.0280], [53.5946, 10.0245],
    [53.5948, 10.0210]
];

// ---- Zustand ---------------------------------------------------------------
var screenW = null, screenH = null;
var tileUrl = null;
var tileCache = {};      // "z/x/y" -> decodierte Kachel
var tileOrder = [];      // fuer das Verdraengen der aeltesten
var busy = false, pending = false, busySince = 0;
var lastSent = null;     // Merkmale der zuletzt geschickten Karte
var BUSY_TIMEOUT_MS = 90000;

// ---- Einstellungen ---------------------------------------------------------
function settings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem('clay-settings')) || {}; } catch (e) { s = {}; }
    var scale = parseInt(s.MAP_SCALE, 10);
    var upd = parseInt(s.UPDATE_SECS, 10);
    if (!(upd > 0)) upd = parseInt(s.INTERVAL, 10) * 60;     // Einstellung aus 0.1/0.2 (Minuten)
    return {
        scaleM: scale > 0 ? scale : 1000,
        updateS: upd > 0 ? upd : UPDATE_S_DEFAULT,
        showTrack: s.SHOW_TRACK === true || s.SHOW_TRACK === 1 || s.SHOW_TRACK === 'true'
    };
}

function screenSize() {
    if (screenW && screenH) return [screenW, screenH];
    try {
        var info = Pebble.getActiveWatchInfo();
        if (info && SCREEN[info.platform]) return SCREEN[info.platform];
    } catch (e) { /* aeltere App ohne getActiveWatchInfo */ }
    return DEFAULT_SCREEN;
}

// ---- Track seit Mitternacht ------------------------------------------------
function today() {
    var d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function distM(a, b) {
    var R = 6371000, toR = Math.PI / 180;
    var dLat = (b[0] - a[0]) * toR, dLon = (b[1] - a[1]) * toR;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
}

function bearing(a, b) {
    var toR = Math.PI / 180;
    var y = Math.sin((b[1] - a[1]) * toR) * Math.cos(b[0] * toR);
    var x = Math.cos(a[0] * toR) * Math.sin(b[0] * toR) -
            Math.sin(a[0] * toR) * Math.cos(b[0] * toR) * Math.cos((b[1] - a[1]) * toR);
    return (Math.round(Math.atan2(y, x) / toR) + 360) % 360;
}

function loadTrack() {
    var t = null;
    try { t = JSON.parse(localStorage.getItem(TRACK_KEY)); } catch (e) { t = null; }
    if (!t || t.day !== today() || !t.pts) t = { day: today(), pts: [] };
    return t;
}

// Taugt der Fix fuer den Track? Grob ungenaue und veraltete Positionen (das
// Telefon liefert im Hintergrund gern eine zwischengespeicherte) zeichnen
// sonst Spruenge.
function trackable(pos, now) {
    return pos.acc <= TRACK_MAX_ACC_M && now - (pos.ts || now) <= FIX_MAX_AGE_MS;
}

// Einzelner Ausreisser B zwischen A und C: weit weg und sofort zurueck, dabei
// entweder selbst ungenau oder nur mit unrealistischem Tempo erreichbar.
// Echte Abstecher (Sackgasse hin und zurueck) bleiben, weil sie genau und
// langsam sind.
function isSpike(a, b, c) {
    var via = distM(a, b) + distM(b, c);
    if (via < SPIKE_RATIO * Math.max(distM(a, c), SPIKE_MIN_M)) return false;
    var speed = via / Math.max(1, (c[2] - a[2]) / 1000);
    return (b[3] || 0) > SPIKE_ACC_M || speed > SPIKE_SPEED_MS;
}

// Fix in den Track; liefert Bewegungsrichtung (oder null), Punkte und ob der
// aktuelle Fix als Trackende taugt
function recordFix(pos) {
    var t = loadTrack(), now = Date.now(), cur = [pos.lat, pos.lon, now, Math.round(pos.acc)];
    var last = t.pts.length ? t.pts[t.pts.length - 1] : null;
    var heading = null, good = trackable(pos, now), changed = false;

    if (good && last && distM(last, cur) / Math.max(1, (now - last[2]) / 1000) > TRACK_MAX_SPEED_MS) {
        good = false;                                   // Sprung schneller als jedes Verkehrsmittel
    }
    if (good && (!last || distM(last, cur) >= Math.max(TRACK_MIN_STEP_M, pos.acc))) {
        if (t.pts.length >= 2 && isSpike(t.pts[t.pts.length - 2], last, cur)) {
            t.pts.pop();
            last = t.pts[t.pts.length - 1];
        }
        if (last && now - last[2] <= HEADING_MAX_AGE_MS) heading = bearing(last, cur);
        t.pts.push(cur);
        if (t.pts.length > TRACK_MAX_POINTS) {
            t.pts = t.pts.filter(function(p, i) { return i % 2 === 0 || i === t.pts.length - 1; });
        }
        changed = true;
    } else if (last && t.pts.length >= 2) {
        // Stillstand oder unbrauchbarer Fix: letzte Richtung behalten, solange sie frisch ist
        var prev = t.pts[t.pts.length - 2];
        if (now - last[2] <= HEADING_MAX_AGE_MS) heading = bearing(prev, last);
    }
    if (changed) localStorage.setItem(TRACK_KEY, JSON.stringify(t));
    return { heading: heading, pts: t.pts, good: good };
}

// ---- Kacheln ---------------------------------------------------------------
function xhr(url, type, cb) {
    var req = new XMLHttpRequest();
    req.open('GET', url, true);
    req.responseType = type;
    req.timeout = TILE_TIMEOUT_MS;
    req.onload = function() {
        if (req.status === 200) cb(null, req.response);
        else cb(new Error('HTTP ' + req.status));
    };
    req.onerror = function() { cb(new Error('network')); };
    req.ontimeout = function() { cb(new Error('timeout')); };
    req.send();
}

function withTileUrl(cb) {
    if (tileUrl) return cb(null, tileUrl);
    try {
        var c = JSON.parse(localStorage.getItem('mm_tilejson'));
        if (c && c.url && Date.now() - c.t < TILEJSON_MAX_AGE_MS) { tileUrl = c.url; return cb(null, tileUrl); }
    } catch (e) { /* neu holen */ }
    xhr(TILEJSON_URL, 'text', function(err, body) {
        if (err) return cb(err);
        try {
            var j = typeof body === 'string' ? JSON.parse(body) : body;
            tileUrl = j.tiles[0];
            localStorage.setItem('mm_tilejson', JSON.stringify({ url: tileUrl, t: Date.now() }));
            cb(null, tileUrl);
        } catch (e) { cb(e); }
    });
}

function remember(key, data) {
    tileCache[key] = data;
    tileOrder.push(key);
    while (tileOrder.length > TILE_CACHE_MAX) delete tileCache[tileOrder.shift()];
}

function loadTiles(list, cb) {
    withTileUrl(function(err, url) {
        if (err) return cb(err);
        var open = 0, failed = null;
        list.forEach(function(t) {
            var key = t.z + '/' + t.x + '/' + t.y;
            if (tileCache[key]) { t.data = tileCache[key]; return; }
            open++;
            var u = url.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y);
            xhr(u, 'arraybuffer', function(e, buf) {
                if (e) {
                    failed = e;
                    if (/HTTP 404/.test(e.message)) {          // Version veraltet
                        tileUrl = null;
                        localStorage.removeItem('mm_tilejson');
                    }
                } else {
                    try {
                        t.data = mvt.decode(new Uint8Array(buf), map.LAYERS);
                        remember(key, t.data);
                    } catch (ex) { failed = ex; }
                }
                if (--open === 0) cb(null, failed);
            });
        });
        if (open === 0) cb(null, null);
    });
}

// ---- An die Uhr senden ------------------------------------------------------
function sendBuffer(buf, done) {
    var off = 0;
    function next() {
        if (off >= buf.length) return done(true);
        var end = Math.min(buf.length, off + CHUNK_BYTES);
        var msg = { MAP_TOTAL: buf.length, MAP_OFFSET: off, MAP_DATA: Array.prototype.slice.call(buf.subarray(off, end)) };
        Pebble.sendAppMessage(msg, function() { off = end; next(); },
            function() { console.log('map: chunk ' + off + ' refused'); done(false); });
    }
    next();
}

// ---- Hauptablauf ------------------------------------------------------------
function update() {
    // Haengt ein Lauf (Standort- oder Sende-Callback kam nie), nach
    // BUSY_TIMEOUT_MS trotzdem neu anfangen
    if (busy && Date.now() - busySince < BUSY_TIMEOUT_MS) { pending = true; return; }
    busy = true;
    busySince = Date.now();
    pending = false;
    navigator.geolocation.getCurrentPosition(function(p) {
        if (isEmulator() && p.coords.accuracy >= EMU_IP_GUESS_M) return build(DEMO_POS, true);
        build({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || 50,
                ts: p.timestamp || Date.now() }, false);
    }, function(err) {
        if (isEmulator()) return build(DEMO_POS, true);
        console.log('location unavailable: ' + (err && err.message ? err.message : 'no reason given'));
        finish();
    }, {
        enableHighAccuracy: true,
        maximumAge: Math.min(GEO_MAX_AGE_MS, settings().updateS * 500),
        timeout: GEO_TIMEOUT_MS
    });
}

function isEmulator() {
    try { return /^qemu/.test(Pebble.getActiveWatchInfo().model); } catch (e) { return false; }
}

function build(pos, demo) {
    var s = settings(), size = screenSize(), W = size[0], H = size[1];
    var rec = recordFix(pos);
    var track = demo ? DEMO_TRACK : rec.pts;
    var heading = rec.heading;
    var endsTrack = demo || rec.good;
    if (demo) heading = bearing(DEMO_TRACK[DEMO_TRACK.length - 2], DEMO_TRACK[DEMO_TRACK.length - 1]);

    var view = map.computeView(W, H, pos, s.scaleM, s.showTrack ? track : null);
    var sig = {
        key: [W, H, s.scaleM, s.showTrack, track.length].join('/'),
        world: map.toWorld(pos.lat, pos.lon), k: view.k, heading: heading,
        accPx: map.metersToWorld(pos.acc, pos.lat) * view.k, t: Date.now()
    };
    if (unchanged(lastSent, sig)) { console.log('map: unchanged, not sent'); return finish(); }
    var tiles = map.tilesFor(view);
    var t0 = Date.now();
    loadTiles(tiles, function(err, partial) {
        if (err) { console.log('map: tiles unavailable: ' + err.message); return finish(); }
        if (partial) console.log('map: some tiles missing: ' + partial.message);

        var trackPts = null;
        if (s.showTrack && track.length) {
            trackPts = [];
            track.forEach(function(q) {
                var sp = map.screenOf(view, q[0], q[1]);
                trackPts.push(sp[0], sp[1]);
            });
            if (endsTrack) {                     // unbrauchbaren Fix nicht als Linie anhaengen
                var cur = map.screenOf(view, pos.lat, pos.lon);
                trackPts.push(cur[0], cur[1]);
            }
        }
        var fit = map.fitBudget(map.buildFeatures(view, tiles, trackPts, pos.lat));
        var m = map.screenOf(view, pos.lat, pos.lon);
        var buf = map.encode({
            flags: s.showTrack ? map.FLAG_TRACK : 0,
            mx: Math.round(m[0]), my: Math.round(m[1]),
            heading: heading,
            accPx: Math.round(map.metersToWorld(pos.acc, pos.lat) * view.k),
            accM: Math.round(pos.acc),
            trackM: trackLength(track, endsTrack ? pos : null)
        }, fit.feats);
        console.log('map: z' + tiles[0].z + ' ' + tiles.length + ' tiles, ' + fit.feats.length +
                    ' features, ' + buf.length + ' bytes, ' + (Date.now() - t0) + ' ms' +
                    (fit.dropped.length ? ', dropped classes ' + fit.dropped.join(',') : ''));
        sendBuffer(buf, function(ok) {
            lastSent = ok ? sig : null;
            finish();
        });
    });
}

// Wuerde die neue Karte genauso aussehen wie die zuletzt geschickte?
function unchanged(a, b) {
    if (!a || a.key !== b.key || b.t - a.t > RESEND_MAX_AGE_MS) return false;
    var shift = Math.sqrt(Math.pow(b.world[0] - a.world[0], 2) + Math.pow(b.world[1] - a.world[1], 2)) * b.k;
    if (shift >= RESEND_SHIFT_PX || Math.abs(b.accPx - a.accPx) >= RESEND_ACC_PX) return false;
    if ((a.heading === null) !== (b.heading === null)) return false;
    if (a.heading !== null) {
        var d = Math.abs(a.heading - b.heading) % 360;
        if (Math.min(d, 360 - d) >= RESEND_HEADING_DEG) return false;
    }
    return true;
}

// Laenge des Tracks in Metern, bis zur aktuellen Position
function trackLength(track, pos) {
    var m = 0;
    for (var i = 1; i < track.length; i++) m += distM(track[i - 1], track[i]);
    if (track.length && pos) m += distM(track[track.length - 1], [pos.lat, pos.lon]);
    return Math.round(m);
}

// Schalter "Start a new track": Track loeschen und den Schalter in Clays
// gespeicherten Werten zuruecknehmen, damit er nicht beim naechsten Oeffnen
// der Einstellungen noch an ist und erneut loescht
function handleTrackReset() {
    var s;
    try { s = JSON.parse(localStorage.getItem('clay-settings')) || {}; } catch (e) { return; }
    if (s.RESET_TRACK !== true && s.RESET_TRACK !== 1 && s.RESET_TRACK !== 'true') return;
    localStorage.removeItem(TRACK_KEY);
    s.RESET_TRACK = false;
    localStorage.setItem('clay-settings', JSON.stringify(s));
    console.log('track: reset');
}

function finish() {
    busy = false;
    if (pending) setTimeout(update, 0);
}

// Bis 0.2.0 hiess die Einstellung INTERVAL und zaehlte Minuten. Einmal
// umschreiben, damit Clays Seite den bisherigen Wert anzeigt.
function migrateSettings() {
    var s;
    try { s = JSON.parse(localStorage.getItem('clay-settings')); } catch (e) { return; }
    if (!s || s.UPDATE_SECS !== undefined || s.INTERVAL === undefined) return;
    var min = parseInt(s.INTERVAL, 10);
    s.UPDATE_SECS = String(min > 0 ? min * 60 : UPDATE_S_DEFAULT);
    delete s.INTERVAL;
    localStorage.setItem('clay-settings', JSON.stringify(s));
}

Pebble.addEventListener('ready', function() {
    migrateSettings();
    lastSent = null;
    update();
});

Pebble.addEventListener('appmessage', function(e) {
    var p = e.payload || {};
    if (p.REQ_W && p.REQ_H) { screenW = p.REQ_W; screenH = p.REQ_H; }
    if (p.REQUEST !== undefined) update();
});

// Feuert nach Clays Handler; Ausschnitt oder Track koennen sich geaendert haben
Pebble.addEventListener('webviewclosed', function(e) {
    if (e && e.response && e.response !== 'CANCELLED') {
        handleTrackReset();
        lastSent = null;                     // neue Einstellungen: Karte auf jeden Fall schicken
        setTimeout(update, SEND_DELAY_MS);
    }
});
