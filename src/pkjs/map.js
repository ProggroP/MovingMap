// Kartenaufbereitung auf dem Telefon: Projektion, Ausschnitt, Zuschneiden,
// Vereinfachen und Verpacken in das Binaerformat, das die Uhr zeichnet.
//
// Binaerformat (little endian), muss zu movingmap.c passen:
//   Kopf 14 Byte: u8 Version, u8 Flags, i16 Markierung x, i16 Markierung y,
//                 u16 Richtung in Grad (0xFFFF = keine), u16 Genauigkeit px,
//                 u16 Tracklaenge in 10 m, u16 Genauigkeit in m
//   Flags:        Bit 0 = Track wird gezeigt (Uhr zeigt dann die Laenge)
//   je Objekt:    u8 Klasse, u8 0, u16 Punktzahl n, erster Punkt als i16 x,
//                 i16 y, danach n-1 Punkte als Differenz i8 dx, i8 dy
// Die Objekte stehen in Zeichenreihenfolge (Klassennummer aufsteigend).

var FORMAT_VERSION = 3;
var HEADER_BYTES = 14;
var FLAG_TRACK = 1;
var EARTH_M = 40075016.686;      // Erdumfang am Aequator
var MAX_TILE_ZOOM = 14;          // OpenFreeMap liefert bis z14, darueber vergroessern
var MAX_TILES = 9;               // mehr Kacheln je Bild -> eine Zoomstufe groeber
var MARKER_Y = 0.42;             // eigene Position knapp ueber der Mitte, darunter die Uhr
var TRACK_FIT_W = 0.70;          // Track-Rahmen: Anteil der Breite (rund: Ecken fehlen)
var TRACK_FIT_H = 0.55;          // Anteil der Hoehe ueber der Uhr
var MIN_SPAN_M = 200;            // kleinster Ausschnitt, auch beim Track
var CLIP_MARGIN = 6;             // px ausserhalb des Bildschirms, damit Linienenden sauber sind
var SIMPLIFY_PX = 0.6;           // Douglas-Peucker-Toleranz in Bildschirmpixeln
var MIN_AREA_PX = 6;             // kleinere Flaechen lohnen nicht
var MAX_BYTES = 23000;           // Uhrpuffer ist 24000 (MAP_MAX)
var MAX_POINTS = 500;            // Zwischenspeicher der Uhr: 512 Punkte je Objekt

// Ab welcher Aufloesung (Meter je Pixel) eine Klasse wegfaellt. Ohne Grenze
// waere eine Stadt bei 5 km nur noch ein Gitter.
var MAX_MPP = {
    PATH: 6, SERVICE: 3, MINOR: 12, TERTIARY: 15, SECONDARY: 60,
    WATERWAY: 40, RAIL: 80
};

// Klassen = Zeichenreihenfolge auf der Uhr
var CLS = {
    GREEN: 1, WATER: 2, WATER_HOLE: 3, WATERWAY: 4, PATH: 5,
    MINOR: 6, MAJOR: 7, MOTORWAY: 8, RAIL: 9, TRACK: 10
};
// Was bei Platzmangel zuerst wegfaellt
var DROP_ORDER = [CLS.PATH, CLS.MINOR, CLS.WATERWAY, CLS.RAIL, CLS.GREEN, CLS.WATER_HOLE];

var LAYERS = { water: 1, landcover: 1, park: 1, waterway: 1, transportation: 1 };
var GREEN_COVER = { wood: 1, grass: 1 };   // grass umfasst auch Stadtparks

// OpenMapTiles-Schema -> Klasse
var ROAD_CLASS = {
    motorway: CLS.MOTORWAY, trunk: CLS.MOTORWAY,
    primary: CLS.MAJOR, secondary: CLS.MAJOR, tertiary: CLS.MAJOR,
    minor: CLS.MINOR, service: CLS.MINOR,
    track: CLS.PATH, path: CLS.PATH,
    rail: CLS.RAIL, transit: CLS.RAIL
};

function classify(layer, props, type, mpp) {
    if (layer === 'water') return type === 3 ? CLS.WATER : 0;
    if (layer === 'park') return type === 3 ? CLS.GREEN : 0;
    if (layer === 'landcover') return (type === 3 && GREEN_COVER[props['class']]) ? CLS.GREEN : 0;
    if (layer === 'waterway') return (type === 2 && mpp <= MAX_MPP.WATERWAY) ? CLS.WATERWAY : 0;
    if (layer === 'transportation') {
        if (type !== 2 || props.brunnel === 'tunnel') return 0;
        var c = props['class'], cls = ROAD_CLASS[c] || 0;
        if (cls === CLS.PATH && mpp > MAX_MPP.PATH) return 0;
        if (c === 'service' && mpp > MAX_MPP.SERVICE) return 0;
        if (cls === CLS.MINOR && mpp > MAX_MPP.MINOR) return 0;
        if (c === 'tertiary' && mpp > MAX_MPP.TERTIARY) return 0;
        if (c === 'secondary' && mpp > MAX_MPP.SECONDARY) return 0;
        if (cls === CLS.RAIL && mpp > MAX_MPP.RAIL) return 0;
        return cls;
    }
    return 0;
}

