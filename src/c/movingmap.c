// Moving Map -- Watchface fuer Emery und Gabbro.
//
// Das Telefon (src/pkjs) holt Standort und Vektorkacheln, schneidet die Karte
// zu und schickt fertige Bildschirmkoordinaten als Binaerpuffer. Die Uhr
// zeichnet nur: Flaechen, Linien, Track, Positionspfeil, darueber Uhrzeit
// unten und Schritte oben. canvas_update ist der einzige Zeichen-Einstiegspunkt.
//
// Pufferformat siehe src/pkjs/map.js (Version 3). Kopf: [1] Flags, [2] und [4]
// Markierung x/y, [6] Richtung, [8] Genauigkeit px, [10] Tracklaenge in 10 m,
// [12] Genauigkeit in m.

#include <pebble.h>

// ---- Farben ----------------------------------------------------------------
// Voll gesaettigt: Pastelltoene verschwinden auf dem Display, besonders mit
// Hintergrundbeleuchtung (Test auf der echten Uhr, 01.12.2026).
#define C_LAND        GColorWhite
#define C_NO_MAP      GColorLightGray
#define C_TEXT        GColorBlack
#define C_HALO        GColorWhite
#define C_MARKER      GColorRed
#define C_MARKER_EDGE GColorWhite
#define C_ACCURACY    GColorBlue

// Stil je Klasse; Farben als ARGB8, weil GColor-Makros keine Konstanten sind
typedef struct {
  uint8_t fill;        // 1 = Flaeche, 0 = Linie
  uint8_t casing;      // ARGB8 der Randlinie, 0 = keine
  uint8_t casing_w;
  uint8_t color;       // ARGB8 der Linie bzw. Flaeche
  uint8_t width;
} Style;

#define CLS_COUNT 11
static const Style STYLES[CLS_COUNT] = {
  [1]  = { 1, 0, 0, GColorMalachiteARGB8, 0 },                             // Gruen
  [2]  = { 1, 0, 0, GColorVividCeruleanARGB8, 0 },                         // Wasser
  [3]  = { 1, 0, 0, GColorWhiteARGB8, 0 },                                 // Insel
  [4]  = { 0, 0, 0, GColorBlueMoonARGB8, 2 },                              // Bach, Fluss
  [5]  = { 0, 0, 0, GColorWindsorTanARGB8, 1 },                            // Weg
  [6]  = { 0, 0, 0, GColorDarkGrayARGB8, 1 },                              // Nebenstrasse
  [7]  = { 0, GColorBlackARGB8, 4, GColorChromeYellowARGB8, 2 },           // Hauptstrasse
  [8]  = { 0, GColorBlackARGB8, 5, GColorRedARGB8, 3 },                    // Autobahn
  [9]  = { 0, 0, 0, GColorBlackARGB8, 1 },                                 // Bahn
  [10] = { 0, 0, 0, GColorMagentaARGB8, 4 },                               // Track
};

// ---- Layout ----------------------------------------------------------------
#define TIME_FONT_KEY   FONT_KEY_LECO_38_BOLD_NUMBERS
#define DATE_FONT_KEY   FONT_KEY_GOTHIC_18_BOLD
#define STEPS_FONT_KEY  FONT_KEY_GOTHIC_18_BOLD
#define TIME_H          44
#define DATE_H          22
#define STEPS_H         22
#ifdef PBL_PLATFORM_EMERY
#define TIME_Y          146
#define STEPS_Y         2
#else
#define TIME_Y          166
#define STEPS_Y         14     // rund: oben ist der Rand eng
#endif
#define HALO_W          2
#define ARROW_LEN       15     // Spitze bis Mitte
#define ARROW_BACK      11     // Mitte bis hintere Ecken
#define ARROW_NOTCH     4      // Einkerbung hinten
#define ARROW_EDGE_W    4
#define DOT_R           6
#define ACC_MIN_PX      8      // kleinere Unsicherheit nicht zeichnen
#define ACC_SHOW_M      25     // ab dieser Ungenauigkeit "±xx m" neben dem Datum

// ---- Einheiten -------------------------------------------------------------
#define MILE_M          1609   // Meter je Meile, gerundet reicht fuer eine Nachkommastelle
#define FEET_PER_KM     3281

