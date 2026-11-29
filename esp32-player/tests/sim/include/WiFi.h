#pragma once
#include "Arduino.h"
typedef enum { WL_IDLE_STATUS = 0, WL_CONNECTED = 3, WL_DISCONNECTED = 6 } wl_status_t;
typedef enum { WIFI_OFF = 0, WIFI_STA = 1 } wifi_mode_t;
class WiFiClient {
 public:
  virtual ~WiFiClient() {}
  virtual int available() { return 0; }
  virtual size_t readBytes(uint8_t*, size_t) { return 0; }
};
class WiFiClass {
 public:
  long RSSI() { return -60; }
  wl_status_t status() { return sim().connected ? WL_CONNECTED : WL_DISCONNECTED; }
  bool mode(wifi_mode_t m) {
    if (m == WIFI_OFF) sim().connected = false;
    return true;
  }
  wl_status_t begin(const char*, const char* = nullptr) {
    delay(400);  // joining takes a moment
    sim().connected = sim().wifiUp;
    return status();
  }
  bool disconnect(bool = false) {
    sim().connected = false;
    return true;
  }
};
inline WiFiClass& simWiFi() {
  static WiFiClass w;
  return w;
}
#define WiFi simWiFi()