// ---- Projektion (Web Mercator, Welt = 0..1) --------------------------------

function toWorld(lat, lon) {
    var s = Math.sin(lat * Math.PI / 180);
    return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
}

// Weltbreite, die einer Strecke in Metern auf dieser Breite entspricht
function metersToWorld(m, lat) {
    return m / (EARTH_M * Math.cos(lat * Math.PI / 180));
}

// Ausschnitt bestimmen. Ergebnis: Weltkoordinate der linken oberen
// Bildschirmecke (ox, oy) und Massstab k (Pixel je Welteinheit).
function computeView(W, H, pos, scaleM, track) {
    var p = toWorld(pos.lat, pos.lon);
    var kMax = W / metersToWorld(MIN_SPAN_M, pos.lat);
    if (track && track.length > 0) {
        var minX = p[0], maxX = p[0], minY = p[1], maxY = p[1];
        for (var i = 0; i < track.length; i++) {
            var t = toWorld(track[i][0], track[i][1]);
            if (t[0] < minX) minX = t[0];
            if (t[0] > maxX) maxX = t[0];
            if (t[1] < minY) minY = t[1];
            if (t[1] > maxY) maxY = t[1];
        }
        var k = Math.min(W * TRACK_FIT_W / Math.max(maxX - minX, 1e-12),
                         H * TRACK_FIT_H / Math.max(maxY - minY, 1e-12), kMax);
        var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
        return { k: k, ox: cx - (W / 2) / k, oy: cy - (H * MARKER_Y) / k, W: W, H: H };
    }
    var k2 = W / metersToWorld(scaleM, pos.lat);
    return { k: k2, ox: p[0] - (W / 2) / k2, oy: p[1] - (H * MARKER_Y) / k2, W: W, H: H };
}

function screenOf(view, lat, lon) {
    var w = toWorld(lat, lon);
    return [(w[0] - view.ox) * view.k, (w[1] - view.oy) * view.k];
}

// Kacheln, die den Bildschirm abdecken, in passender Zoomstufe
function tilesFor(view) {
    var z = Math.round(Math.log(view.k / 256) / Math.LN2);
    z = Math.max(0, Math.min(MAX_TILE_ZOOM, z));
    for (;;) {
        var n = Math.pow(2, z);
        var x0 = Math.floor(view.ox * n), x1 = Math.floor((view.ox + view.W / view.k) * n);
        var y0 = Math.floor(view.oy * n), y1 = Math.floor((view.oy + view.H / view.k) * n);
        y0 = Math.max(0, y0); y1 = Math.min(n - 1, y1);
        if ((x1 - x0 + 1) * (y1 - y0 + 1) <= MAX_TILES || z === 0) {
            var list = [];
            for (var x = x0; x <= x1; x++) {
                for (var y = y0; y <= y1; y++) list.push({ z: z, x: ((x % n) + n) % n, y: y, wx: x });
            }
            return list;
        }
        z--;
    }
}

// ---- Geometrie im Bildschirmraum -------------------------------------------

// Liang-Barsky: Strecke auf Rechteck zuschneiden, null wenn ganz draussen
function clipSegment(x0, y0, x1, y1, r) {
    var t0 = 0, t1 = 1, dx = x1 - x0, dy = y1 - y0;
    var p = [-dx, dx, -dy, dy], q = [x0 - r.x0, r.x1 - x0, y0 - r.y0, r.y1 - y0];
    for (var i = 0; i < 4; i++) {
        if (p[i] === 0) { if (q[i] < 0) return null; }
        else {
            var t = q[i] / p[i];
            if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
            else { if (t < t0) return null; if (t < t1) t1 = t; }
        }
    }
    return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy, t0 > 0, t1 < 1];
}

// Linienzug zuschneiden; liefert Teilstuecke (flache Listen)
function clipLine(pts, r) {
    var out = [], cur = null;
    for (var i = 0; i + 3 < pts.length; i += 2) {
        var c = clipSegment(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], r);
        if (!c) { cur = null; continue; }
        if (!cur || c[4]) { cur = [c[0], c[1]]; out.push(cur); }
        cur.push(c[2], c[3]);
        if (c[5]) cur = null;
    }
    return out;
}