// ---- Karte und Uebertragung -------------------------------------------------
#define MAP_MAX         24000  // passt zu MAX_BYTES in map.js
#define MAP_VERSION     3
#define HEADER_BYTES    14
#define MAX_PTS         512    // Zwischenspeicher je Objekt, map.js: MAX_POINTS
#define NO_HEADING      0xFFFF
#define FLAG_TRACK      1      // Kopf-Flag: Track gezeigt, Laenge anzeigen
#define INBOX_SIZE      4200   // ein Kartenstueck (4000 Byte) plus Schluessel
#define OUTBOX_SIZE     64
#define RETRY_MS        10000  // Anfrage wiederholen, wenn das Telefon nicht bereit war

// ---- Einstellungen ---------------------------------------------------------
// Byte-Dump; neue Felder NUR am Ende anhaengen.
#define SETTINGS_KEY      1
#define SETTINGS_VERSION  1
#define INTERVAL_DEFAULT  5     // alt, nur noch fuer die Umstellung gelesen
#define UPDATE_S_DEFAULT  300

// Erlaubte Abfrageintervalle in Sekunden (wie die Clay-Auswahl). Unter einer
// Minute taktet ein AppTimer, sonst der Minutentick.
static const uint16_t UPDATE_S_ALLOWED[] = { 5, 15, 30, 60, 300, 900 };

typedef struct {
  uint8_t version;
  uint8_t interval;    // bis 0.2.0: Minuten; nur noch zur Umstellung gelesen
  uint16_t update_s;   // seit 0.3.0: Sekunden zwischen zwei Standortabfragen
} Settings;

static Window *s_window;
static Layer *s_canvas;
static GFont s_time_font, s_date_font, s_steps_font;
static Settings s_settings;

static uint8_t *s_map;          // fertiger Puffer, wird gezeichnet
static uint16_t s_map_len;
static uint8_t *s_rx;           // Puffer im Empfang
static uint16_t s_rx_total, s_rx_next;
static GPoint s_pts[MAX_PTS];
static AppTimer *s_retry;
static AppTimer *s_poll;        // Takt fuer Intervalle unter einer Minute

// ---- Einstellungen ---------------------------------------------------------
static void settings_defaults(void) {
  s_settings.version = SETTINGS_VERSION;
  s_settings.interval = INTERVAL_DEFAULT;
  s_settings.update_s = UPDATE_S_DEFAULT;
}

static bool update_s_valid(uint16_t v) {
  for (unsigned i = 0; i < ARRAY_LENGTH(UPDATE_S_ALLOWED); i++) {
    if (UPDATE_S_ALLOWED[i] == v) return true;
  }
  return false;
}

static void settings_load(void) {
  settings_defaults();
  if (persist_exists(SETTINGS_KEY)) {
    int n = persist_read_data(SETTINGS_KEY, &s_settings, sizeof(s_settings));
    // Speicherstand von 0.1/0.2 kennt nur Minuten: uebernehmen
    if (n >= 0 && n < (int)sizeof(s_settings)) {
      s_settings.update_s = s_settings.interval * 60;
    }
  }
  if (!update_s_valid(s_settings.update_s)) s_settings.update_s = UPDATE_S_DEFAULT;
}

static void settings_save(void) {
  s_settings.version = SETTINGS_VERSION;
  persist_write_data(SETTINGS_KEY, &s_settings, sizeof(s_settings));
}

// ---- Puffer lesen ----------------------------------------------------------
static inline int16_t rd_i16(const uint8_t *p) { return (int16_t)(p[0] | (p[1] << 8)); }
static inline uint16_t rd_u16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }

// ---- Zeichnen --------------------------------------------------------------
static GColor argb(uint8_t v) { return (GColor){ .argb = v }; }

static void draw_polyline(GContext *ctx, int n) {
  for (int i = 0; i + 1 < n; i++) {
    graphics_draw_line(ctx, s_pts[i], s_pts[i + 1]);
  }
}

