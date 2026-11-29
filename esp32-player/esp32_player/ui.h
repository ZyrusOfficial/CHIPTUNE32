// What the 128 x 32 screen shows. Portable code (tested on a PC): it only draws into a Canvas.
//
//  LIST (browsing)             PLAYING                       DOWNLOADING            SPLASH / MESSAGES
//   3 Piano Chords        v     > Green Hill Zone      2:14    o   Downloading       [note] CHIPTUNE
//  >4 Final Boss Bat      ~    0:47     |#| | |#|              45%   3.1 KB          8-bit player   .ill
//   5 Dense Tracks        v    [#########-----------]         [####-------------]    (message: framed text)
//  4/12   OK play    3:21
//   v = saved on the player, ~ = needs a download (cloud)
#pragma once
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "canvas.h"
#include "icons.h"

namespace ct {

class Ui {
 public:
  enum Mode : uint8_t { MODE_SPLASH, MODE_MESSAGE, MODE_LIST, MODE_DOWNLOADING, MODE_PLAYING };

  struct Row {
    char title[48];
    bool valid;  // false = no song on this line
    bool saved;  // song file is already on the player
  };

  Ui()
      : mode_(MODE_SPLASH), selIndex_(0), count_(0), length_(0), elapsed_(0), permille_(0), size_(0), since_(0), flashUntil_(0),
        flashing_(false), paused_(false), wifiBars_(-1), pxPerSec_(30), holdMs_(1200) {
    title_[0] = status_[0] = msg1_[0] = msg2_[0] = flash1_[0] = flash2_[0] = 0;
    for (int i = 0; i < 3; i++) {
      rows_[i].title[0] = 0;
      rows_[i].valid = rows_[i].saved = false;
      nums_[i] = 0;
    }
    for (int v = 0; v < 4; v++) levels_[v] = 0;
  }

  // How fast long titles scroll (pixels per second) and how long they wait before they start.
  void setMarquee(uint16_t pxPerSec, uint16_t holdMs) {
    pxPerSec_ = pxPerSec;
    holdMs_ = holdMs;
  }

  // Start-up screen. wifiBars: 0-4 draws the signal strength, -1 hides it.
  void showSplash(const char* status, int wifiBars) {
    mode_ = MODE_SPLASH;
    copy(status_, status, 13);
    wifiBars_ = wifiBars;
    flashing_ = false;
  }

  // An information message that stays until something else is shown.
  void showMessage(const char* line1, const char* line2) {
    mode_ = MODE_MESSAGE;
    copy(msg1_, line1, kMsgCols);
    copy(msg2_, line2, kMsgCols);
    flashing_ = false;
  }

  // An error message (with a warning mark) that covers the screen for a few seconds, then goes away by itself.
  void flashMessage(const char* line1, const char* line2, uint32_t nowMs, uint32_t durationMs) {
    copy(flash1_, line1, kMsgCols);
    copy(flash2_, line2, kMsgCols);
    flashUntil_ = nowMs + durationMs;
    flashing_ = true;
  }

  // Browsing: rows[0] = song before, rows[1] = the picked song, rows[2] = song after (rows may be invalid).
  void showList(int index, int count, const Row rows[3], uint32_t lengthMs, uint32_t nowMs) {
    bool same = mode_ == MODE_LIST && strncmp(rows_[1].title, rows[1].title, sizeof(rows_[1].title) - 1) == 0;
    mode_ = MODE_LIST;
    selIndex_ = index;
    count_ = count;
    length_ = lengthMs;
    for (int i = 0; i < 3; i++) {
      copy(rows_[i].title, rows[i].title, sizeof(rows_[i].title) - 1);
      rows_[i].valid = rows[i].valid;
      rows_[i].saved = rows[i].saved;
    }
    int n = count > 0 ? count : 1;
    nums_[0] = (index + n - 1) % n + 1;
    nums_[1] = index + 1;
    nums_[2] = (index + 1) % n + 1;
    if (!same) since_ = nowMs;
    flashing_ = false;
  }

  void showDownload(const char* title, uint32_t sizeBytes, uint32_t nowMs) {
    mode_ = MODE_DOWNLOADING;
    copy(title_, title, sizeof(title_) - 1);
    size_ = sizeBytes;
    permille_ = 0;
    since_ = nowMs;
    flashing_ = false;
  }

  void showPlaying(const char* title, uint32_t lengthMs, uint32_t nowMs) {
    if (mode_ != MODE_PLAYING || strncmp(title_, title, sizeof(title_) - 1) != 0) since_ = nowMs;
    mode_ = MODE_PLAYING;
    copy(title_, title, sizeof(title_) - 1);
    length_ = lengthMs;
    elapsed_ = 0;
    paused_ = false;
    for (int v = 0; v < 4; v++) levels_[v] = 0;
  }