// Sutherland-Hodgman: Polygon auf Rechteck zuschneiden
function clipPolygon(pts, r) {
    var edges = [
        function(x, y) { return x >= r.x0; }, function(x, y) { return x <= r.x1; },
        function(x, y) { return y >= r.y0; }, function(x, y) { return y <= r.y1; }
    ];
    var cut = [
        function(ax, ay, bx, by) { var t = (r.x0 - ax) / (bx - ax); return [r.x0, ay + t * (by - ay)]; },
        function(ax, ay, bx, by) { var t = (r.x1 - ax) / (bx - ax); return [r.x1, ay + t * (by - ay)]; },
        function(ax, ay, bx, by) { var t = (r.y0 - ay) / (by - ay); return [ax + t * (bx - ax), r.y0]; },
        function(ax, ay, bx, by) { var t = (r.y1 - ay) / (by - ay); return [ax + t * (bx - ax), r.y1]; }
    ];
    var poly = pts;
    for (var e = 0; e < 4 && poly.length >= 6; e++) {
        var inside = edges[e], res = [], n = poly.length;
        for (var i = 0; i < n; i += 2) {
            var ax = poly[i], ay = poly[i + 1];
            var bx = poly[(i + 2) % n], by = poly[(i + 3) % n];
            var ain = inside(ax, ay), bin = inside(bx, by);
            if (ain) res.push(ax, ay);
            if (ain !== bin) { var c = cut[e](ax, ay, bx, by); res.push(c[0], c[1]); }
        }
        poly = res;
    }
    return poly;
}

// Douglas-Peucker auf flacher Liste
function simplify(pts, tol) {
    var n = pts.length / 2;
    if (n <= 2) return pts;
    var keep = new Array(n), stack = [0, n - 1], tol2 = tol * tol;
    keep[0] = keep[n - 1] = true;
    while (stack.length) {
        var last = stack.pop(), first = stack.pop();
        var ax = pts[first * 2], ay = pts[first * 2 + 1], bx = pts[last * 2], by = pts[last * 2 + 1];
        var dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, maxD = -1, idx = -1;
        for (var i = first + 1; i < last; i++) {
            var px = pts[i * 2] - ax, py = pts[i * 2 + 1] - ay, d;
            if (len2 === 0) d = px * px + py * py;
            else {
                var cr = px * dy - py * dx;
                d = cr * cr / len2;
            }
            if (d > maxD) { maxD = d; idx = i; }
        }
        if (maxD > tol2) { keep[idx] = true; stack.push(first, idx, idx, last); }
    }
    var out = [];
    for (var j = 0; j < n; j++) if (keep[j]) out.push(pts[j * 2], pts[j * 2 + 1]);
    return out;
}

// Auf ganze Pixel runden, doppelte Punkte entfernen
function roundPts(pts) {
    var out = [], lx = null, ly = null;
    for (var i = 0; i < pts.length; i += 2) {
        var x = Math.round(pts[i]), y = Math.round(pts[i + 1]);
        if (x !== lx || y !== ly) { out.push(x, y); lx = x; ly = y; }
    }
    return out;
}

// Lange Spruenge in Zwischenpunkte zerlegen, damit jede Differenz in i8 passt
function densify(pts) {
    var out = [pts[0], pts[1]];
    for (var i = 2; i < pts.length; i += 2) {
        var lx = out[out.length - 2], ly = out[out.length - 1];
        var dx = pts[i] - lx, dy = pts[i + 1] - ly;
        var steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 127);
        for (var k = 1; k < steps; k++) out.push(lx + Math.round(dx * k / steps), ly + Math.round(dy * k / steps));
        out.push(pts[i], pts[i + 1]);
    }
    return out;
}

// Linie in Stuecke mit hoechstens MAX_POINTS Punkten (ein Punkt Ueberlappung)
function splitLine(pts, cls, out) {
    var step = (MAX_POINTS - 1) * 2;
    for (var i = 0; i + 2 < pts.length; i += step) out.push({ cls: cls, pts: pts.slice(i, i + step + 2) });
}

// Flaeche so lange vereinfachen, bis sie in den Zwischenspeicher passt
function pushPolygon(poly, cls, out) {
    var tol = SIMPLIFY_PX;
    poly = densify(poly);
    while (poly.length / 2 > MAX_POINTS && tol < 16) {
        tol *= 2;
        poly = densify(roundPts(simplify(poly, tol)));
    }
    if (poly.length / 2 <= MAX_POINTS) out.push({ cls: cls, pts: poly });
}

function area(pts) {
    var a = 0, n = pts.length;
    for (var i = 0; i < n; i += 2) {
        var j = (i + 2) % n;
        a += pts[i] * pts[j + 1] - pts[j] * pts[i + 1];
    }
    return a / 2;
}

// ---- Aufbau ----------------------------------------------------------------

