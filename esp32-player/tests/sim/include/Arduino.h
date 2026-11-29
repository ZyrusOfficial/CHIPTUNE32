#pragma once
#include <ctype.h>
#include "sim_state.h"

#define LOW 0
#define HIGH 1
#define INPUT 1
#define OUTPUT 2
#define INPUT_PULLUP 5

inline unsigned long millis() { return (unsigned long)(sim().timeUs / 1000); }
inline void delay(uint32_t ms) { simAdvanceUs((uint64_t)ms * 1000); }
inline void delayMicroseconds(uint32_t us) { simAdvanceUs(us); }

inline void pinMode(uint8_t pin, uint8_t mode) { sim().pinModeOf[pin] = mode; }
inline void digitalWrite(uint8_t pin, uint8_t v) { sim().pinLevel[pin] = v; }
inline int digitalRead(uint8_t pin) {
  Sim& s = sim();
  if (s.pinModeOf[pin] == INPUT_PULLUP && s.pressedPins.count(pin)) return LOW;  // pressed button pulls the pin to GND
  return HIGH;                                                                   // otherwise the pull-up holds it high
}

class String {
 public:
  String() {}
  String(const char* s) : s_(s) {}
  String(int v) : s_(std::to_string(v)) {}
  String(unsigned int v) : s_(std::to_string(v)) {}
  String(long v) : s_(std::to_string(v)) {}
  String(unsigned long v) : s_(std::to_string(v)) {}
  bool startsWith(const char* p) const { return s_.rfind(p, 0) == 0; }
  bool endsWith(const char* p) const {
    size_t n = strlen(p);
    return s_.size() >= n && s_.compare(s_.size() - n, n, p) == 0;
  }
  unsigned int length() const { return (unsigned int)s_.size(); }
  const char* c_str() const { return s_.c_str(); }
  void trim() {
    size_t a = 0, b = s_.size();
    while (a < b && isspace((unsigned char)s_[a])) ++a;
    while (b > a && isspace((unsigned char)s_[b - 1])) --b;
    s_ = s_.substr(a, b - a);
  }
  long toInt() const { return atol(s_.c_str()); }
  char charAt(unsigned int i) const { return i < s_.size() ? s_[i] : 0; }
  String& operator+=(const char* p) { s_ += p; return *this; }
  String& operator+=(const String& o) { s_ += o.s_; return *this; }
  String& operator+=(char c) { s_ += c; return *this; }
  String& operator=(const char* p) { s_ = p; return *this; }
  bool operator==(const String& o) const { return s_ == o.s_; }
  bool operator!=(const String& o) const { return s_ != o.s_; }
  friend String operator+(const String& a, const char* b) { String r(a); r.s_ += b; return r; }
  friend String operator+(const String& a, const String& b) { String r(a); r.s_ += b.s_; return r; }
  friend String operator+(const char* a, const String& b) { String r(a); r.s_ += b.s_; return r; }
  std::string s_;
};

class Print {
 public:
  size_t print(const String& s) { return emit(s.c_str()); }
  size_t print(const char* s) { return emit(s); }
  size_t println(const char* s) { emit(s); return emit("\n"); }
  size_t println(const String& s) { emit(s.c_str()); return emit("\n"); }
  size_t printf(const char* fmt, ...) __attribute__((format(printf, 2, 3))) {
    char buf[512];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    return emit(buf);
  }

 private:
  size_t emit(const char* s) {
    sim().serialOut += s;
    if (sim().echo) fputs(s, stdout);
    return strlen(s);
  }
};

class HardwareSerial : public Print {
 public:
  void begin(unsigned long) {}
  int available() { return (int)(sim().serialIn.size() - sim().serialInPos); }
  int read() { return sim().serialInPos < sim().serialIn.size() ? (unsigned char)sim().serialIn[sim().serialInPos++] : -1; }
};
inline HardwareSerial& simSerial() {
  static HardwareSerial s;
  return s;
}
#define Serial simSerial()
