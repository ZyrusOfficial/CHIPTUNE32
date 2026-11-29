// A software model of the ESP32 hardware the sketch talks to: clock, 1 kHz timer, flash drive,
// web server (with faults), button pins, LEDC timers, serial port. Test code only.
#pragma once
#include <dirent.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <algorithm>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>

struct LedcRec {
  uint64_t tUs;
  int ch;
  uint32_t hz;
  uint32_t duty;
};

// What the screen chip has received (an SSD1306 128 x 32 over I2C).
struct OledModel {
  bool present = true;
  uint8_t addr = 0x3C;
  bool on = false;
  int mux = 0, segRemap = 0, comDir = 0, chargePump = 0, comPins = 0, contrast = 0, addressingMode = 2;
  uint8_t gddram[512] = {0};
  int colStart = 0, colEnd = 127, pageStart = 0, pageEnd = 3, curCol = 0, curPage = 0;
  int badCommands = 0;       // commands the real chip would not understand
  int oversized = 0;         // transactions longer than 32 bytes (too long for small Wire buffers)
  int transactions = 0;      // transactions that reached the screen
  int dataBytes = 0;
  int frameBytes = 0;
  std::vector<std::vector<uint8_t>> frames;  // every complete picture the screen received
};

struct Sim {
  uint64_t timeUs = 0;
  // 1 kHz timer (esp_timer)
  void (*timerCb)(void*) = nullptr;
  void* timerArg = nullptr;
  bool timerOn = false;
  uint64_t nextTickUs = 0;
  void (*onTickPre)() = nullptr;  // test hook, called just before every timer tick
  // serial
  std::string serialOut;
  std::string serialIn;
  size_t serialInPos = 0;
  bool echo = false;
  // wifi + server
  bool wifiUp = true;
  bool connected = false;
  std::string serverDir;
  int requests = 0;
  std::map<std::string, int> hits;
  std::map<std::string, std::string> faults;  // file name -> "404" | "truncate" | "corrupt"
  // flash drive
  std::string fsDir;
  size_t fsCapacity = 1500000;
  bool nameWithSlash = false;
  // pins
  std::map<int, int> pinModeOf;
  std::map<int, int> pinLevel;
  std::set<int> pressedPins;  // buttons currently held down (each connects its pin to GND)
  // LEDC
  uint32_t hzOfTimer[8] = {0};
  uint32_t dutyOfCh[8] = {0};
  uint32_t pendingDuty[8] = {0};
  int timerOfCh[8] = {-1, -1, -1, -1, -1, -1, -1, -1};
  int pinOfCh[8] = {-1, -1, -1, -1, -1, -1, -1, -1};
  int badLedcCalls = 0;  // out-of-range frequency requests the real chip would refuse
  std::vector<LedcRec> ledc;
  // I2C and the screen
  int i2cSda = -1, i2cScl = -1, i2cAttempts = 0;
  uint32_t i2cClock = 0;
  OledModel oled;
};

inline Sim& sim() {
  static Sim s;
  return s;
}

inline void simAdvanceUs(uint64_t us) {
  Sim& s = sim();
  uint64_t target = s.timeUs + us;
  while (s.timeUs < target) {
    uint64_t step = target - s.timeUs;
    if (s.timerOn && s.nextTickUs > s.timeUs && s.nextTickUs - s.timeUs < step) step = s.nextTickUs - s.timeUs;
    s.timeUs += step;
    if (s.timerOn && s.timeUs >= s.nextTickUs) {
      s.nextTickUs += 1000;
      if (s.onTickPre) s.onTickPre();
      s.timerCb(s.timerArg);
    }
  }
}

inline size_t simFsUsed() {
  size_t total = 0;
  DIR* d = opendir(sim().fsDir.c_str());
  if (!d) return 0;
  while (dirent* e = readdir(d)) {
    if (e->d_name[0] == '.') continue;
    struct stat st;
    if (stat((sim().fsDir + "/" + e->d_name).c_str(), &st) == 0) total += (size_t)st.st_size;
  }
  closedir(d);
  return total;
}

inline void simSnapshot(int ch) {
  Sim& s = sim();
  int t = s.timerOfCh[ch];
  s.ledc.push_back({s.timeUs, ch, t >= 0 ? s.hzOfTimer[t] : 0, s.dutyOfCh[ch]});
}