// tiles: Liste { z, x, y, wx, data } mit data = Ergebnis von mvt.decode
function buildFeatures(view, tiles, trackPts, lat) {
    var r = { x0: -CLIP_MARGIN, y0: -CLIP_MARGIN, x1: view.W + CLIP_MARGIN, y1: view.H + CLIP_MARGIN };
    var feats = [];
    var mpp = 1 / (view.k * metersToWorld(1, lat));

    tiles.forEach(function(t) {
        if (!t.data) return;
        var n = Math.pow(2, t.z);
        Object.keys(t.data).forEach(function(lname) {
            var layer = t.data[lname];
            var s = view.k / n / layer.extent;
            var bx = (t.wx / n - view.ox) * view.k, by = (t.y / n - view.oy) * view.k;
            layer.features.forEach(function(f) {
                var cls = classify(lname, f.props, f.type, mpp);
                if (!cls) return;
                f.rings.forEach(function(ring) {
                    var sp = new Array(ring.length);
                    for (var i = 0; i < ring.length; i += 2) {
                        sp[i] = bx + ring[i] * s;
                        sp[i + 1] = by + ring[i + 1] * s;
                    }
                    if (f.type === 3) {
                        var a = area(sp);
                        var c = cls;
                        if (a < 0) {             // Loch (Insel); nur bei Wasser gezeichnet
                            if (cls !== CLS.WATER) return;
                            c = CLS.WATER_HOLE;
                        }
                        var poly = roundPts(simplify(clipPolygon(sp, r), SIMPLIFY_PX));
                        if (poly.length >= 6 && Math.abs(area(poly)) >= MIN_AREA_PX) pushPolygon(poly, c, feats);
                    } else {
                        clipLine(sp, r).forEach(function(part) {
                            var line = roundPts(simplify(part, SIMPLIFY_PX));
                            if (line.length >= 4) splitLine(densify(line), cls, feats);
                        });
                    }
                });
            });
        });
    });

    if (trackPts && trackPts.length >= 4) {
        clipLine(trackPts, r).forEach(function(part) {
            var line = roundPts(simplify(part, SIMPLIFY_PX));
            if (line.length >= 4) splitLine(densify(line), CLS.TRACK, feats);
        });
    }
    return feats;
}

function featBytes(f) { return 8 + (f.pts.length - 2); }

// Zeichenreihenfolge herstellen und auf MAX_BYTES kuerzen
function fitBudget(feats) {
    feats.sort(function(a, b) { return a.cls - b.cls; });
    var total = HEADER_BYTES, perClass = {};
    feats.forEach(function(f) {
        var b = featBytes(f);
        total += b;
        perClass[f.cls] = (perClass[f.cls] || 0) + b;
    });
    var dropped = {};
    for (var i = 0; i < DROP_ORDER.length && total > MAX_BYTES; i++) {
        var c = DROP_ORDER[i];
        if (perClass[c]) { dropped[c] = true; total -= perClass[c]; }
    }
    var out = [], used = HEADER_BYTES;
    feats.forEach(function(f) {
        if (dropped[f.cls]) return;
        var b = featBytes(f);
        if (used + b > MAX_BYTES) return;
        out.push(f);
        used += b;
    });
    return { feats: out, dropped: Object.keys(dropped) };
}

function encode(header, feats) {
    var size = HEADER_BYTES;
    feats.forEach(function(f) { size += featBytes(f); });
    var buf = new Uint8Array(size), dv = new DataView(buf.buffer), o = 0;
    dv.setUint8(o, FORMAT_VERSION); o += 1;
    dv.setUint8(o, header.flags || 0); o += 1;
    dv.setInt16(o, header.mx, true); o += 2;
    dv.setInt16(o, header.my, true); o += 2;
    dv.setUint16(o, header.heading === null ? 0xFFFF : header.heading, true); o += 2;
    dv.setUint16(o, Math.min(0xFFFE, header.accPx), true); o += 2;
    dv.setUint16(o, Math.min(0xFFFF, Math.round((header.trackM || 0) / 10)), true); o += 2;
    dv.setUint16(o, Math.min(0xFFFF, header.accM || 0), true); o += 2;
    feats.forEach(function(f) {
        var n = f.pts.length / 2;
        dv.setUint8(o, f.cls); dv.setUint8(o + 1, 0); dv.setUint16(o + 2, n, true); o += 4;
        dv.setInt16(o, f.pts[0], true); dv.setInt16(o + 2, f.pts[1], true); o += 4;
        for (var i = 2; i < f.pts.length; i++) {
            dv.setInt8(o, f.pts[i] - f.pts[i - 2]); o += 1;
        }
    });
    return buf;
}

module.exports = {
    LAYERS: LAYERS,
    toWorld: toWorld,
    FLAG_TRACK: FLAG_TRACK,
    computeView: computeView,
    screenOf: screenOf,
    metersToWorld: metersToWorld,
    tilesFor: tilesFor,
    buildFeatures: buildFeatures,
    fitBudget: fitBudget,
    encode: encode
};
