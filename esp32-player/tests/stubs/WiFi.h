#pragma once
#include <stdint.h>
#include "Arduino.h"
typedef enum { WL_IDLE_STATUS = 0, WL_CONNECTED = 3, WL_DISCONNECTED = 6 } wl_status_t;
typedef enum { WIFI_OFF = 0, WIFI_STA = 1 } wifi_mode_t;
class WiFiClient {
 public:
  int available() { return 0; }
  size_t readBytes(uint8_t*, size_t) { return 0; }
};
class WiFiClass {
 public:
  long RSSI() { return -60; }
  wl_status_t status() { return WL_DISCONNECTED; }
  bool mode(wifi_mode_t) { return true; }
  wl_status_t begin(const char*, const char* = nullptr) { return WL_DISCONNECTED; }
  bool disconnect(bool = false) { return true; }
};
extern WiFiClass WiFi;
