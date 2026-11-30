// Wi-Fi, downloading, and the song cache in the ESP32's flash (LittleFS).
#pragma once
#include <Arduino.h>
#include <HTTPClient.h>
#include <LittleFS.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include "config.h"
#include "ct_format.h"

namespace store {

// Called about every 150 ms while a song downloads, so the screen can show a progress bar.
typedef void (*ProgressFn)(uint32_t got, uint32_t total);
inline ProgressFn& progressHook() {
  static ProgressFn f = nullptr;
  return f;
}
// Called while the player waits (for data): lets the screen keep animating.
typedef void (*TickFn)();
inline TickFn& tickHook() {
  static TickFn f = nullptr;
  return f;
}
// Short reason (fits the screen) why the last ensureSong() failed.
inline const char*& lastError() {
  static const char* e = "";
  return e;
}

// Lets the song decoder read a file on flash.
class FileSource : public ct::ByteSource {
 public:
  explicit FileSource(File& f) : f_(f), pos_(0), len_(0) {}
  int read() override {
    if (pos_ >= len_) {
      int n = (int)f_.read(buf_, sizeof(buf_));
      if (n <= 0) return -1;
      len_ = n;
      pos_ = 0;
    }
    return buf_[pos_++];
  }

 private:
  File& f_;
  uint8_t buf_[512];
  int pos_;
  int len_;
};

inline bool connectWifi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < WIFI_TIMEOUT_MS) delay(250);
  return WiFi.status() == WL_CONNECTED;
}

inline void wifiOff() {
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
}

inline String baseUrl() {
  String b = BASE_URL;
  if (!b.endsWith("/")) b += "/";
  return b;
}

inline bool openHttp(HTTPClient& http, WiFiClientSecure& secure, WiFiClient& plain, const String& url) {
  http.setConnectTimeout(10000);
  http.setTimeout(15000);
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  http.useHTTP10(USE_HTTP10);  // HTTP/1.0 = no chunked transfer: the size is known and the stream is simple
  if (url.startsWith("https://")) {
    if (TLS_INSECURE) secure.setInsecure();
    return http.begin(secure, url);
  }
  return http.begin(plain, url);
}

// Downloads a small text file into a String.
inline bool getText(const String& url, String& out, size_t maxBytes) {
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  if (!openHttp(http, secure, plain, url)) return false;
  int code = http.GET();
  bool ok = false;
  if (code == 200) {
    int size = http.getSize();
    if (size < 0 || (size_t)size <= maxBytes) {
      out = http.getString();
      ok = out.length() > 0 && out.length() <= maxBytes;
    }
  } else {
    Serial.printf("  server answered %d\n", code);
  }
  http.end();
  return ok;
}

// Downloads a file straight into flash. expectSize 0 means "unknown".
inline bool getFile(const String& url, const char* path, uint32_t expectSize) {
  WiFiClientSecure secure;
  WiFiClient plain;
  HTTPClient http;
  if (!openHttp(http, secure, plain, url)) return false;
  int code = http.GET();
  if (code != 200) {
    Serial.printf("  server answered %d\n", code);
    http.end();
    return false;
  }
  int total = http.getSize();
  File f = LittleFS.open(path, "w");
  if (!f) {
    http.end();
    return false;
  }
  WiFiClient* s = http.getStreamPtr();
  uint8_t buf[1024];
  uint32_t got = 0;
  uint32_t lastData = millis();
  bool writeOk = true;
  uint32_t lastReport = 0;
  while (http.connected() || s->available()) {
    size_t avail = (size_t)s->available();
    if (avail) {
      if (avail > sizeof(buf)) avail = sizeof(buf);
      int n = (int)s->readBytes(buf, avail);
      if (n > 0) {
        if ((int)f.write(buf, (size_t)n) != n) {
          writeOk = false;
          break;
        }
        got += (uint32_t)n;
        lastData = millis();
        if (progressHook() && millis() - lastReport >= 150) {
          lastReport = millis();
          progressHook()(got, total > 0 ? (uint32_t)total : expectSize);
        }
      }
    } else {
      if (millis() - lastData > 15000) break;  // the server went quiet
      if (tickHook()) tickHook()();
      delay(1);
    }
    if (total >= 0 && got >= (uint32_t)total) break;
  }
  f.close();
  http.end();
  bool ok = writeOk && got > 0 && (total < 0 || got == (uint32_t)total) && (expectSize == 0 || got == expectSize);
  if (!ok) Serial.printf("  download incomplete: got %u bytes, expected %u\n", (unsigned)got, (unsigned)expectSize);
  return ok;
}

