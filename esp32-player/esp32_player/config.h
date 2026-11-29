// Settings for the chiptune player. Pins are for a classic ESP32 dev board (GPIO numbers).
#pragma once
#include <stdint.h>
#if defined(__has_include) && __has_include("secrets.h")
#include "secrets.h"
#else
#include "secrets.example.h"
#endif

// Accept WIFI_PASS as an alias for WIFI_PASSWORD in secrets.h
#if !defined(WIFI_PASSWORD) && defined(WIFI_PASS)
#define WIFI_PASSWORD WIFI_PASS
#endif
#ifndef WIFI_SSID
#error "secrets.h is missing WIFI_SSID (add: #define WIFI_SSID \"YourWiFiName\")"
#endif
#ifndef WIFI_PASSWORD
#error "secrets.h is missing WIFI_PASSWORD (add: #define WIFI_PASSWORD \"YourWiFiPassword\")"
#endif
#ifndef BASE_URL
#error "secrets.h is missing BASE_URL (add: #define BASE_URL \"https://your-site.pages.dev/\")"
#endif

// ---- buzzers: GPIO -> 1k resistor -> 2N3904 base; buzzer between supply and collector ----
static const uint8_t BUZZER_PINS[4] = {25, 26, 27, 32};  // four buzzers; the converter decides what each one plays

// ---- four buttons, each between the GPIO and GND (no resistor needed, the ESP32 pulls the pin up) ----
static const uint8_t BUTTON_PINS[4] = {13, 14, 18, 19};
static const int BTN_UP = 0;       // previous song
static const int BTN_DOWN = 1;     // next song
static const int BTN_CONFIRM = 2;  // play the selected song
static const int BTN_BACK = 3;     // stop; when already stopped, refresh the song list

// While a song plays, CONFIRM pauses and resumes it (false = CONFIRM restarts the song instead)
static const bool CONFIRM_PAUSES = true;

// ---- screen: 0.91 inch 128 x 32 OLED (SSD1306 chip), 4 pins, I2C ----
static const bool USE_DISPLAY = true;                  // false = never touch the screen pins
static const uint8_t OLED_SDA = 21;
static const uint8_t OLED_SCL = 22;
static const uint8_t OLED_ADDRESSES[2] = {0x3C, 0x3D}; // tried in this order (almost all screens answer at 0x3C)
static const bool OLED_FLIP = false;                   // true = turn the picture upside down (if the text appears rotated)
static const uint8_t OLED_CONTRAST = 0x8F;             // brightness 0-255
static const uint8_t OLED_DIM_CONTRAST = 0x10;         // brightness when the screen dims
static const uint32_t SCREEN_DIM_MS = 30000;           // dim after this long with no button pressed (nothing playing)
static const uint32_t SCREEN_OFF_MS = 120000;          // switch the screen off after this long (nothing playing). Any button wakes it
static const uint32_t SCREEN_DIM_PLAYING_MS = 60000;   // while music plays the screen only dims, it never switches off
static const uint16_t MARQUEE_PX_PER_SEC = 30;         // scroll speed of long titles
static const uint16_t MARQUEE_HOLD_MS = 1200;          // long titles wait this long before they start scrolling

// ---- network ----
static const uint32_t WIFI_TIMEOUT_MS = 20000;
static const bool TLS_INSECURE = true;            // true: do not check the server certificate (simple, works everywhere)
static const bool USE_HTTP10 = true;              // simple unchunked downloads. If downloads fail with HTTP errors, try false
static const bool CACHE_BUST_CATALOG = true;      // add ?t=<number> so caches do not serve an old song list
static const bool WIFI_OFF_WHILE_PLAYING = false; // set true if you hear ticking from Wi-Fi in the buzzers

static const int MAX_SONGS = 96;
