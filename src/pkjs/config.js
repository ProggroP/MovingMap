// Clay-Konfigurationsseite. Nutzersichtbare Texte englisch.
// messageKey muss Zeichen fuer Zeichen zu package.json passen.
module.exports = [
  {
    "type": "heading",
    "defaultValue": "Moving Map"
  },
  {
    "type": "section",
    "items": [
      {
        "type": "heading",
        "defaultValue": "Map"
      },
      {
        "type": "select",
        "messageKey": "INTERVAL",
        "defaultValue": "5",
        "label": "Update position every",
        "options": [
          { "label": "minute", "value": "1" },
          { "label": "5 minutes", "value": "5" },
          { "label": "15 minutes", "value": "15" }
        ]
      },
      {
        "type": "select",
        "messageKey": "MAP_SCALE",
        "defaultValue": "1000",
        "label": "Map width",
        "description": "How much ground the screen covers. Ignored while the track is shown.",
        "options": [
          { "label": "200 m / 0.1 mi", "value": "200" },
          { "label": "500 m / 0.3 mi", "value": "500" },
          { "label": "1 km / 0.6 mi", "value": "1000" },
          { "label": "2 km / 1.2 mi", "value": "2000" },
          { "label": "5 km / 3 mi", "value": "5000" },
          { "label": "10 km / 6 mi", "value": "10000" },
          { "label": "20 km / 12 mi", "value": "20000" },
          { "label": "50 km / 31 mi", "value": "50000" }
        ]
      },
      {
        "type": "toggle",
        "messageKey": "SHOW_TRACK",
        "defaultValue": false,
        "label": "Show today's track",
        "description": "Draws where you have been since midnight, zooms the map to fit it and shows its length. The track is recorded on your phone either way."
      },
      {
        "type": "toggle",
        "messageKey": "RESET_TRACK",
        "defaultValue": false,
        "label": "Start a new track",
        "description": "Clears today's track when you save. Switches itself off again afterwards."
      }
    ]
  },
  {
    "type": "text",
    "defaultValue": "Your phone's location is used only to fetch map tiles. Map data &copy; OpenStreetMap contributors, tiles by OpenFreeMap."
  },
  {
    "type": "submit",
    "defaultValue": "Save"
  }
];