// Ein Durchgang ueber alle Objekte. pass 0: Flaechen und Randlinien,
// pass 1: Linien. So liegen Strassenraender nie ueber anderen Strassen.
static void draw_map_pass(GContext *ctx, int pass) {
  uint16_t off = HEADER_BYTES;
  while (off + 8 <= s_map_len) {
    uint8_t cls = s_map[off];
    uint16_t n = rd_u16(s_map + off + 2);
    uint16_t len = 8 + (n > 0 ? n - 1 : 0) * 2;
    if (n == 0 || n > MAX_PTS || off + len > s_map_len) break;

    int16_t x = rd_i16(s_map + off + 4), y = rd_i16(s_map + off + 6);
    s_pts[0] = GPoint(x, y);
    const int8_t *d = (const int8_t *)(s_map + off + 8);
    for (uint16_t i = 1; i < n; i++) {
      x += d[0];
      y += d[1];
      d += 2;
      s_pts[i] = GPoint(x, y);
    }
    off += len;
    if (cls == 0 || cls >= CLS_COUNT) continue;
    const Style *st = &STYLES[cls];

    if (st->fill) {
      if (pass == 0 && n >= 3) {
        GPath path = { .num_points = n, .points = s_pts, .rotation = 0, .offset = GPointZero };
        graphics_context_set_fill_color(ctx, argb(st->color));
        gpath_draw_filled(ctx, &path);
      }
    } else if (pass == 0 && st->casing) {
      graphics_context_set_stroke_color(ctx, argb(st->casing));
      graphics_context_set_stroke_width(ctx, st->casing_w);
      draw_polyline(ctx, n);
    } else if (pass == 1) {
      graphics_context_set_stroke_color(ctx, argb(st->color));
      graphics_context_set_stroke_width(ctx, st->width);
      draw_polyline(ctx, n);
    }
  }
}

static void draw_marker(GContext *ctx) {
  GPoint m = GPoint(rd_i16(s_map + 2), rd_i16(s_map + 4));
  uint16_t heading = rd_u16(s_map + 6);
  uint16_t acc = rd_u16(s_map + 8);

  if (acc >= ACC_MIN_PX) {
    graphics_context_set_stroke_color(ctx, C_ACCURACY);
    graphics_context_set_stroke_width(ctx, 1);
    graphics_draw_circle(ctx, m, acc);
  }

  if (heading == NO_HEADING) {
    graphics_context_set_fill_color(ctx, C_MARKER_EDGE);
    graphics_fill_circle(ctx, m, DOT_R + 2);
    graphics_context_set_fill_color(ctx, C_MARKER);
    graphics_fill_circle(ctx, m, DOT_R);
    return;
  }

  // Pfeil: Spitze in Fahrtrichtung, zwei hintere Ecken, Einkerbung dazwischen
  static const int16_t r[4] = { ARROW_LEN, ARROW_BACK, ARROW_NOTCH, ARROW_BACK };
  static const int16_t a[4] = { 0, 140, 180, 220 };
  GPoint pts[4];
  for (int i = 0; i < 4; i++) {
    int32_t ang = DEG_TO_TRIGANGLE((heading + a[i]) % 360);
    pts[i] = GPoint(m.x + r[i] * sin_lookup(ang) / TRIG_MAX_RATIO,
                    m.y - r[i] * cos_lookup(ang) / TRIG_MAX_RATIO);
  }
  // Erst der breite helle Rand, dann die Fuellung darueber: so bleibt der
  // Pfeil rot und hebt sich trotzdem von jeder Kartenfarbe ab
  GPath path = { .num_points = 4, .points = pts, .rotation = 0, .offset = GPointZero };
  graphics_context_set_stroke_color(ctx, C_MARKER_EDGE);
  graphics_context_set_stroke_width(ctx, ARROW_EDGE_W);
  gpath_draw_outline(ctx, &path);
  graphics_context_set_fill_color(ctx, C_MARKER);
  gpath_draw_filled(ctx, &path);
}

// Text mit hellem Rand, damit er auf jeder Kartenfarbe lesbar bleibt
static void draw_halo_text(GContext *ctx, const char *s, GFont font, GRect r) {
  static const int8_t off[][2] = {
    {-HALO_W, 0}, {HALO_W, 0}, {0, -HALO_W}, {0, HALO_W},
    {-1, -1}, {1, -1}, {-1, 1}, {1, 1},
    {-HALO_W, -1}, {HALO_W, -1}, {-HALO_W, 1}, {HALO_W, 1},
  };
  graphics_context_set_text_color(ctx, C_HALO);
  for (unsigned i = 0; i < ARRAY_LENGTH(off); i++) {
    GRect o = r;
    o.origin.x += off[i][0];
    o.origin.y += off[i][1];
    graphics_draw_text(ctx, s, font, o, GTextOverflowModeFill, GTextAlignmentCenter, NULL);
  }
  graphics_context_set_text_color(ctx, C_TEXT);
  graphics_draw_text(ctx, s, font, r, GTextOverflowModeFill, GTextAlignmentCenter, NULL);
}

// Einheit aus der globalen Uhreinstellung (Health-Einheiten), sonst metrisch
static bool use_imperial(void) {
#if defined(PBL_HEALTH)
  return health_service_get_measurement_system_for_display(HealthMetricWalkedDistanceMeters)
         == MeasurementSystemImperial;
#else
  return false;
#endif
}

