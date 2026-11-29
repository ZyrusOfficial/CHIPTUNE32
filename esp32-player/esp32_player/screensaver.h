// Decides when the screen should dim or switch off, to protect the OLED from burn-in. Portable (tested on a PC).
#pragma once
#include <stdint.h>

namespace ct {

class ScreenSaver {
 public:
  enum Level : uint8_t { FULL, DIM, OFF };

  // dimAfterMs / offAfterMs: idle time (no button pressed, nothing playing). dimWhilePlayingMs: dims during music, never switches off.
  ScreenSaver(uint32_t dimAfterMs, uint32_t offAfterMs, uint32_t dimWhilePlayingMs)
      : dim_(dimAfterMs), off_(offAfterMs), dimPlaying_(dimWhilePlayingMs), last_(0) {}

  void touch(uint32_t nowMs) { last_ = nowMs; }  // any button press, song change or message

  Level update(uint32_t nowMs, bool playing) const {
    uint32_t idle = nowMs - last_;  // wrap-safe
    if (playing) return idle >= dimPlaying_ ? DIM : FULL;
    if (idle >= off_) return OFF;
    if (idle >= dim_) return DIM;
    return FULL;
  }

 private:
  uint32_t dim_, off_, dimPlaying_, last_;
};

}  // namespace ct