inline bool crcMatches(const char* path, const ct::CatalogEntry& c) {
  File f = LittleFS.open(path, "r");
  if (!f) return false;
  uint8_t buf[512];
  uint32_t crc = ct::crc32Begin();
  uint32_t total = 0;
  for (;;) {
    int n = (int)f.read(buf, sizeof(buf));
    if (n <= 0) break;
    for (int i = 0; i < n; i++) crc = ct::crc32Add(crc, buf[i]);
    total += (uint32_t)n;
  }
  f.close();
  return total == c.size && ct::crc32End(crc) == c.crc;
}

// Checks a song file from top to bottom: header, every line, END at the end, line count matches.
inline bool validateSong(const char* path, const ct::CatalogEntry* expect) {
  File f = LittleFS.open(path, "r");
  if (!f) return false;
  FileSource src(f);
  ct::EventReader rd(&src);
  ct::Header h;
  bool ok = rd.readHeader(h);
  uint32_t count = 0;
  bool ended = false;
  if (ok) {
    ct::Event e;
    for (;;) {
      ct::ReadResult r = rd.next(e);
      if (r == ct::RR_EVENT) {
        ++count;
        continue;
      }
      if (r == ct::RR_END) {
        ++count;
        ended = true;
      }
      break;
    }
  }
  f.close();
  return ok && ended && count == h.eventCount && (expect == nullptr || h.lengthMs == expect->lengthMs);
}

inline String fixPath(const String& name) {
  return name.startsWith("/") ? name : String("/") + name;  // core versions differ on the leading slash
}

inline uint32_t freeBytes() {
  size_t total = LittleFS.totalBytes(), used = LittleFS.usedBytes();
  return total > used ? (uint32_t)(total - used) : 0;  // never goes below zero
}

// Deletes cached songs (never the catalog or the one named in keep) until `need` bytes are free.
inline bool makeRoom(uint32_t need, const String& keep) {
  if (freeBytes() >= need) return true;
  String names[32];
  int n = 0;
  File root = LittleFS.open("/");
  if (root) {
    File f = root.openNextFile();
    while (f && n < 32) {
      String name = fixPath(String(f.name()));
      if (name.endsWith(".ct") && name != keep) names[n++] = name;
      f = root.openNextFile();
    }
  }
  for (int i = 0; i < n; i++) {
    LittleFS.remove(names[i].c_str());
    if (freeBytes() >= need) return true;
  }
  return freeBytes() >= need;
}

// Makes sure the song is in flash and intact. Uses the cached copy when it is still good.
inline bool ensureSong(const ct::CatalogEntry& c, String& pathOut) {
  lastError() = "";
  String path = String("/") + c.file;
  pathOut = path;
  if (LittleFS.exists(path.c_str())) {
    File f = LittleFS.open(path.c_str(), "r");
    uint32_t size = f ? (uint32_t)f.size() : 0;
    if (f) f.close();
    // same size and checksum = the saved copy is the current version and undamaged
    if (size == c.size && crcMatches(path.c_str(), c) && validateSong(path.c_str(), &c)) return true;
    LittleFS.remove(path.c_str());
  }
  if (!connectWifi()) {
    Serial.println("  not saved on the player and Wi-Fi is not available");
    lastError() = "No Wi-Fi";
    return false;
  }
  if (!makeRoom(c.size + 8192, path)) {
    Serial.println("  not enough flash space");
    lastError() = "Not enough space";
    return false;
  }
  const char* tmp = "/dl.tmp";
  LittleFS.remove(tmp);
  Serial.printf("  downloading %s (%u bytes)...\n", c.file, (unsigned)c.size);
  String songUrl = baseUrl() + c.file;
  if (CACHE_BUST_CATALOG) {
    char q[16];
    snprintf(q, sizeof(q), "?v=%08x", (unsigned)c.crc);
    songUrl += q;
  }
  bool got = getFile(songUrl, tmp, c.size);
  if (!got || !crcMatches(tmp, c) || !validateSong(tmp, &c)) {
    lastError() = got ? "File damaged" : "Download failed";
    LittleFS.remove(tmp);
    Serial.println("  download failed, or the file is damaged or does not match the song list (upload the whole folder again)");
    return false;
  }
  LittleFS.remove(path.c_str());
  if (!LittleFS.rename(tmp, path.c_str())) {
    LittleFS.remove(tmp);
    lastError() = "Save failed";
    return false;
  }
  return true;
}

}  // namespace store