// Strecke: unter 1 km in Metern, sonst km mit einer Nachkommastelle;
// imperial unter 0,1 mi in Fuss, sonst Meilen
static void format_distance(char *buf, size_t len, int32_t m) {
  if (use_imperial()) {
    int32_t tenth_mi = (m * 10 + MILE_M / 2) / MILE_M;
    if (tenth_mi < 1) {
      snprintf(buf, len, "%d ft", (int)((m * FEET_PER_KM / 1000 + 5) / 10 * 10));
    } else {
      snprintf(buf, len, "%d.%d mi", (int)(tenth_mi / 10), (int)(tenth_mi % 10));
    }
  } else if (m < 1000) {
    snprintf(buf, len, "%d m", (int)((m + 5) / 10 * 10));
  } else {
    int32_t tenth_km = (m + 50) / 100;
    snprintf(buf, len, "%d.%d km", (int)(tenth_km / 10), (int)(tenth_km % 10));
  }
}

static void canvas_update(Layer *layer, GContext *ctx) {
  GRect b = layer_get_bounds(layer);
  graphics_context_set_antialiased(ctx, true);

  graphics_context_set_fill_color(ctx, s_map ? C_LAND : C_NO_MAP);
  graphics_fill_rect(ctx, b, 0, GCornerNone);

  if (s_map) {
    draw_map_pass(ctx, 0);
    draw_map_pass(ctx, 1);
    draw_marker(ctx);
  } else {
    draw_halo_text(ctx, "Waiting for map", s_date_font,
                   GRect(0, b.size.h * 2 / 5, b.size.w, DATE_H));
  }

  // Schritte oben
  static char steps_buf[32];
  int steps = 0;
#if defined(PBL_HEALTH)
  steps = (int)health_service_sum_today(HealthMetricStepCount);
#endif
  if (s_map && (s_map[1] & FLAG_TRACK)) {
    // Mit Track: Schritte und Tracklaenge, ohne das Wort "steps" (Platz am runden Rand)
    static char dist_buf[16];
    format_distance(dist_buf, sizeof(dist_buf), rd_u16(s_map + 10) * 10);
    snprintf(steps_buf, sizeof(steps_buf), "%d \xc2\xb7 %s", steps, dist_buf);
  } else {
    snprintf(steps_buf, sizeof(steps_buf), "%d steps", steps);
  }
  draw_halo_text(ctx, steps_buf, s_steps_font, GRect(0, STEPS_Y, b.size.w, STEPS_H));

  // Uhrzeit und Datum unten
  static char time_buf[8];
  static char date_buf[32];
  time_t now = time(NULL);
  struct tm *t = localtime(&now);
  clock_copy_time_string(time_buf, sizeof(time_buf));
  strftime(date_buf, sizeof(date_buf), "%a %d", t);
  if (s_map) {
    // Schlechte Ortung in Zahlen, damit man den Ring einordnen kann
    int acc_m = rd_u16(s_map + 12);
    if (acc_m >= ACC_SHOW_M) {
      static char acc_buf[16];
      format_distance(acc_buf, sizeof(acc_buf), acc_m);
      size_t n = strlen(date_buf);
      snprintf(date_buf + n, sizeof(date_buf) - n, " \xc2\xb1%s", acc_buf);
    }
  }
  draw_halo_text(ctx, time_buf, s_time_font, GRect(0, TIME_Y, b.size.w, TIME_H));
  draw_halo_text(ctx, date_buf, s_date_font, GRect(0, TIME_Y + TIME_H, b.size.w, DATE_H));
}

// ---- Kommunikation ---------------------------------------------------------
static void request_map(void);
static void schedule_poll(void);

static void retry_fired(void *data) {
  s_retry = NULL;
  request_map();
}

static void request_map(void) {
  DictionaryIterator *it;
  if (app_message_outbox_begin(&it) != APP_MSG_OK) return;
  GRect b = layer_get_bounds(window_get_root_layer(s_window));
  dict_write_uint8(it, MESSAGE_KEY_REQUEST, 1);
  dict_write_int16(it, MESSAGE_KEY_REQ_W, b.size.w);
  dict_write_int16(it, MESSAGE_KEY_REQ_H, b.size.h);
  app_message_outbox_send();
}

static void outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  // Telefon nicht verbunden oder JS noch nicht bereit: einmal spaeter nachfassen
  if (!s_retry) s_retry = app_timer_register(RETRY_MS, retry_fired, NULL);
}

