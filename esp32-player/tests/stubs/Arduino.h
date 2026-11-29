// Minimal stand-in for the Arduino-ESP32 API, written from its documentation, for compile checks only.
#pragma once
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <string>

#define LOW 0
#define HIGH 1
#define INPUT 1
#define OUTPUT 2
#define INPUT_PULLUP 5
unsigned long millis();
void delay(uint32_t ms);
void delayMicroseconds(uint32_t us);
void pinMode(uint8_t pin, uint8_t mode);
void digitalWrite(uint8_t pin, uint8_t val);
int digitalRead(uint8_t pin);

class String {
 public:
  String() {}
  String(const char* s) : s_(s) {}
  String(int v) : s_(std::to_string(v)) {}
  String(unsigned int v) : s_(std::to_string(v)) {}
  String(long v) : s_(std::to_string(v)) {}
  String(unsigned long v) : s_(std::to_string(v)) {}
  bool startsWith(const char* p) const { return s_.rfind(p, 0) == 0; }
  bool endsWith(const char* p) const { size_t n = strlen(p); return s_.size() >= n && s_.compare(s_.size() - n, n, p) == 0; }
  unsigned int length() const { return (unsigned int)s_.size(); }
  const char* c_str() const { return s_.c_str(); }
  void trim() {}
  long toInt() const { return atol(s_.c_str()); }
  char charAt(unsigned int i) const { return s_[i]; }
  String& operator+=(const char* p) { s_ += p; return *this; }
  String& operator+=(const String& o) { s_ += o.s_; return *this; }
  String& operator+=(char c) { s_ += c; return *this; }
  String& operator=(const char* p) { s_ = p; return *this; }
  bool operator==(const String& o) const { return s_ == o.s_; }
  bool operator!=(const String& o) const { return s_ != o.s_; }
  friend String operator+(const String& a, const char* b) { String r(a); r.s_ += b; return r; }
  friend String operator+(const String& a, const String& b) { String r(a); r.s_ += b.s_; return r; }
  friend String operator+(const char* a, const String& b) { String r(a); r.s_ += b.s_; return r; }

 private:
  std::string s_;
};

class Print {
 public:
  size_t print(const String&) { return 0; }
  size_t print(const char*) { return 0; }
  size_t println(const char*) { return 0; }
  size_t println(const String&) { return 0; }
  size_t printf(const char* fmt, ...) __attribute__((format(printf, 2, 3))) { (void)fmt; return 0; }
};

class HardwareSerial : public Print {
 public:
  void begin(unsigned long) {}
  int available() { return 0; }
  int read() { return -1; }
};
extern HardwareSerial Serial;