  void setPaused(bool p) { paused_ = p; }
  void setElapsed(uint32_t ms) { elapsed_ = ms; }
  void setPermille(uint32_t p) { permille_ = p > 1000 ? 1000 : p; }
  void setLevels(const uint8_t lv[4]) {
    for (int v = 0; v < 4; v++) levels_[v] = lv[v];
  }
  Mode mode() const { return mode_; }

  void render(Canvas& c, uint32_t nowMs) {
    c.clear();
    if (flashing_ && (int32_t)(nowMs - flashUntil_) >= 0) flashing_ = false;
    if (flashing_) drawFrame(c, flash1_, flash2_, true);
    else if (mode_ == MODE_MESSAGE) drawFrame(c, msg1_, msg2_, false);
    else if (mode_ == MODE_SPLASH) drawSplash(c);
    else if (mode_ == MODE_LIST) drawList(c, nowMs);
    else if (mode_ == MODE_DOWNLOADING) drawDownload(c, nowMs);
    else drawPlaying(c, nowMs);
  }

 private:
  static const int kMsgCols = 17;  // characters that fit inside the message frame

  static void copy(char* dst, const char* src, size_t max) {  // printable ASCII only, cut to max characters
    size_t n = 0;
    for (; src[n] && n < max; n++) dst[n] = (src[n] >= 32 && src[n] <= 126) ? src[n] : '?';
    dst[n] = 0;
  }

  static void clock(char* out, size_t n, uint32_t ms) {
    uint32_t s = ms / 1000;
    uint32_t m = s / 60;
    if (m > 99) {
      m = 99;
      s = 59;
    }
    snprintf(out, n, "%u:%02u", (unsigned)m, (unsigned)(s % 60));
  }

  // Draws a title inside the window x0..x1. Too long: it waits, then scrolls left and wraps around.
  void drawTitle(Canvas& c, const char* t, int y, int x0, int x1, bool inv, bool scroll, uint32_t nowMs) const {
    int w = Canvas::textWidth(t);
    if (!scroll || w <= x1 - x0) {
      c.textEx(x0, y, t, 1, inv, x0, x1);
      return;
    }
    int cycle = w + 24;
    int32_t t0 = (int32_t)(nowMs - since_) - (int32_t)holdMs_;
    int off = t0 > 0 ? (int)((((uint32_t)t0 * pxPerSec_) / 1000u) % (uint32_t)cycle) : 0;
    c.textEx(x0 - off, y, t, 1, inv, x0, x1);
    c.textEx(x0 - off + cycle, y, t, 1, inv, x0, x1);
  }

  void drawFrame(Canvas& c, const char* l1, const char* l2, bool error) const {
    c.rect(0, 0, Canvas::kWidth, Canvas::kHeight);
    c.rect(2, 2, Canvas::kWidth - 4, Canvas::kHeight - 4);
    if (error) {  // "!"
      c.fillRect(8, 8, 3, 9, true);
      c.fillRect(8, 20, 3, 3, true);
    } else {  // "i"
      c.fillRect(8, 8, 3, 3, true);
      c.fillRect(8, 12, 3, 9, true);
    }
    c.textEx(20, 6, l1, 1, false, 20, 124);
    c.textEx(20, 17, l2, 1, false, 20, 124);
  }

  void drawSplash(Canvas& c) const {
    c.bitmap(8, 8, ICON_NOTE, ICON_NOTE_W, ICON_NOTE_H, 2);
    c.textEx(30, 5, "CHIPTUNE", 2, false, 0, Canvas::kWidth);
    c.textEx(30, 22, status_, 1, false, 30, wifiBars_ >= 0 ? 110 : 128);
    if (wifiBars_ >= 0) {
      for (int i = 0; i < 4; i++) {
        int h = 2 + i * 2;
        if (i < wifiBars_) c.fillRect(112 + i * 3, 29 - h, 2, h, true);
        else c.fillRect(112 + i * 3, 28, 2, 1, true);
      }
    }
  }

