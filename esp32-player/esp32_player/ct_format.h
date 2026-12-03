// Decoder for the CT1 text song format and the catalog.txt list.
// Portable C++11 (no Arduino code), so it is tested on a PC. Format description: converter/src/text.ts
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace ct {

enum EventType : uint8_t { EV_ON = 0, EV_OFF = 1, EV_DRUM = 2, EV_END = 3 };
enum NoteShape : uint8_t { SHAPE_SUSTAIN = 0, SHAPE_ACCENT = 1, SHAPE_PLUCK = 2, SHAPE_VIBRATO = 3 };

struct Event {
  uint32_t delta;  // milliseconds since the previous event
  uint8_t type;    // EventType
  uint8_t voice;   // buzzer 0-3
  uint8_t value;   // MIDI note (ON) or drum id (DRUM)
  uint8_t vel;     // loudness 1-15 (0 when not used)
  uint8_t shape;   // NoteShape 0-3 (0 = SHAPE_SUSTAIN)
};

struct Header {
  uint32_t lengthMs;
  uint32_t eventCount;  // lines after the header, including the END line
  char title[48];
};

// Anything that can deliver bytes one at a time (a file on the ESP32, a buffer in the tests).
class ByteSource {
 public:
  virtual ~ByteSource() {}
  virtual int read() = 0;  // next byte 0-255, or -1 at the end
};

enum ReadResult : uint8_t {
  RR_EVENT,  // a normal event was read
  RR_END,    // the END event was read (it is filled in too and must still be played)
  RR_EOF,    // no more data
  RR_ERROR   // bad line, see EventReader::error()
};

namespace detail {
inline bool isDigit(char c) { return c >= '0' && c <= '9'; }

inline bool parseUint(const char*& p, uint32_t& v) {
  if (!isDigit(*p)) return false;
  uint64_t acc = 0;
  while (isDigit(*p)) {
    acc = acc * 10 + (uint64_t)(*p - '0');
    if (acc > 0xFFFFFFFFull) return false;
    ++p;
  }
  v = (uint32_t)acc;
  return true;
}

inline int hexDigit(char c) {  // 0-9 a-f
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

inline int hexVal(char c) {
  if (c >= '1' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}
}  // namespace detail

class EventReader {
 public:
  static const size_t kMaxLine = 96;

  explicit EventReader(ByteSource* src) : src_(src), line_(0), err_(nullptr) {
    for (int i = 0; i < 4; i++) {
      vel_[i] = 15;
      shape_[i] = SHAPE_SUSTAIN;
    }
  }

  // Reads the first line. Call once before next().
  bool readHeader(Header& h) {
    char buf[kMaxLine];
    int n = nextLine(buf);
    if (n < 0) return fail(n == -1 ? "empty file" : "bad first line");
    const char* p = buf;
    if (strncmp(p, "CT1 ", 4) != 0) return fail("not a CT1 song file");
    p += 4;
    uint32_t len = 0, cnt = 0;
    if (!detail::parseUint(p, len) || *p != ' ') return fail("bad length in header");
    ++p;
    if (!detail::parseUint(p, cnt) || *p != ' ') return fail("bad event count in header");
    ++p;
    size_t tl = strlen(p);
    if (tl == 0) return fail("missing title in header");
    if (tl >= sizeof(h.title)) tl = sizeof(h.title) - 1;
    memcpy(h.title, p, tl);
    h.title[tl] = 0;
    h.lengthMs = len;
    h.eventCount = cnt;
    return true;
  }

  ReadResult next(Event& e) {
    char buf[kMaxLine];
    for (;;) {
      int n = nextLine(buf);
      if (n == -1) return RR_EOF;
      if (n == -2) return bad("line too long");
      if (n == -3) return bad("file is cut off in the middle of a line");
      if (n == 0) continue;  // blank line
      return parseEvent(buf, e);
    }
  }

  const char* error() const { return err_; }
  uint32_t line() const { return line_; }

 private:
  bool fail(const char* msg) {
    err_ = msg;
    return false;
  }
  ReadResult bad(const char* msg) {
    err_ = msg;
    return RR_ERROR;
  }

  // Returns line length, -1 at end of data, -2 line too long, -3 data ended before the newline.
  int nextLine(char* buf) {
    size_t n = 0;
    bool any = false, tooLong = false;
    for (;;) {
      int c = src_->read();
      if (c < 0) {
        if (!any) return -1;
        ++line_;
        return -3;
      }
      any = true;
      if (c == '\n') break;
      if (c == '\r') continue;
      if (n < kMaxLine - 1) buf[n++] = (char)c;
      else tooLong = true;
    }
    ++line_;
    buf[n] = 0;
    return tooLong ? -2 : (int)n;
  }

  bool parseVel(const char*& p, int& vel) {
    vel = -1;
    if (*p != '.') return true;
    ++p;
    int v = detail::hexVal(*p);
    if (v < 0) return false;
    vel = v;
    ++p;
    return true;
  }

  bool parseShape(const char*& p, int& sh) {
    sh = -1;
    if (*p != '~') return true;
    ++p;
    if (*p == 's') sh = SHAPE_SUSTAIN;
    else if (*p == 'a') sh = SHAPE_ACCENT;
    else if (*p == 'p') sh = SHAPE_PLUCK;
    else if (*p == 'v') sh = SHAPE_VIBRATO;
    else return false;
    ++p;
    return true;
  }

  ReadResult parseEvent(const char* p, Event& e) {
    uint32_t delta = 0;
    if (detail::isDigit(*p) && !detail::parseUint(p, delta)) return bad("time step too large");
    char code = *p;
    if (code == 0) return bad("line has no event code");
    ++p;
    uint32_t value = 0;
    int vel = -1;
    int sh = -1;
    e.shape = SHAPE_SUSTAIN;
    if ((code >= 'A' && code <= 'C') || code == 'F') {  // note on buzzer 1, 2, 3, 4
      if (!detail::parseUint(p, value) || value > 127) return bad("bad note number");
      if (!parseVel(p, vel)) return bad("bad loudness");
      if (!parseShape(p, sh)) return bad("bad note shape");
      e.type = EV_ON;
      e.voice = (uint8_t)(code == 'F' ? 3 : code - 'A');
      if (vel >= 0) vel_[e.voice] = (uint8_t)vel;
      if (sh >= 0) shape_[e.voice] = (uint8_t)sh;
      e.vel = vel_[e.voice];
      e.shape = shape_[e.voice];
    } else if ((code >= 'a' && code <= 'c') || code == 'f') {
      e.type = EV_OFF;
      e.voice = (uint8_t)(code == 'f' ? 3 : code - 'a');
      e.vel = 0;
    } else if (code == 'D' || code == 'G' || code == 'H' || code == 'I') {  // drum hit on buzzer 4, 1, 2, 3
      if (!detail::parseUint(p, value) || value > 5) return bad("bad drum number");
      if (!parseVel(p, vel)) return bad("bad loudness");
      e.type = EV_DRUM;
      e.voice = (uint8_t)(code == 'D' ? 3 : code - 'G');
      if (vel >= 0) vel_[e.voice] = (uint8_t)vel;
      e.vel = vel_[e.voice];
    } else if (code == 'E') {
      e.type = EV_END;
      e.voice = 0;
      e.vel = 0;
    } else {
      return bad("unknown event code");
    }
    if (*p != 0) return bad("extra characters at end of line");
    e.delta = delta;
    e.value = (uint8_t)value;
    return code == 'E' ? RR_END : RR_EVENT;
  }

  ByteSource* src_;
  uint32_t line_;
  const char* err_;
  uint8_t vel_[4];
  uint8_t shape_[4];
};

// ---- catalog.txt -----------------------------------------------------------------------------

struct CatalogEntry {
  char file[32];
  uint32_t size;
  uint32_t crc;  // CRC-32 of the whole song file
  uint32_t lengthMs;
  char title[48];
};

// Standard CRC-32 (the one used by zlib and PNG). Start with crc32Begin(), add every byte, finish with crc32End().
inline uint32_t crc32Begin() { return 0xFFFFFFFFu; }
inline uint32_t crc32Add(uint32_t c, uint8_t b) {
  c ^= b;
  for (int k = 0; k < 8; k++) c = (c & 1) ? (c >> 1) ^ 0xEDB88320u : c >> 1;
  return c;
}
inline uint32_t crc32End(uint32_t c) { return c ^ 0xFFFFFFFFu; }

// File names from the network must be plain "name.ct" (lowercase letters, digits, underscore).
inline bool validSongFileName(const char* f) {
  size_t n = strlen(f);
  if (n < 4 || n > 27) return false;
  if (strcmp(f + n - 3, ".ct") != 0) return false;
  for (size_t i = 0; i < n - 3; i++) {
    char c = f[i];
    if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) return false;
  }
  return true;
}

// Parses the whole catalog text. Returns the number of songs stored in out[] (at most maxEntries),
// or -1 when the first line is not "CATALOG 2". Bad lines are skipped.
inline int parseCatalog(const char* text, size_t len, CatalogEntry* out, int maxEntries) {
  if (len >= 3 && (uint8_t)text[0] == 0xEF && (uint8_t)text[1] == 0xBB && (uint8_t)text[2] == 0xBF) {
    text += 3;
    len -= 3;
  }
  const char* p = text;
  const char* end = text + len;
  bool first = true;
  int count = 0;
  while (p < end) {
    const char* e = p;
    while (e < end && *e != '\n') ++e;
    const char* lineEnd = e;
    if (lineEnd > p && lineEnd[-1] == '\r') --lineEnd;
    if (first) {
      first = false;
      if ((size_t)(lineEnd - p) != 9 || strncmp(p, "CATALOG 2", 9) != 0) return -1;
    } else if (lineEnd > p && count < maxEntries) {
      // fields: file <TAB> size <TAB> crc (hex) <TAB> length <TAB> title
      const char* f[5];
      const char* fe[5];
      const char* q = p;
      bool ok = true;
      for (int i = 0; i < 5 && ok; i++) {
        f[i] = q;
        if (i < 4) {
          while (q < lineEnd && *q != '\t') ++q;
          if (q >= lineEnd) ok = false;
          fe[i] = q;
          ++q;
        } else {
          fe[i] = lineEnd;
        }
      }
      if (ok) {
        size_t fl = (size_t)(fe[0] - f[0]);
        CatalogEntry c;
        memset(&c, 0, sizeof(c));
        if (fl > 0 && fl < sizeof(c.file)) {
          memcpy(c.file, f[0], fl);
          c.file[fl] = 0;
        } else {
          ok = false;
        }
        char num[16];
        for (int i = 1; i <= 3 && ok; i++) {
          size_t nl = (size_t)(fe[i] - f[i]);
          if (nl == 0 || nl >= sizeof(num)) {
            ok = false;
            break;
          }
          memcpy(num, f[i], nl);
          num[nl] = 0;
          const char* np = num;
          uint32_t v = 0;
          if (i == 2) {  // crc: 1-8 hex digits
            if (nl > 8) {
              ok = false;
              break;
            }
            for (; *np; ++np) {
              int h = detail::hexDigit(*np);
              if (h < 0) {
                ok = false;
                break;
              }
              v = (v << 4) | (uint32_t)h;
            }
            if (!ok) break;
          } else if (!detail::parseUint(np, v) || *np != 0) {
            ok = false;
            break;
          }
          if (i == 1) c.size = v;
          else if (i == 2) c.crc = v;
          else c.lengthMs = v;
        }
        if (ok && validSongFileName(c.file)) {
          size_t tl = (size_t)(fe[4] - f[4]);
          if (tl == 0) {
            strcpy(c.title, "Untitled");
          } else {
            if (tl >= sizeof(c.title)) tl = sizeof(c.title) - 1;
            memcpy(c.title, f[4], tl);
            c.title[tl] = 0;
          }
          out[count++] = c;
        }
      }
    }
    p = e < end ? e + 1 : end;
  }
  return first ? -1 : count;
}

}  // namespace ct
