#pragma once
#include "Arduino.h"

class TwoWire {
 public:
  bool begin(int sda, int scl) {
    sim().i2cSda = sda;
    sim().i2cScl = scl;
    return true;
  }
  void setClock(uint32_t hz) { sim().i2cClock = hz; }
  void beginTransmission(uint8_t a) {
    addr_ = a;
    buf_.clear();
  }
  size_t write(uint8_t b) {
    buf_.push_back(b);
    return 1;
  }
  size_t write(const uint8_t* d, size_t n) {
    buf_.insert(buf_.end(), d, d + n);
    return n;
  }
  uint8_t endTransmission() {
    Sim& s = sim();
    OledModel& o = s.oled;
    ++s.i2cAttempts;
    simAdvanceUs(buf_.size() * 25 + 40);  // about 9 bits per byte at 400 kHz, plus start and stop
    if (!o.present || addr_ != o.addr) return 2;  // nobody answered at this address
    ++o.transactions;
    if (buf_.size() > 32) ++o.oversized;
    if (buf_.empty()) return 0;
    uint8_t control = buf_[0];
    if (control == 0x00) commands();
    else if (control == 0x40) data();
    else ++o.badCommands;
    return 0;
  }

 private:
  void commands() {
    OledModel& o = sim().oled;
    size_t i = 1;
    auto arg = [&](int& dst) {
      if (i + 1 < buf_.size()) dst = buf_[i + 1];
      else ++o.badCommands;
      i += 2;
    };
    while (i < buf_.size()) {
      uint8_t c = buf_[i];
      if (c == 0xAE) { o.on = false; ++i; }
      else if (c == 0xAF) { o.on = true; ++i; }
      else if (c == 0xA8) arg(o.mux);
      else if (c == 0x8D) arg(o.chargePump);
      else if (c == 0xDA) arg(o.comPins);
      else if (c == 0x81) arg(o.contrast);
      else if (c == 0x20) arg(o.addressingMode);
      else if (c == 0xD5 || c == 0xD3 || c == 0xD9 || c == 0xDB) { int dummy; arg(dummy); }
      else if (c == 0xA0 || c == 0xA1) { o.segRemap = c; ++i; }
      else if (c == 0xC0 || c == 0xC8) { o.comDir = c; ++i; }
      else if ((c >= 0x40 && c <= 0x7F) || c == 0xA4 || c == 0xA6 || c == 0x2E) ++i;
      else if (c == 0x21 || c == 0x22) {
        if (i + 2 >= buf_.size()) { ++o.badCommands; break; }
        if (c == 0x21) { o.colStart = buf_[i + 1]; o.colEnd = buf_[i + 2]; o.curCol = o.colStart; }
        else { o.pageStart = buf_[i + 1]; o.pageEnd = buf_[i + 2]; o.curPage = o.pageStart; }
        i += 3;
      } else { ++o.badCommands; ++i; }
    }
  }
  void data() {
    OledModel& o = sim().oled;
    for (size_t i = 1; i < buf_.size(); i++) {
      o.gddram[o.curPage * 128 + o.curCol] = buf_[i];
      ++o.dataBytes;
      if (++o.curCol > o.colEnd) {
        o.curCol = o.colStart;
        if (++o.curPage > o.pageEnd) {  // the whole window was written: this is a finished picture
          o.curPage = o.pageStart;
          if (o.frames.size() < 20000) o.frames.push_back(std::vector<uint8_t>(o.gddram, o.gddram + 512));
        }
      }
    }
  }
  uint8_t addr_ = 0;
  std::vector<uint8_t> buf_;
};
inline TwoWire& simWire() {
  static TwoWire w;
  return w;
}
#define Wire simWire()
