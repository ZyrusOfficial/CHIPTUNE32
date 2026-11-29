#pragma once
#include "WiFi.h"
typedef enum { HTTPC_DISABLE_FOLLOW_REDIRECTS, HTTPC_STRICT_FOLLOW_REDIRECTS, HTTPC_FORCE_FOLLOW_REDIRECTS } followRedirects_t;
class HTTPClient {
 public:
  bool begin(WiFiClient&, String) { return true; }
  void setConnectTimeout(int32_t) {}
  void setTimeout(uint16_t) {}
  void setFollowRedirects(followRedirects_t) {}
  void useHTTP10(bool = true) {}
  int GET() { return 200; }
  int getSize() { return 0; }
  String getString() { return String(); }
  WiFiClient* getStreamPtr() { return nullptr; }
  bool connected() { return false; }
  void end() {}
};