  void drawList(Canvas& c, uint32_t nowMs) const {
    for (int i = 0; i < 3; i++) {
      int y = i * 8;
      bool sel = i == 1;
      if (!rows_[i].valid) continue;
      char prefix[8];
      snprintf(prefix, sizeof(prefix), "%c%2d ", sel ? '>' : ' ', nums_[i]);
      if (sel) c.fillRect(0, y, Canvas::kWidth, 8, true);
      c.textEx(0, y, prefix, 1, sel, 0, 24);
      drawTitle(c, rows_[i].title, y, 24, 116, sel, sel, nowMs);
      if (rows_[i].saved) c.bitmap(119, y + 1, ICON_CHECK, ICON_CHECK_W, ICON_CHECK_H, 1, sel);
      else c.bitmap(119, y + 2, ICON_CLOUD, ICON_CLOUD_W, ICON_CLOUD_H, 1, sel);
    }
    char left[16], len[16];
    snprintf(left, sizeof(left), "%d/%d", selIndex_ + 1, count_);
    clock(len, sizeof(len), length_);
    c.textEx(0, 24, left, 1, false, 0, 40);
    c.textEx(44, 24, "OK play", 1, false, 44, 96);
    c.textEx(Canvas::kWidth - Canvas::textWidth(len), 24, len, 1, false, 96, Canvas::kWidth);
  }

  void drawPlaying(Canvas& c, uint32_t nowMs) const {
    char total[16], now[16];
    clock(total, sizeof(total), length_);
    clock(now, sizeof(now), elapsed_);
    if (paused_) c.bitmap(0, 0, ICON_PAUSE, ICON_PAUSE_W, ICON_PAUSE_H);
    else c.bitmap(0, 0, ICON_PLAY, ICON_PLAY_W, ICON_PLAY_H);
    int totalX = Canvas::kWidth - Canvas::textWidth(total);
    c.textEx(totalX, 0, total, 1, false, totalX, Canvas::kWidth);
    drawTitle(c, title_, 0, 10, totalX - 4, false, true, nowMs);

    bool showTime = !paused_ || ((nowMs / 500u) % 2u) == 0;  // the time blinks while paused
    if (showTime) c.textEx(0, 10, now, 2, false, 0, 62);
    for (int v = 0; v < 4; v++) {  // one meter per buzzer
      int h = paused_ ? 1 : (int)levels_[v] * 14 / 255;
      if (h < 1) h = 1;
      c.fillRect(64 + v * 16, 25 - h, 12, h, true);
    }
    uint32_t p = length_ ? (uint32_t)((uint64_t)elapsed_ * 1000 / length_) : 0;
    bar(c, p);
  }

  void drawDownload(Canvas& c, uint32_t nowMs) const {
    static const int8_t dx[8] = {7, 5, 0, -5, -7, -5, 0, 5};
    static const int8_t dy[8] = {0, 5, 7, 5, 0, -5, -7, -5};
    int f = (int)((nowMs / 100u) % 8u);  // the bright part of the ring moves around
    for (int k = 0; k < 8; k++) {
      int x = 10 + dx[k], y = 15 + dy[k];
      int age = (f - k + 8) % 8;
      if (age < 3) c.fillRect(x - 1, y - 1, 3, 3, true);
      else c.pixel(x, y, true);
    }
    c.textEx(22, 1, "Downloading", 1, false, 22, Canvas::kWidth);
    char pct[16], sz[40];
    snprintf(pct, sizeof(pct), "%u%%", (unsigned)(permille_ / 10));
    c.textEx(22, 11, pct, 2, false, 22, 76);
    if (size_ < 1000) snprintf(sz, sizeof(sz), "%u B", (unsigned)size_);
    else if (size_ < 1000000) snprintf(sz, sizeof(sz), "%u.%u KB", (unsigned)(size_ / 1000), (unsigned)(size_ % 1000 / 100));
    else snprintf(sz, sizeof(sz), "%u.%u MB", (unsigned)(size_ / 1000000), (unsigned)(size_ % 1000000 / 100000));
    c.textEx(76, 14, sz, 1, false, 76, Canvas::kWidth);
    bar(c, permille_);
  }

  static void bar(Canvas& c, uint32_t permille) {
    if (permille > 1000) permille = 1000;
    c.rect(0, 27, Canvas::kWidth, 4);
    c.fillRect(1, 28, (int)((uint32_t)(Canvas::kWidth - 2) * permille / 1000), 2, true);
  }

  Mode mode_;
  int selIndex_, count_;
  uint32_t length_, elapsed_, permille_, size_, since_, flashUntil_;
  bool flashing_, paused_;
  int wifiBars_;
  uint16_t pxPerSec_, holdMs_;
  char title_[48];
  char status_[16];
  char msg1_[kMsgCols + 1], msg2_[kMsgCols + 1], flash1_[kMsgCols + 1], flash2_[kMsgCols + 1];
  Row rows_[3];
  int nums_[3];
  uint8_t levels_[4];
};

}  // namespace ct
