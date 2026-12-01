// Minimaler Decoder fuer Mapbox Vector Tiles (Protobuf, Spezifikation v2).
// Bewusst ohne Fremdbibliothek: nur die Teile, die die Karte braucht.
// Ergebnis: { layerName: { extent, features: [{ type, props, rings }] } }
// rings ist eine Liste flacher Koordinatenlisten [x0, y0, x1, y1, ...] in
// Kachelkoordinaten (0..extent, y nach unten).

function Reader(buf) {
    this.buf = buf;
    this.pos = 0;
}

Reader.prototype.varint = function() {
    var buf = this.buf, result = 0, shift = 0, b;
    do {
        b = buf[this.pos++];
        if (shift < 28) result |= (b & 0x7f) << shift;
        else result += (b & 0x7f) * Math.pow(2, shift);
        shift += 7;
    } while (b & 0x80);
    return result;
};

Reader.prototype.skip = function(wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) { var n = this.varint(); this.pos += n; }
    else if (wire === 5) this.pos += 4;
    else throw new Error('unknown wire type ' + wire);
};

Reader.prototype.string = function(end) {
    var buf = this.buf, s = '', esc = false;
    for (var i = this.pos; i < end; i++) {
        var c = buf[i];
        if (c < 0x80) s += String.fromCharCode(c);
        else { s += '%' + (c < 16 ? '0' : '') + c.toString(16); esc = true; }
    }
    this.pos = end;
    if (esc) {
        try { s = decodeURIComponent(s); } catch (e) { /* Rohform behalten */ }
    }
    return s;
};

function zigzag(n) {
    return (n >>> 1) ^ -(n & 1);
}

function readValue(r, end) {
    var v = null;
    while (r.pos < end) {
        var tag = r.varint(), field = tag >> 3, wire = tag & 7;
        if (field === 1 && wire === 2) { var len = r.varint(); v = r.string(r.pos + len); }
        else if ((field === 4 || field === 5) && wire === 0) v = r.varint();
        else if (field === 6 && wire === 0) v = zigzag(r.varint());
        else if (field === 7 && wire === 0) v = r.varint() !== 0;
        else r.skip(wire);
    }
    return v;
}

function readPacked(r) {
    var len = r.varint(), end = r.pos + len, out = [];
    while (r.pos < end) out.push(r.varint());
    return out;
}

function decodeGeometry(geom) {
    var rings = [], ring = null, x = 0, y = 0, i = 0;
    while (i < geom.length) {
        var cmd = geom[i++], id = cmd & 7, count = cmd >> 3;
        if (id === 1 || id === 2) {
            for (var c = 0; c < count; c++) {
                x += zigzag(geom[i++]);
                y += zigzag(geom[i++]);
                if (id === 1) { ring = []; rings.push(ring); }
                ring.push(x, y);
            }
        } else if (id === 7) {
            if (ring && ring.length >= 2) ring.push(ring[0], ring[1]);
        } else {
            break;
        }
    }
    return rings;
}

function readLayer(r, end, wanted) {
    var name = '', extent = 4096, keys = [], values = [], raw = [];
    while (r.pos < end) {
        var tag = r.varint(), field = tag >> 3, wire = tag & 7;
        if (field === 1 && wire === 2) {
            var l1 = r.varint();
            name = r.string(r.pos + l1);
            if (!wanted[name]) return null;   // Name steht ueblicherweise vorn
        }
        else if (field === 2 && wire === 2) {
            var l2 = r.varint();
            raw.push(r.pos, r.pos + l2);   // Features erst nach keys/values lesen
            r.pos += l2;
        }
        else if (field === 3 && wire === 2) { var l3 = r.varint(); keys.push(r.string(r.pos + l3)); }
        else if (field === 4 && wire === 2) { var l4 = r.varint(); values.push(readValue(r, r.pos + l4)); }
        else if (field === 5 && wire === 0) extent = r.varint();
        else r.skip(wire);
    }
    return { name: name, extent: extent, keys: keys, values: values, raw: raw };
}

function readFeature(r, end, keys, values) {
    var type = 0, tags = null, geom = null;
    while (r.pos < end) {
        var tag = r.varint(), field = tag >> 3, wire = tag & 7;
        if (field === 2 && wire === 2) tags = readPacked(r);
        else if (field === 3 && wire === 0) type = r.varint();
        else if (field === 4 && wire === 2) geom = readPacked(r);
        else r.skip(wire);
    }
    var props = {};
    if (tags) {
        for (var i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
    }
    return { type: type, props: props, rings: geom ? decodeGeometry(geom) : [] };
}

// wanted: Objekt mit den gewuenschten Layernamen als Schluessel; alle anderen
// Layer werden nur uebersprungen (Gebaeude, POIs und Hausnummern sind der
// Grossteil einer Stadtkachel).
function decode(bytes, wanted) {
    var r = new Reader(bytes), out = {};
    while (r.pos < bytes.length) {
        var tag = r.varint(), field = tag >> 3, wire = tag & 7;
        if (field === 3 && wire === 2) {
            var len = r.varint(), end = r.pos + len;
            var layer = readLayer(r, end, wanted);
            r.pos = end;
            if (!layer || !wanted[layer.name]) continue;
            var feats = [];
            for (var i = 0; i < layer.raw.length; i += 2) {
                var fr = new Reader(bytes);
                fr.pos = layer.raw[i];
                feats.push(readFeature(fr, layer.raw[i + 1], layer.keys, layer.values));
            }
            out[layer.name] = { extent: layer.extent, features: feats };
        } else {
            r.skip(wire);
        }
    }
    return out;
}

module.exports = { decode: decode };
