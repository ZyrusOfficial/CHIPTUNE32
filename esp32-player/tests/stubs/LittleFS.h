#pragma once
#include "Arduino.h"
class File {
 public:
  size_t read(uint8_t*, size_t) { return 0; }
  size_t write(const uint8_t*, size_t) { return 0; }
  void close() {}
  size_t size() const { return 0; }
  const char* name() const { return ""; }
  File openNextFile() { return File(); }
  String readString() { return String(); }
  size_t print(const String&) { return 0; }
  explicit operator bool() const { return false; }
};
class LittleFSFS {
 public:
  bool begin(bool = false) { return true; }
  File open(const char*, const char* = "r") { return File(); }
  bool exists(const char*) { return false; }
  bool remove(const char*) { return true; }
  bool rename(const char*, const char*) { return true; }
  size_t totalBytes() { return 0; }
  size_t usedBytes() { return 0; }
};
extern LittleFSFS LittleFS;
