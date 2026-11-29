// Tells you which song is selected using beeps, without blocking the main loop.
// A short high tick, then one LONG low beep per ten, then one SHORT high beep per one.
//   song 7  = tick, 7 short beeps          song 12 = tick, 1 long, 2 short
//   song 20 = tick, 2 long, no short       song 45 = tick, 4 long, 5 short
// Portable code (tested on a PC). Only use it while no song is playing: it uses voice 1.
#pragma once
#include <stdint.h>
#include "player_core.h"

namespace ct {

class Announcer {
 public:
  explicit Announcer(Output* out) : out_(out), n_(0), idx_(0), active_(false), sounding_(false), nextAt_(0) {}

  void start(unsigned number, uint32_t nowMs) {
    cancel();
    n_ = 0;
    add(2000, 40, 250);  // tick: "something happened"
    unsigned tens = number / 10, ones = number % 10;
    if (tens > 9) tens = 9;
    for (unsigned i = 0; i < tens; i++) add(1100, 220, 130);
    if (tens > 0 && ones > 0) steps_[n_ - 1].gapMs = 320;  // clear pause between the tens and the ones
    for (unsigned i = 0; i < ones; i++) add(2200, 70, 110);
    idx_ = 0;
    sounding_ = false;
    active_ = true;
    nextAt_ = nowMs;
  }

  void update(uint32_t nowMs) {
    if (!active_ || (int32_t)(nowMs - nextAt_) < 0) return;
    if (!sounding_) {
      if (idx_ >= n_) {
        active_ = false;
        return;
      }
      out_->tone(0, steps_[idx_].hz, 500);
      sounding_ = true;
      nextAt_ = nowMs + steps_[idx_].onMs;
    } else {
      out_->silence(0);
      sounding_ = false;
      nextAt_ = nowMs + steps_[idx_].gapMs;
      ++idx_;
      if (idx_ >= n_) active_ = false;
    }
  }

  void cancel() {
    if (sounding_) out_->silence(0);
    sounding_ = false;
    active_ = false;
  }

  bool busy() const { return active_; }

 private:
  struct Step {
    uint16_t hz, onMs, gapMs;
  };
  void add(uint16_t hz, uint16_t onMs, uint16_t gapMs) {
    if (n_ < 20) {
      steps_[n_].hz = hz;
      steps_[n_].onMs = onMs;
      steps_[n_].gapMs = gapMs;
      ++n_;
    }
  }

  Output* out_;
  Step steps_[20];
  uint8_t n_, idx_;
  bool active_, sounding_;
  uint32_t nextAt_;
};

}  // namespace ct