static int32_t tuple_int(const Tuple *t) {
  if (t->type == TUPLE_CSTRING) return atoi(t->value->cstring);
  if (t->length == 1) return t->type == TUPLE_INT ? t->value->int8 : t->value->uint8;
  if (t->length == 2) return t->type == TUPLE_INT ? t->value->int16 : t->value->uint16;
  return t->value->int32;
}

static void receive_chunk(const Tuple *tt, const Tuple *to, const Tuple *td) {
  int32_t total = tuple_int(tt), offset = tuple_int(to);
  uint16_t len = td->length;

  if (offset == 0) {
    free(s_rx);
    s_rx = NULL;
    if (total < HEADER_BYTES || total > MAP_MAX) {
      APP_LOG(APP_LOG_LEVEL_WARNING, "map: size %d rejected", (int)total);
      return;
    }
    s_rx = malloc(total);
    if (!s_rx) {
      APP_LOG(APP_LOG_LEVEL_ERROR, "map: no memory for %d bytes", (int)total);
      return;
    }
    s_rx_total = total;
    s_rx_next = 0;
  }
  if (!s_rx || total != s_rx_total || offset != s_rx_next || offset + len > total) {
    return;                                   // Stueck passt nicht, auf den naechsten Neuanfang warten
  }
  memcpy(s_rx + offset, td->value->data, len);
  s_rx_next += len;
  if (s_rx_next < s_rx_total) return;

  if (s_rx[0] != MAP_VERSION) {
    APP_LOG(APP_LOG_LEVEL_WARNING, "map: version %d unknown", s_rx[0]);
    free(s_rx);
  } else {
    free(s_map);
    s_map = s_rx;
    s_map_len = s_rx_total;
    layer_mark_dirty(s_canvas);
  }
  s_rx = NULL;
}

static void inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *tt = dict_find(iter, MESSAGE_KEY_MAP_TOTAL);
  Tuple *to = dict_find(iter, MESSAGE_KEY_MAP_OFFSET);
  Tuple *td = dict_find(iter, MESSAGE_KEY_MAP_DATA);
  if (tt && to && td) {
    receive_chunk(tt, to, td);
    return;
  }

  Tuple *t = dict_find(iter, MESSAGE_KEY_UPDATE_SECS);
  if (t) {
    s_settings.update_s = tuple_int(t);
    settings_save();
    settings_load();
    schedule_poll();
  }
}

// ---- Ablauf ----------------------------------------------------------------
static void poll_fired(void *data) {
  s_poll = NULL;
  request_map();
  schedule_poll();
}

// Kurze Intervalle per Timer; ab einer Minute uebernimmt tick_handler
static void schedule_poll(void) {
  if (s_poll) {
    app_timer_cancel(s_poll);
    s_poll = NULL;
  }
  if (s_settings.update_s < 60) {
    s_poll = app_timer_register(s_settings.update_s * 1000, poll_fired, NULL);
  }
}

static void tick_handler(struct tm *tick_time, TimeUnits changed) {
  if (s_settings.update_s >= 60 && tick_time->tm_min % (s_settings.update_s / 60) == 0) {
    request_map();
  }
  layer_mark_dirty(s_canvas);
}

static void window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  s_canvas = layer_create(layer_get_bounds(root));
  layer_set_update_proc(s_canvas, canvas_update);
  layer_add_child(root, s_canvas);
}

static void window_unload(Window *window) {
  layer_destroy(s_canvas);
}

static void init(void) {
  settings_load();
  s_time_font = fonts_get_system_font(TIME_FONT_KEY);
  s_date_font = fonts_get_system_font(DATE_FONT_KEY);
  s_steps_font = fonts_get_system_font(STEPS_FONT_KEY);

  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers) {
    .load = window_load,
    .unload = window_unload,
  });
  window_stack_push(s_window, true);

  tick_timer_service_subscribe(MINUTE_UNIT, tick_handler);
  schedule_poll();

  // Das Telefon schickt beim Start ('ready') von selbst eine Karte.
  app_message_register_inbox_received(inbox_received);
  app_message_register_outbox_failed(outbox_failed);
  AppMessageResult r = app_message_open(INBOX_SIZE, OUTBOX_SIZE);
  if (r != APP_MSG_OK) {
    APP_LOG(APP_LOG_LEVEL_ERROR, "app_message_open: %d", (int)r);
  }
}

static void deinit(void) {
  tick_timer_service_unsubscribe();
  app_message_deregister_callbacks();
  window_destroy(s_window);
  free(s_map);
  free(s_rx);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
