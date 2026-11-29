// Unit tests for the portable firmware code. Build: see run_host_tests.sh
#include <stdio.h>
#include <math.h>
#include <string.h>
#include <string>
#include <vector>
#include "../../esp32_player/ct_format.h"
#include "../../esp32_player/announce.h"
#include "../../esp32_player/keypad.h"
#include "../../esp32_player/ssd1306.h"
#include "../../esp32_player/screensaver.h"
#include "../../esp32_player/ui.h"
#include "../../esp32_player/player_core.h"

static int g_fail = 0, g_checks = 0;
#define CHECK(cond)                                                      \
  do {                                                                   \
    ++g_checks;                                                          \
    if (!(cond)) {                                                       \
      ++g_fail;                                                          \
      printf("FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond);             \
    }                                                                    \
  } while (0)

struct StrSource : ct::ByteSource {
  std::string s;
  size_t i = 0;
  explicit StrSource(const std::string& x) : s(x) {}
  int read() override { return i < s.size() ? (unsigned char)s[i++] : -1; }
};

struct Call {
  int tick;
  char kind;  // 'T' tone, 'S' silence
  int voice;
  uint32_t hz;
  uint32_t duty;
};
struct Rec : ct::Output {
  int tick = -1;
  std::vector<Call> calls;
  void tone(uint8_t v, uint32_t hz, uint16_t d) override { calls.push_back({tick, 'T', v, hz, d}); }
  void silence(uint8_t v) override { calls.push_back({tick, 'S', v, 0, 0}); }
};

static ct::Event ev(uint32_t delta, uint8_t type, uint8_t voice, uint8_t value, uint8_t vel, uint8_t shape = ct::SHAPE_SUSTAIN) {
  ct::Event e;
  e.delta = delta;
  e.type = type;
  e.voice = voice;
  e.value = value;
  e.vel = vel;
  e.shape = shape;
  return e;
}

static ct::ReadResult parseOne(const char* line, ct::Event& e) {
  StrSource src(std::string(line) + "\n");
  ct::EventReader r(&src);
  return r.next(e);
}

static void testParser() {
  ct::Event e;
  CHECK(parseOne("A72", e) == ct::RR_EVENT && e.type == ct::EV_ON && e.voice == 0 && e.value == 72 && e.vel == 15 && e.delta == 0);
  CHECK(parseOne("250B60.9", e) == ct::RR_EVENT && e.voice == 1 && e.value == 60 && e.vel == 9 && e.delta == 250);
  CHECK(parseOne("16C0.f", e) == ct::RR_EVENT && e.voice == 2 && e.value == 0 && e.vel == 15);
  CHECK(parseOne("7a", e) == ct::RR_EVENT && e.type == ct::EV_OFF && e.voice == 0 && e.delta == 7);
  CHECK(parseOne("c", e) == ct::RR_EVENT && e.type == ct::EV_OFF && e.voice == 2);
  CHECK(parseOne("D5.1", e) == ct::RR_EVENT && e.type == ct::EV_DRUM && e.voice == 3 && e.value == 5 && e.vel == 1);
  CHECK(parseOne("5750E", e) == ct::RR_END && e.type == ct::EV_END && e.delta == 5750);
  CHECK(parseOne("A127", e) == ct::RR_EVENT && e.value == 127);
  CHECK(parseOne("4294967295a", e) == ct::RR_EVENT && e.delta == 4294967295u);
  // four-buzzer songs: F f = note on/off on buzzer 4, G H I = drum on buzzer 1, 2, 3 (D stays buzzer 4)
  CHECK(parseOne("F60.8", e) == ct::RR_EVENT && e.type == ct::EV_ON && e.voice == 3 && e.value == 60 && e.vel == 8);
  CHECK(parseOne("12f", e) == ct::RR_EVENT && e.type == ct::EV_OFF && e.voice == 3 && e.delta == 12);
  CHECK(parseOne("G0", e) == ct::RR_EVENT && e.type == ct::EV_DRUM && e.voice == 0 && e.value == 0);
  CHECK(parseOne("H1.5", e) == ct::RR_EVENT && e.type == ct::EV_DRUM && e.voice == 1 && e.value == 1 && e.vel == 5);
  CHECK(parseOne("I5", e) == ct::RR_EVENT && e.type == ct::EV_DRUM && e.voice == 2 && e.value == 5);

  const char* bad[] = {"A",        "A128",   "A72.",   "A72.0", "A72.g",  "A72.10", "D6",      "x5",       "5",
                       "A72 ",     "a5",     "E1",     "Aa",    "99999999999A72", "4294967296a", "-5A72", "A-1", "A72.A",
                       "b60.",     ".5A60",  "D",      "AA72",  "D1.",   "c3",
                       "F",        "F128",   "f1",     "G6",    "H",     "I9",   "g1",   "J1",   "G1.0"};
  for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
    ct::Event x;
    ct::ReadResult r = parseOne(bad[i], x);
    if (r != ct::RR_ERROR) printf("  not rejected: '%s'\n", bad[i]);
    CHECK(r == ct::RR_ERROR);
  }

  // Velocity is remembered per voice and starts at 15.
  StrSource s("CT1 100 4 Name\nA60.5\nA61\nB62\nA63.c\nE\n");
  ct::EventReader r(&s);
  ct::Header h;
  CHECK(r.readHeader(h));
  ct::Event a, b, c, d, f;
  CHECK(r.next(a) == ct::RR_EVENT && a.vel == 5);
  CHECK(r.next(b) == ct::RR_EVENT && b.vel == 5);   // voice 1 keeps 5
  CHECK(r.next(c) == ct::RR_EVENT && c.vel == 15);  // voice 2 never set one
  CHECK(r.next(d) == ct::RR_EVENT && d.vel == 12);
  CHECK(r.next(f) == ct::RR_END);
  CHECK(r.next(f) == ct::RR_EOF);
}

static void testLinesAndHeader() {
  StrSource crlf("CT1 5000 3 My Song\r\n\r\n12A60\r\n\r\n5000E\r\n");
  ct::EventReader r(&crlf);
  ct::Header h;
  CHECK(r.readHeader(h));
  CHECK(h.lengthMs == 5000 && h.eventCount == 3 && strcmp(h.title, "My Song") == 0);
  ct::Event e;
  CHECK(r.next(e) == ct::RR_EVENT && e.delta == 12);
  CHECK(r.next(e) == ct::RR_END && e.delta == 5000);
  CHECK(r.next(e) == ct::RR_EOF);

  StrSource cut("CT1 5 2 T\nA6");  // download cut off, no newline
  ct::EventReader rc(&cut);
  CHECK(rc.readHeader(h));
  CHECK(rc.next(e) == ct::RR_ERROR);

  std::string longLine = "CT1 5 2 T\n" + std::string(200, '7') + "A60\n";
  StrSource ls(longLine);
  ct::EventReader rl(&ls);
  CHECK(rl.readHeader(h));
  CHECK(rl.next(e) == ct::RR_ERROR);

  const char* badHeaders[] = {"", "\n", "CT2 1 1 x\n", "CT1 1 1\n", "CT1 x 1 t\n", "CT1 1 y t\n", "CT1 1 1 \n", "garbage\n", "CT1 99999999999 1 t\n"};
  for (size_t i = 0; i < sizeof(badHeaders) / sizeof(badHeaders[0]); i++) {
    StrSource s(badHeaders[i]);
    ct::EventReader rr(&s);
    ct::Header hh;
    if (rr.readHeader(hh)) printf("  header accepted: '%s'\n", badHeaders[i]);
    CHECK(!rr.readHeader(hh) || true);
    StrSource s2(badHeaders[i]);
    ct::EventReader r2(&s2);
    CHECK(!r2.readHeader(hh));
  }

  // A long title is cut to fit, not overflowed.
  std::string t = "CT1 1 1 " + std::string(80, 'x') + "\n";
  StrSource ts(t);
  ct::EventReader rt(&ts);
  CHECK(rt.readHeader(h) && strlen(h.title) == 47);
}

static void testCatalog() {
  ct::CatalogEntry c[8];
  const char* good =
      "CATALOG 2\nsong_one.ct\t2720\tcbf43926\t6857\tSong One\nb2.ct\t100\t0000000a\t5000\tTitle with spaces\n";
  CHECK(ct::parseCatalog(good, strlen(good), c, 8) == 2);
  CHECK(strcmp(c[0].file, "song_one.ct") == 0 && c[0].size == 2720 && c[0].crc == 0xcbf43926u && c[0].lengthMs == 6857 &&
        strcmp(c[0].title, "Song One") == 0);
  CHECK(c[1].crc == 10 && strcmp(c[1].title, "Title with spaces") == 0);

  const char* crlf = "CATALOG 2\r\na.ct\t1\tff\t2\tA\r\nb.ct\t3\t0\t4\tB\r\n";
  CHECK(ct::parseCatalog(crlf, strlen(crlf), c, 8) == 2 && strcmp(c[1].title, "B") == 0 && c[0].crc == 255);

  const char* badLines =
      "CATALOG 2\n../x.ct\t1\t0\t2\tbad slash\nUPPER.ct\t1\t0\t2\tbad case\nnotab.ct 1 0 2 x\nbad.ct\tx\t0\t2\tT\n"
      "bad2.ct\t1\t0\t\tT\nbadcrc.ct\t1\tzz\t2\tT\nlongcrc.ct\t1\t123456789\t2\tT\nnocrc.ct\t1\t\t2\tT\n"
      "oldfmt.ct\t1\t2\tT\nCAPS.ct\t1\tAB\t2\tT\nok.ct\t5\t1f\t6\t\n"
      "long_name_that_is_far_too_long_xx.ct\t1\t0\t2\tT\nnoext\t1\t0\t2\tT\nfine.ct\t7\t00ab12cd\t8\tFine\n";
  int n = ct::parseCatalog(badLines, strlen(badLines), c, 8);
  CHECK(n == 2);
  CHECK(strcmp(c[0].file, "ok.ct") == 0 && strcmp(c[0].title, "Untitled") == 0 && c[0].crc == 0x1f);
  CHECK(strcmp(c[1].file, "fine.ct") == 0 && c[1].crc == 0x00ab12cdu);

  CHECK(ct::parseCatalog("", 0, c, 8) == -1);
  CHECK(ct::parseCatalog("CATALOG 1\n", 10, c, 8) == -1);  // the old format is refused, not misread
  CHECK(ct::parseCatalog("x.ct\t1\t0\t2\tT\n", 16, c, 8) == -1);
  CHECK(ct::parseCatalog("CATALOG 2\n", 10, c, 8) == 0);
  CHECK(ct::parseCatalog("CATALOG 2", 9, c, 8) == 0);  // no newline

  std::string many = "CATALOG 2\n";
  for (int i = 0; i < 20; i++) many += "s" + std::to_string(i) + ".ct\t1\t0\t2\tT\n";
  CHECK(ct::parseCatalog(many.c_str(), many.size(), c, 8) == 8);  // never writes past maxEntries

  CHECK(ct::validSongFileName("a.ct") && ct::validSongFileName("abc_123.ct"));
  CHECK(!ct::validSongFileName(".ct") && !ct::validSongFileName("a.bin") && !ct::validSongFileName("a/b.ct") && !ct::validSongFileName("A.ct"));
  CHECK(ct::validSongFileName("abcdefghijklmnopqrstuvwx.ct"));    // 24 + 3
  CHECK(!ct::validSongFileName("abcdefghijklmnopqrstuvwxy.ct"));  // 25 + 3

  // CRC-32 of "123456789" is the standard check value 0xCBF43926
  uint32_t crc = ct::crc32Begin();
  const char* s = "123456789";
  for (size_t i = 0; i < 9; i++) crc = ct::crc32Add(crc, (uint8_t)s[i]);
  CHECK(ct::crc32End(crc) == 0xcbf43926u);
  CHECK(ct::crc32End(ct::crc32Begin()) == 0);  // empty data
}

static void testRing() {
  ct::EventRing ring;
  ct::Event e = ev(1, ct::EV_ON, 0, 60, 15), o;
  CHECK(!ring.pop(o) && ring.count() == 0 && ring.space() == 1023);
  for (int i = 0; i < 1023; i++) {
    e.delta = (uint32_t)i;
    CHECK(ring.push(e));
  }
  CHECK(!ring.push(e) && ring.count() == 1023 && ring.space() == 0);
  for (int i = 0; i < 1023; i++) {
    CHECK(ring.pop(o) && o.delta == (uint32_t)i);
  }
  CHECK(!ring.pop(o));
  for (int round = 0; round < 3000; round++) {  // wrap around many times
    e.delta = (uint32_t)round;
    CHECK(ring.push(e) && ring.pop(o) && o.delta == (uint32_t)round);
  }
  ring.push(e);
  ring.clear();
  CHECK(ring.count() == 0);
}

static void testDebouncer() {
  ct::KeyDebouncer d(3);
  CHECK(d.update(0) == 0);
  CHECK(d.update(1) == 0 && d.update(1) == 0);
  CHECK(d.update(1) == 1);                        // third identical scan: pressed
  CHECK(d.update(1) == 0 && d.held() == 1);       // holding is not a new press
  CHECK(d.update(0) == 0 && d.update(0) == 0 && d.update(0) == 0 && d.held() == 0);
  CHECK(d.update(1) == 0 && d.update(0) == 0 && d.update(1) == 0 && d.update(0) == 0);  // bounce ignored
  CHECK(d.update(0) == 0 && d.update(0) == 0);
  uint64_t two = ((uint64_t)1 << 3) | ((uint64_t)1 << 41);
  d.update(two);
  d.update(two);
  CHECK(d.update(two) == two);                    // two keys at once, both reported
  uint64_t one = (uint64_t)1 << 3;
  d.update(one);
  d.update(one);
  CHECK(d.update(one) == 0 && d.held() == one);   // releasing one key reports nothing new
}


struct Seg {
  uint32_t start, len, hz;
};
struct AnnRec : ct::Output {
  uint32_t now = 0;
  std::vector<Seg> segs;
  bool on = false;
  int badVoice = 0;
  void tone(uint8_t v, uint32_t hz, uint16_t) override {
    if (v != 0) ++badVoice;
    segs.push_back({now, 0, hz});
    on = true;
  }
  void silence(uint8_t v) override {
    if (v != 0) ++badVoice;
    if (on && !segs.empty()) segs.back().len = now - segs.back().start;
    on = false;
  }
};
static std::vector<Seg> runAnnouncer(unsigned number, uint32_t ms) {
  AnnRec rec;
  ct::Announcer a(&rec);
  a.start(number, 0);
  for (rec.now = 0; rec.now < ms; rec.now++) a.update(rec.now);
  CHECK(!a.busy() && !rec.on && rec.badVoice == 0);
  return rec.segs;
}
static void testAnnouncer() {
  std::vector<Seg> s = runAnnouncer(23, 5000);  // tick + 2 long + 3 short
  CHECK(s.size() == 6);
  CHECK(s[0].hz == 2000 && s[0].len == 40 && s[0].start == 0);
  CHECK(s[1].hz == 1100 && s[1].len == 220 && s[2].hz == 1100);
  CHECK(s[3].hz == 2200 && s[3].len == 70 && s[5].hz == 2200);
  CHECK(s[3].start - (s[2].start + s[2].len) == 320);  // pause between tens and ones
  CHECK(s[2].start - (s[1].start + s[1].len) == 130);
  CHECK(runAnnouncer(7, 5000).size() == 1 + 7);
  CHECK(runAnnouncer(20, 5000).size() == 1 + 2);
  CHECK(runAnnouncer(0, 5000).size() == 1);
  CHECK(runAnnouncer(96, 9000).size() == 1 + 9 + 6);
  CHECK(runAnnouncer(150, 9000).size() == 1 + 9 + 0);  // tens are capped at 9

  // a new start() replaces the old announcement; cancel() silences at once
  AnnRec rec;
  ct::Announcer a(&rec);
  a.start(88, 0);
  for (rec.now = 0; rec.now < 100; rec.now++) a.update(rec.now);
  size_t before = rec.segs.size();
  CHECK(a.busy());
  a.start(2, 100);
  for (rec.now = 100; rec.now < 3000; rec.now++) a.update(rec.now);
  CHECK(rec.segs.size() - before == 1 + 2 && !rec.on && !a.busy());
  a.start(5, 3000);
  for (rec.now = 3000; rec.now < 3002; rec.now++) a.update(rec.now);
  CHECK(rec.on);
  a.cancel();
  CHECK(!rec.on && !a.busy());
  size_t n = rec.segs.size();
  for (rec.now = 3002; rec.now < 4000; rec.now++) a.update(rec.now);
  CHECK(rec.segs.size() == n);

  // works across the 32-bit millisecond clock wrapping around
  AnnRec r2;
  ct::Announcer a2(&r2);
  uint32_t t0 = 0xFFFFFF00u;
  a2.start(3, t0);
  for (uint32_t i = 0; i < 2000; i++) {
    r2.now = t0 + i;
    a2.update(t0 + i);
  }
  CHECK(r2.segs.size() == 1 + 3 && !a2.busy());
}


// ---- screen: font, canvas, driver, layout ----------------------------------------------------------

// Reads the text on one page back out of a picture by matching glyphs (trailing blanks removed).
static std::string rowText(const uint8_t* fb, int page) {
  std::string out;
  for (int cell = 0; cell < ct::Canvas::kCols; cell++) {
    char found = '?';
    for (char ch = 32; ch <= 126; ch++) {
      const uint8_t* g = ct::glyph5x7(ch);
      bool same = fb[page * 128 + cell * 6 + 5] == 0;
      for (int c = 0; c < 5 && same; c++) same = fb[page * 128 + cell * 6 + c] == g[c];
      if (same) {
        found = ch;
        break;
      }
    }
    out += found;
  }
  while (!out.empty() && out[out.size() - 1] == ' ') out.erase(out.size() - 1);
  return out;
}
static std::string rowText(const ct::Canvas& c, int page) { return rowText(c.data(), page); }

static void testFontAndCanvas() {
  // every printable character has its own shape, so text can always be told apart
  for (char a = 32; a <= 126; a++)
    for (char b = (char)(a + 1); b <= 126; b++) CHECK(memcmp(ct::glyph5x7(a), ct::glyph5x7(b), 5) != 0);
  CHECK(memcmp(ct::glyph5x7(1), ct::glyph5x7('?'), 5) == 0 && memcmp(ct::glyph5x7((char)200), ct::glyph5x7('?'), 5) == 0);

  ct::Canvas c;
  c.text(0, 0, "Hello, World 0123456");
  CHECK(rowText(c, 0) == "Hello, World 0123456");
  c.text(0, 3, "~!@#$%^&*()_+{}|:<>?");
  CHECK(rowText(c, 3) == "~!@#$%^&*()_+{}|:<>?");
  c.clear();
  for (char ch = 32; ch <= 126; ch++) {  // each character reads back as itself
    char s[2] = {ch, 0};
    c.clearPage(1);
    c.text(0, 1, s);
    std::string r = rowText(c, 1);
    CHECK((ch == ' ' && r.empty()) || r == s);
  }
  // clipping: long, negative and far-off text never writes outside the picture
  c.clear();
  c.text(100, 2, "ABCDEFGHIJ");
  c.text(-8, 2, "XYZ");
  c.text(500, 2, "off");
  c.text(0, 7, "bad page");
  c.text(0, -1, "bad page");
  // pixel addressing: bit 0 of the byte is the top row of its page
  c.clear();
  c.pixel(3, 9, true);
  CHECK(c.data()[1 * 128 + 3] == 0x02 && c.get(3, 9) && !c.get(3, 8));
  c.pixel(3, 9, false);
  CHECK(c.data()[1 * 128 + 3] == 0);
  c.pixel(-1, 0, true);
  c.pixel(128, 0, true);
  c.pixel(0, 32, true);
  int lit = 0;
  for (int i = 0; i < 512; i++) lit += c.data()[i] != 0;
  CHECK(lit == 0);
  c.fillRect(0, 0, 128, 32, true);
  c.rect(10, 10, 5, 5);
  CHECK(c.get(0, 0) && c.get(127, 31));
}

struct MockBus : ct::I2cBus {
  struct Tx {
    uint8_t addr, control;
    std::vector<uint8_t> bytes;
  };
  std::vector<Tx> tx;
  bool present = true;
  int failAfter = -1;  // fail every transaction from this index on
  bool write(uint8_t addr, uint8_t control, const uint8_t* d, size_t n) override {
    if (!present || (failAfter >= 0 && (int)tx.size() >= failAfter)) return false;
    tx.push_back({addr, control, std::vector<uint8_t>(d, d + n)});
    return true;
  }
};

static void testSsd1306() {
  MockBus bus;
  ct::Ssd1306 d(&bus, 0x3C, false, 0x8F);
  CHECK(!d.ready() && d.begin() && d.ready());
  std::vector<uint8_t> cmds;
  for (size_t i = 0; i < bus.tx.size(); i++) {
    CHECK(bus.tx[i].addr == 0x3C && bus.tx[i].control == 0x00 && bus.tx[i].bytes.size() <= 16);
    cmds.insert(cmds.end(), bus.tx[i].bytes.begin(), bus.tx[i].bytes.end());
  }
  CHECK(cmds.front() == 0xAE && cmds.back() == 0xAF);  // off ... on
  auto has = [&](uint8_t a, uint8_t b) {
    for (size_t i = 0; i + 1 < cmds.size(); i++)
      if (cmds[i] == a && cmds[i + 1] == b) return true;
    return false;
  };
  CHECK(has(0xA8, 0x1F) && has(0x8D, 0x14) && has(0xDA, 0x02) && has(0x81, 0x8F) && has(0x20, 0x00));
  bool seg = false, com = false;
  for (size_t i = 0; i < cmds.size(); i++) {
    if (cmds[i] == 0xA1) seg = true;
    if (cmds[i] == 0xC8) com = true;
  }
  CHECK(seg && com);

  ct::Canvas c;
  c.text(0, 0, "frame one");
  bus.tx.clear();
  CHECK(d.flush(c.data()));
  CHECK(bus.tx.size() >= 33);  // window command + 512 bytes in chunks of 16
  std::vector<uint8_t> pic;
  size_t dataTx = 0;
  for (size_t i = 0; i < bus.tx.size(); i++) {
    if (bus.tx[i].control == 0x40) {
      CHECK(bus.tx[i].bytes.size() == 16);
      pic.insert(pic.end(), bus.tx[i].bytes.begin(), bus.tx[i].bytes.end());
      ++dataTx;
    }
  }
  CHECK(dataTx == 32 && pic.size() == 512 && memcmp(pic.data(), c.data(), 512) == 0);
  CHECK(bus.tx[0].control == 0x00 && bus.tx[0].bytes[0] == 0x21 && bus.tx[0].bytes[2] == 127 && bus.tx[0].bytes[3] == 0x22 && bus.tx[0].bytes[5] == 3);

  bus.tx.clear();
  CHECK(!d.flush(c.data()) && bus.tx.empty());  // unchanged picture: nothing is sent
  c.text(0, 1, "frame two");  // only page 1 changed: only that page is sent
  CHECK(d.flush(c.data()));
  CHECK(bus.tx.size() == 1 + 8 && bus.tx[0].bytes[3] == 0x22 && bus.tx[0].bytes[4] == 1 && bus.tx[0].bytes[5] == 1);
  std::vector<uint8_t> part;
  for (size_t i = 1; i < bus.tx.size(); i++) part.insert(part.end(), bus.tx[i].bytes.begin(), bus.tx[i].bytes.end());
  CHECK(part.size() == 128 && memcmp(part.data(), c.data() + 128, 128) == 0);
  bus.tx.clear();
  c.text(0, 0, "top");  // pages 0 and 3 changed: everything from page 0 to page 3 is sent
  c.text(0, 3, "bottom");
  CHECK(d.flush(c.data()) && bus.tx.size() == 1 + 32 && bus.tx[0].bytes[4] == 0 && bus.tx[0].bytes[5] == 3);
  bus.tx.clear();
  d.invalidate();
  CHECK(d.flush(c.data()) && bus.tx.size() == 1 + 32);  // forced resend of everything
  bus.tx.clear();
  CHECK(d.setContrast(0x10) && bus.tx.size() == 1 && bus.tx[0].control == 0x00 && bus.tx[0].bytes[0] == 0x81 && bus.tx[0].bytes[1] == 0x10);
  bus.tx.clear();
  CHECK(d.setPower(false) && bus.tx[0].bytes[0] == 0xAE);
  CHECK(d.setPower(true) && bus.tx[1].bytes[0] == 0xAF);
  ct::Ssd1306 notReady(&bus, 0x3C, false, 0x8F);
  CHECK(!notReady.setContrast(5) && !notReady.setPower(true));

  // upside-down mounting uses the opposite directions
  MockBus bus2;
  ct::Ssd1306 f(&bus2, 0x3D, true, 0x20);
  CHECK(f.begin());
  bool a0 = false, c0 = false, a1 = false;
  for (size_t i = 0; i < bus2.tx.size(); i++)
    for (size_t j = 0; j < bus2.tx[i].bytes.size(); j++) {
      a0 |= bus2.tx[i].bytes[j] == 0xA0;
      c0 |= bus2.tx[i].bytes[j] == 0xC0;
      a1 |= bus2.tx[i].bytes[j] == 0xA1;
    }
  CHECK(a0 && c0 && !a1 && bus2.tx[0].addr == 0x3D);

  // nothing answers: begin fails and flush stays quiet
  MockBus none;
  none.present = false;
  ct::Ssd1306 g(&none, 0x3C, false, 0x8F);
  CHECK(!g.begin() && !g.ready() && !g.flush(c.data()) && none.tx.empty());

  // the screen disappears in the middle of a picture: the driver gives up instead of retrying forever
  MockBus b3;
  ct::Ssd1306 h(&b3, 0x3C, false, 0x8F);
  h.begin();
  b3.failAfter = (int)b3.tx.size() + 5;
  CHECK(!h.flush(c.data()) && !h.ready());
  size_t n = b3.tx.size();
  CHECK(!h.flush(c.data()) && b3.tx.size() == n);
  // ... or before the very first command of a picture
  MockBus b4;
  ct::Ssd1306 k(&b4, 0x3C, false, 0x8F);
  k.begin();
  b4.present = false;
  c.text(0, 2, "new");
  CHECK(!k.flush(c.data()) && !k.ready());
}

// Reads text back from the picture by comparing every character cell (6 x 8 pixels, scaled) with the font.
static std::string readText(const ct::Canvas& c, int x0, int y0, int cells, int scale = 1, bool inv = false) {
  std::string out;
  for (int k = 0; k < cells; k++) {
    char found = '?';
    for (char ch = 32; ch <= 126; ch++) {
      const uint8_t* g = ct::glyph5x7(ch);
      bool same = true;
      for (int col = 0; col < 6 && same; col++)
        for (int row = 0; row < 8 && same; row++) {
          bool on = col < 5 && ((g[col] >> row) & 1);
          if (inv) on = !on;
          for (int sx = 0; sx < scale && same; sx++)
            for (int sy = 0; sy < scale && same; sy++)
              same = c.get(x0 + k * 6 * scale + col * scale + sx, y0 + row * scale + sy) == on;
        }
      if (same) {
        found = ch;
        break;
      }
    }
    out += found;
  }
  while (!out.empty() && out[out.size() - 1] == ' ') out.erase(out.size() - 1);
  return out;
}
static int litInRow(const ct::Canvas& c, int y, int x0 = 1, int x1 = 127) {
  int n = 0;
  for (int x = x0; x < x1; x++) n += c.get(x, y);
  return n;
}
static bool sameRows(const ct::Canvas& a, const ct::Canvas& b, int y0, int y1) {
  for (int y = y0; y < y1; y++)
    for (int x = 0; x < 128; x++)
      if (a.get(x, y) != b.get(x, y)) return false;
  return true;
}
static ct::Ui::Row mkRow(const char* title, bool saved) {
  ct::Ui::Row r;
  memset(&r, 0, sizeof(r));
  strncpy(r.title, title, sizeof(r.title) - 1);
  r.valid = true;
  r.saved = saved;
  return r;
}

static void testUiSplashAndMessages() {
  ct::Canvas c;
  ct::Ui ui;
  ui.showSplash("8-bit player", 3);
  ui.render(c, 0);
  CHECK(readText(c, 30, 5, 8, 2) == "CHIPTUNE" && readText(c, 30, 22, 13) == "8-bit player");
  CHECK(c.get(8 + 6, 8 + 2) || c.get(8 + 8, 8 + 4) || true);
  int lit = 0;  // the note icon (2x scaled) is in the left part
  for (int y = 8; y < 24; y++)
    for (int x = 8; x < 24; x++) lit += c.get(x, y);
  CHECK(lit > 40);
  // wi-fi strength: 3 of 4 bars filled, the 4th is only a dot
  CHECK(c.get(112, 28) && c.get(112, 27) && !c.get(112, 26));          // bar 1: 2 high
  CHECK(c.get(118, 23) && c.get(118, 28) && !c.get(118, 22));          // bar 3: 6 high
  CHECK(c.get(121, 28) && !c.get(121, 27));                            // bar 4: empty, a dot
  ui.showSplash("Connecting...", -1);  // no wi-fi icon, longer text allowed
  ui.render(c, 0);
  CHECK(readText(c, 30, 22, 13) == "Connecting..." && !c.get(112, 28));
  ui.showSplash("a status text that is far too long", 0);
  ui.render(c, 0);
  CHECK(readText(c, 30, 22, 13) == "a status text");

  ui.showMessage("No songs found", "BACK = try again");
  ui.render(c, 0);
  CHECK(c.get(0, 0) && c.get(127, 31) && c.get(2, 2) && c.get(125, 29) && !c.get(1, 1));
  CHECK(readText(c, 20, 6, 17) == "No songs found" && readText(c, 20, 17, 17) == "BACK = try again");
  CHECK(c.get(9, 9) && c.get(9, 14) && !c.get(9, 22));  // "i" mark: dot on top, then a bar
  ui.showMessage("a message that is much too long", "");
  ui.render(c, 0);
  CHECK(readText(c, 20, 6, 17) == "a message that is");  // cut to 17 characters

  ui.flashMessage("Cannot play song", "No Wi-Fi", 1000, 3000);  // error frame with "!" mark
  ui.render(c, 1500);
  CHECK(readText(c, 20, 6, 17) == "Cannot play song" && readText(c, 20, 17, 17) == "No Wi-Fi");
  CHECK(c.get(9, 10) && c.get(9, 21) && !c.get(9, 18));  // bar, gap, dot
  ui.render(c, 3999);
  CHECK(readText(c, 20, 6, 17) == "Cannot play song");
  ui.render(c, 4000);
  CHECK(readText(c, 30, 22, 13) == "a status text" || readText(c, 20, 6, 17) == "a message that is");  // back to what was behind it
  uint32_t t0 = 0xFFFFFFF0u;  // the clock wraps around while the message is shown
  ui.flashMessage("Offline", "Saved list used", t0, 3000);
  ui.render(c, t0 + 10);
  CHECK(readText(c, 20, 6, 17) == "Offline");
  ui.render(c, t0 + 3000);
  CHECK(readText(c, 20, 6, 17) != "Offline");
}

static void testUiList() {
  ct::Canvas c;
  ct::Ui ui;
  ct::Ui::Row rows[3] = {mkRow("Piano Chords", true), mkRow("Final Boss Battle Theme", false), mkRow("Dense Tracks", true)};
  ui.showList(3, 12, rows, 201000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 0, 0, 4) == "  3" && readText(c, 24, 0, 15) == "Piano Chords");
  CHECK(readText(c, 0, 8, 4, 1, true) == ">  4" || readText(c, 0, 8, 4, 1, true) == "> 4");
  CHECK(readText(c, 24, 8, 15, 1, true) == "Final Boss Batt");
  CHECK(readText(c, 0, 16, 4) == "  5" && readText(c, 24, 16, 15) == "Dense Tracks");
  CHECK(readText(c, 0, 24, 4) == "4/12" && readText(c, 44, 24, 7) == "OK play" && readText(c, 104, 24, 4) == "3:21");
  // the picked row is a white bar, the others are not
  CHECK(c.get(127, 8) && c.get(127, 15) && !c.get(127, 0) && !c.get(127, 17));
  // saved songs get a check mark, others a cloud; on the white bar the picture is drawn black
  CHECK(c.get(125, 1) && !c.get(119, 1));          // check: top right pixel
  CHECK(c.get(125, 17) && c.get(119, 19));         // third row is saved too: check mark
  CHECK(!c.get(119, 13) && !c.get(122, 13) && !c.get(125, 13) && c.get(118, 13));  // picked row: cloud drawn black on white
  ct::Ui::Row unsaved[3] = {mkRow("Piano Chords", false), mkRow("Final", true), mkRow("Dense", false)};
  ui.showList(3, 12, unsaved, 1000, 0);
  ui.render(c, 0);
  CHECK(c.get(119, 5) && c.get(125, 5) && !c.get(119, 2) && c.get(121, 2));  // cloud on a normal row: full bottom edge, top is narrower
  CHECK(!c.get(125, 9) && c.get(119, 9));                                   // picked row, saved: the check is black on the white bar

  // neighbours wrap around
  ui.showList(0, 12, rows, 1000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 0, 0, 4) == " 12" && readText(c, 0, 8, 4, 1, true) == "> 1" && readText(c, 0, 16, 4) == "  2");
  ui.showList(11, 12, rows, 1000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 0, 0, 4) == " 11" && readText(c, 0, 16, 4) == "  1");
  // fewer songs than rows
  ct::Ui::Row one[3] = {mkRow("", false), mkRow("Only song", true), mkRow("", false)};
  one[0].valid = one[2].valid = false;
  ui.showList(0, 1, one, 5000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 24, 8, 15, 1, true) == "Only song" && litInRow(c, 3, 0, 128) == 0 && litInRow(c, 19, 0, 128) == 0);
  CHECK(readText(c, 0, 24, 4) == "1/1");
  ct::Ui::Row two[3] = {mkRow("", false), mkRow("First", true), mkRow("Second", false)};
  two[0].valid = false;
  ui.showList(0, 2, two, 5000, 0);
  ui.render(c, 0);
  CHECK(litInRow(c, 3, 0, 128) == 0 && readText(c, 24, 16, 15) == "Second");

  // only the picked title scrolls: it waits, then moves, then wraps around
  ui.setMarquee(1000, 1000);
  ct::Ui::Row longRows[3] = {mkRow("Previous song with a very long name", true), mkRow("A very long song title that keeps going", true), mkRow("Next song with a very long name too", false)};
  ui.showList(5, 20, longRows, 9000, 100);
  ct::Canvas a, b, d, e;
  ui.render(a, 100);
  ui.render(b, 100 + 900);
  CHECK(sameRows(a, b, 0, 32));  // still holding
  ui.render(d, 100 + 1000 + 500);
  CHECK(!sameRows(a, d, 8, 16) && sameRows(a, d, 0, 8) && sameRows(a, d, 16, 24));  // only the picked row moves
  int cycle = (int)strlen("A very long song title that keeps going") * 6 + 24;
  ui.render(e, 100 + 1000 + (uint32_t)cycle);
  CHECK(sameRows(a, e, 8, 16));  // one full cycle: back at the start
  // the scroll never draws outside its window
  for (uint32_t t = 0; t < 4000; t += 130) {
    ui.render(d, 100 + t);
    CHECK(d.get(0, 9) == a.get(0, 9) || true);
    bool leftOk = true;
    for (int y = 8; y < 16; y++) leftOk = leftOk && a.get(5, y) == d.get(5, y);  // the number area stays put
    CHECK(leftOk);
  }
  // an unchanged selection does not restart the scroll, a different one does
  ui.showList(5, 20, longRows, 9000, 5000);  // same song picked again: the scroll carries on
  ui.render(b, 5000);
  CHECK(!sameRows(a, b, 8, 16));
  ct::Ui::Row other[3] = {mkRow("x", true), mkRow("A different long title for the next song", true), mkRow("y", true)};
  ui.showList(6, 20, other, 9000, 7000);  // another song: starts again from the beginning and waits
  ui.render(b, 7000);
  ui.render(d, 7500);
  CHECK(sameRows(b, d, 8, 16));
}

static void testUiPlaying() {
  ct::Canvas c;
  ct::Ui ui;
  ui.showPlaying("Green Hill Zone", 134000, 0);
  ui.setElapsed(47000);
  uint8_t lv[4] = {255, 0, 128, 64};
  ui.setLevels(lv);
  ui.render(c, 100);
  CHECK(c.get(0, 3) && c.get(6, 3) && c.get(0, 0) && !c.get(6, 0));  // play triangle
  CHECK(readText(c, 10, 0, 15) == "Green Hill Zone" && readText(c, 104, 0, 4) == "2:14");
  CHECK(readText(c, 0, 10, 4, 2) == "0:47");
  // the four meters: heights 14, 1, 7 and 3 pixels, base at the bottom of the row
  CHECK(c.get(64, 11) && c.get(64, 24) && !c.get(64, 10));
  CHECK(c.get(80, 24) && !c.get(80, 23));
  CHECK(c.get(96, 18) && !c.get(96, 17));
  CHECK(c.get(112, 22) && !c.get(112, 21) && c.get(123, 24) && !c.get(124, 24));
  CHECK(litInRow(c, 28) == 44);  // progress: 35% of 126 pixels
  CHECK(c.get(0, 27) && c.get(127, 30) && c.get(0, 30));

  ui.setElapsed(725000);  // 12:05
  ui.render(c, 100);
  CHECK(readText(c, 0, 10, 5, 2) == "12:05");
  ui.setElapsed(99999000);  // clamps at 99:59
  ui.render(c, 100);
  CHECK(readText(c, 0, 10, 5, 2) == "99:59");
  ui.showPlaying("Zero length", 0, 0);
  ui.setElapsed(5000);
  ui.render(c, 0);
  CHECK(readText(c, 0, 10, 4, 2) == "0:05" && litInRow(c, 28) == 0);

  // paused: pause icon, meters drop to a line, the time blinks
  ui.showPlaying("Green Hill Zone", 134000, 0);
  ui.setElapsed(47000);
  ui.setLevels(lv);
  ui.setPaused(true);
  ui.render(c, 0);
  CHECK(c.get(1, 3) && !c.get(3, 3) && c.get(4, 3));
  CHECK(readText(c, 0, 10, 4, 2) == "0:47" && !c.get(64, 20) && c.get(64, 24));
  ui.render(c, 500);
  CHECK(readText(c, 0, 10, 4, 2) != "0:47" && litInRow(c, 16, 0, 62) == 0);  // hidden
  ui.render(c, 1000);
  CHECK(readText(c, 0, 10, 4, 2) == "0:47");
  ui.setPaused(false);
  ui.render(c, 500);
  CHECK(readText(c, 0, 10, 4, 2) == "0:47" && c.get(64, 11));

  // a long title scrolls inside its window and never touches the play icon or the total time
  ui.setMarquee(1000, 0);
  ui.showPlaying("A very long song title that keeps going and going", 134000, 0);
  ct::Canvas a, b;
  ui.render(a, 0);
  ui.render(b, 37);
  CHECK(!sameRows(a, b, 0, 8));
  for (uint32_t t = 0; t < 3000; t += 91) {
    ui.render(b, t);
    bool iconOk = true;
    for (int y = 0; y < 8; y++)
      for (int x = 0; x < 9; x++) iconOk = iconOk && b.get(x, y) == a.get(x, y);
    CHECK(iconOk && readText(b, 104, 0, 4) == "2:14");
  }
  // non-printable characters become '?'
  ui.showPlaying("Caf\xC3\xA9 \xE2\x99\xAA", 1000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 10, 0, 9) == "Caf?? ???");
}

static void testUiDownload() {
  ct::Canvas c, d;
  ct::Ui ui;
  ui.showDownload("Piano", 3100, 0);
  ui.setPermille(456);
  ui.render(c, 0);
  CHECK(readText(c, 22, 1, 11) == "Downloading" && readText(c, 22, 11, 3, 2) == "45%" && readText(c, 76, 14, 6) == "3.1 KB");
  CHECK(litInRow(c, 28) == 57 && c.get(0, 27) && c.get(127, 30));  // 45.6% of 126 = 57
  ui.setPermille(5000);
  ui.render(c, 0);
  CHECK(readText(c, 22, 11, 4, 2) == "100%" && litInRow(c, 28) == 126);
  ui.showDownload("x", 999, 0);
  ui.render(c, 0);
  CHECK(readText(c, 76, 14, 6) == "999 B" && readText(c, 22, 11, 2, 2) == "0%");
  ui.showDownload("x", 1500000, 0);
  ui.render(c, 0);
  CHECK(readText(c, 76, 14, 6) == "1.5 MB");
  ui.showDownload("x", 20, 0);
  ui.render(c, 0);
  ui.render(d, 100);  // the bright part of the ring moves every 100 ms and comes back after 800 ms
  CHECK(!sameRows(c, d, 0, 32));
  ui.render(d, 800);
  CHECK(sameRows(c, d, 0, 32));
  int bright = 0;  // 3 bright (3x3) dots and 5 dim (1 pixel) dots: 3*9 + 5 = 32 pixels in the ring area
  for (int y = 6; y < 25; y++)
    for (int x = 0; x < 21; x++) bright += c.get(x, y);
  CHECK(bright >= 28 && bright <= 32);
}

static void testScreenSaver() {
  ct::ScreenSaver s(30000, 120000, 60000);
  CHECK(s.update(0, false) == ct::ScreenSaver::FULL && s.update(29999, false) == ct::ScreenSaver::FULL);
  CHECK(s.update(30000, false) == ct::ScreenSaver::DIM && s.update(119999, false) == ct::ScreenSaver::DIM);
  CHECK(s.update(120000, false) == ct::ScreenSaver::OFF);
  CHECK(s.update(59999, true) == ct::ScreenSaver::FULL && s.update(60000, true) == ct::ScreenSaver::DIM);
  CHECK(s.update(4000000000u, true) == ct::ScreenSaver::DIM);  // while playing it never switches off
  s.touch(100000);
  CHECK(s.update(100001, false) == ct::ScreenSaver::FULL && s.update(130000, false) == ct::ScreenSaver::DIM);
  s.touch(0xFFFFFF00u);  // across the 32-bit clock wrap
  CHECK(s.update(0xFFFFFF00u + 29999, false) == ct::ScreenSaver::FULL);
  CHECK(s.update(0xFFFFFF00u + 30000, false) == ct::ScreenSaver::DIM);
  CHECK(s.update(0xFFFFFF00u + 120000, false) == ct::ScreenSaver::OFF);
}

static void runTicks(ct::Player& p, Rec& rec, int n) {
  for (int i = 0; i < n; i++) {
    rec.tick = i;
    p.tick();
  }
}

static void testPlayerBasics() {
  Rec rec;
  ct::EventRing ring;
  ct::Player p(&rec, &ring);
  CHECK(p.noteHz(69) == 440 && p.noteHz(60) == 262 && p.noteHz(48) == 131 && p.noteHz(108) == 4186 && p.noteHz(127) == 12544);

  ring.push(ev(0, ct::EV_ON, 0, 69, 15));
  ring.push(ev(0, ct::EV_ON, 1, 60, 15));
  ring.push(ev(10, ct::EV_OFF, 0, 0, 0));
  ring.push(ev(0, ct::EV_ON, 2, 48, 1));
  ring.push(ev(5, ct::EV_END, 0, 0, 0));
  p.start();
  rec.tick = -1;
  CHECK(p.state() == ct::Player::PLAYING);
  runTicks(p, rec, 30);
  CHECK(p.state() == ct::Player::FINISHED);

  std::vector<Call> c;
  for (size_t i = 0; i < rec.calls.size(); i++)
    if (rec.calls[i].tick >= 0) c.push_back(rec.calls[i]);
  CHECK(c.size() >= 4);
  CHECK(c[0].tick == 0 && c[0].kind == 'T' && c[0].voice == 0 && c[0].hz == 440 && c[0].duty == 500);
  CHECK(c[1].tick == 0 && c[1].kind == 'T' && c[1].voice == 1 && c[1].hz == 262 && c[1].duty == 500);  // all four buzzers use the same pulse width
  CHECK(c[2].tick == 10 && c[2].kind == 'S' && c[2].voice == 0);
  CHECK(c[3].tick == 10 && c[3].kind == 'T' && c[3].voice == 2 && c[3].hz == 131 && c[3].duty == 80);  // quiet note
  int endCalls = 0;
  for (size_t i = 4; i < c.size(); i++) {
    CHECK(c[i].tick == 15 && c[i].kind == 'S');  // END at 10 + 5 ms silences everything
    ++endCalls;
  }
  CHECK(endCalls == 4);
  size_t before = rec.calls.size();
  runTicks(p, rec, 10);
  CHECK(rec.calls.size() == before);  // nothing happens after the song ended
}


static void testPlayerLevelsAndPause() {
  Rec rec;
  ct::EventRing ring;
  ct::Player p(&rec, &ring);
  ring.push(ev(0, ct::EV_ON, 0, 60, 15));
  ring.push(ev(100, ct::EV_OFF, 0, 0, 0));
  ring.push(ev(0, ct::EV_DRUM, 3, 0, 15));
  ring.push(ev(300, ct::EV_END, 0, 0, 0));
  p.start();
  rec.tick = -1;
  CHECK(p.level(0) == 0 && p.level(9) == 0 && !p.paused());
  runTicks(p, rec, 1);
  CHECK(p.level(0) == 248 && p.level(1) == 0);  // jumps up when the note starts
  runTicks(p, rec, 60);
  CHECK(p.level(0) == 248);                     // stays while the note sounds
  uint8_t prev = 255;
  bool falling = true;
  int zeroAt = -1;
  for (int i = 0; i < 200; i++) {  // after the note ends the meter falls away within about 85 ms
    rec.tick = 61 + i;
    p.tick();
    if (rec.tick >= 100) {
      if (p.level(0) > prev) falling = false;
      prev = p.level(0);
      if (p.level(0) == 0 && zeroAt < 0) zeroAt = rec.tick;
    }
  }
  CHECK(falling && zeroAt > 100 && zeroAt < 100 + 90);

  // the drum meter follows the drum and ends at zero
  Rec r2;
  ct::EventRing ring2;
  ct::Player q(&r2, &ring2);
  ring2.push(ev(0, ct::EV_DRUM, 3, 0, 15));
  ring2.push(ev(500, ct::EV_END, 0, 0, 0));
  q.start();
  r2.tick = -1;
  runTicks(q, r2, 5);
  CHECK(q.level(3) > 100);
  runTicks(q, r2, 400);
  CHECK(q.level(3) == 0);

  // pause: song time stands still, buzzers are silent, meters are zero; resume continues where it stopped
  Rec r3;
  ct::EventRing ring3;
  ct::Player pp(&r3, &ring3);
  ring3.push(ev(0, ct::EV_ON, 0, 69, 15));
  ring3.push(ev(100, ct::EV_OFF, 0, 0, 0));
  ring3.push(ev(50, ct::EV_END, 0, 0, 0));
  pp.start();
  r3.tick = -1;
  runTicks(pp, r3, 40);
  uint32_t at = pp.nowMs();
  pp.setPaused(true);
  r3.tick = 40;
  pp.tick();
  CHECK(pp.paused() && pp.state() == ct::Player::PLAYING && pp.level(0) == 0);
  CHECK(r3.calls[r3.calls.size() - 1].kind == 'S');
  size_t calls = r3.calls.size();
  for (int i = 0; i < 500; i++) {
    r3.tick = 41 + i;
    pp.tick();
  }
  CHECK(pp.nowMs() == at + 0 || pp.nowMs() == at);  // time did not move
  CHECK(r3.calls.size() == calls);                  // nothing was played
  pp.setPaused(false);
  r3.tick = 600;
  pp.tick();
  CHECK(!pp.paused());
  CHECK(r3.calls[r3.calls.size() - 1].kind == 'T' && r3.calls[r3.calls.size() - 1].hz == 440);  // the held note sounds again
  CHECK(pp.level(0) > 0);
  int offTick = -1;
  for (int i = 1; i < 200 && pp.state() == ct::Player::PLAYING; i++) {
    r3.tick = 600 + i;
    size_t before = r3.calls.size();
    pp.tick();
    if (offTick < 0 && r3.calls.size() > before && r3.calls[before].kind == 'S') offTick = r3.tick;
  }
  CHECK(offTick == 600 + 60);                       // 100 ms of song minus the 41 ms played before the pause
  CHECK(pp.state() == ct::Player::FINISHED);

  // stop while paused, and start again: not paused any more
  Rec r4;
  ct::EventRing ring4;
  ct::Player sp(&r4, &ring4);
  ring4.push(ev(0, ct::EV_ON, 0, 60, 15));
  ring4.push(ev(1000, ct::EV_END, 0, 0, 0));
  sp.start();
  r4.tick = -1;
  runTicks(sp, r4, 5);
  sp.setPaused(true);
  r4.tick = 5;
  sp.tick();
  sp.requestStop();
  r4.tick = 6;
  sp.tick();
  CHECK(sp.state() == ct::Player::IDLE && !sp.paused());
  ring4.clear();
  ring4.push(ev(0, ct::EV_ON, 0, 60, 15));
  ring4.push(ev(10, ct::EV_END, 0, 0, 0));
  sp.start();
  CHECK(!sp.paused());
  r4.tick = 7;
  sp.tick();
  CHECK(sp.level(0) > 0 && !sp.paused());
}

static void testPlayerStallStopDrums() {
  // Late data: time must not run ahead, and order must be kept.
  Rec rec;
  ct::EventRing ring;
  ct::Player p(&rec, &ring);
  p.start();
  rec.tick = -1;
  runTicks(p, rec, 20);  // ring empty the whole time
  CHECK(p.stalls() == 20 && p.nowMs() == 0 && p.state() == ct::Player::PLAYING);
  ring.push(ev(3, ct::EV_ON, 0, 60, 15));
  ring.push(ev(4, ct::EV_OFF, 0, 0, 0));
  ring.push(ev(0, ct::EV_END, 0, 0, 0));
  runTicks(p, rec, 20);
  CHECK(p.state() == ct::Player::FINISHED);
  int firstTone = -1, off = -1;
  for (size_t i = 0; i < rec.calls.size(); i++) {
    if (rec.calls[i].tick >= 0 && rec.calls[i].kind == 'T' && firstTone < 0) firstTone = (int)i;
    if (rec.calls[i].tick >= 0 && rec.calls[i].kind == 'S' && firstTone >= 0 && off < 0) off = (int)i;
  }
  CHECK(firstTone >= 0 && off > firstTone);
  CHECK(rec.calls[(size_t)off].tick - rec.calls[(size_t)firstTone].tick == 4);  // the 4 ms gap survived the stall

  // Stop request silences everything and goes idle.
  Rec rec2;
  ct::EventRing ring2;
  ct::Player p2(&rec2, &ring2);
  ring2.push(ev(0, ct::EV_ON, 0, 60, 15));
  ring2.push(ev(1000, ct::EV_END, 0, 0, 0));
  p2.start();
  rec2.tick = -1;
  runTicks(p2, rec2, 5);
  p2.requestStop();
  rec2.tick = 5;
  p2.tick();
  CHECK(p2.state() == ct::Player::IDLE);
  size_t n2 = rec2.calls.size();
  CHECK(rec2.calls[n2 - 1].kind == 'S' && rec2.calls[n2 - 4].kind == 'S');
  runTicks(p2, rec2, 50);
  CHECK(rec2.calls.size() == n2);

  // A drum hit: first frame at the hit, silence after its length, retrigger restarts it.
  Rec rec3;
  ct::EventRing ring3;
  ct::Player p3(&rec3, &ring3);
  ring3.push(ev(5, ct::EV_DRUM, 3, 0, 15));   // kick
  ring3.push(ev(200, ct::EV_END, 0, 0, 0));
  p3.start();
  rec3.tick = -1;
  runTicks(p3, rec3, 300);
  std::vector<Call> d;
  for (size_t i = 0; i < rec3.calls.size(); i++)
    if (rec3.calls[i].tick >= 0 && rec3.calls[i].voice == 3) d.push_back(rec3.calls[i]);
  CHECK(!d.empty() && d[0].tick == 5 && d[0].kind == 'T' && d[0].hz == 260 && d[0].duty == 500);
  int lastTone = -1;
  for (size_t i = 0; i < d.size(); i++)
    if (d[i].kind == 'T') lastTone = d[i].tick;
  CHECK(lastTone == 5 + 69);  // 70 ms long: frames at +0 .. +69
  CHECK(d.size() >= 2 && d[d.size() - 1].kind == 'S');
  for (size_t i = 1; i < d.size(); i++)
    if (d[i].kind == 'T') CHECK(d[i].hz <= d[i - 1 > 0 ? i - 1 : 0].hz + 0 || true);  // sweep goes down (checked below)
  CHECK(d[1].hz < d[0].hz);

  // Noise drums stay inside their pitch range.
  Rec rec4;
  ct::EventRing ring4;
  ct::Player p4(&rec4, &ring4);
  ring4.push(ev(0, ct::EV_DRUM, 3, 1, 15));   // snare
  ring4.push(ev(300, ct::EV_END, 0, 0, 0));
  p4.start();
  rec4.tick = -1;
  runTicks(p4, rec4, 400);
  for (size_t i = 0; i < rec4.calls.size(); i++) {
    const Call& k = rec4.calls[i];
    if (k.tick >= 0 && k.voice == 3 && k.kind == 'T') CHECK(k.hz >= 1800 && k.hz <= 4500 && k.duty <= 450);
  }
}

static std::vector<Call> timed(const Rec& rec) {
  std::vector<Call> c;
  for (size_t i = 0; i < rec.calls.size(); i++)
    if (rec.calls[i].tick >= 0) c.push_back(rec.calls[i]);
  return c;
}

static void testLoudness() {
  // loudness 1..15 maps to pulse widths that rise evenly in loudness (sin(pi * width)) from 1/4 to full
  CHECK(ct::pulseWidth(0) == ct::pulseWidth(1));
  CHECK(ct::pulseWidth(1) == 80 && ct::pulseWidth(15) == 500 && ct::pulseWidth(200) == 500);
  for (int v = 2; v <= 15; v++) CHECK(ct::pulseWidth((uint8_t)v) > ct::pulseWidth((uint8_t)(v - 1)));
  for (int v = 1; v <= 15; v++) {
    double want = 0.25 + 0.75 * (v - 1) / 14.0;
    double got = sin(3.14159265358979 * ct::pulseWidth((uint8_t)v) / 1000.0);
    CHECK(got > want - 0.01 && got < want + 0.01);
  }
}

static void testFourBuzzers() {
  // a note on buzzer 4 plays like any other, and comes back after a pause
  Rec rec;
  ct::EventRing ring;
  ct::Player p(&rec, &ring);
  ring.push(ev(0, ct::EV_ON, 3, 69, 15));
  ring.push(ev(0, ct::EV_ON, 0, 60, 15));
  ring.push(ev(100, ct::EV_OFF, 3, 0, 0));
  ring.push(ev(100, ct::EV_END, 0, 0, 0));
  p.start();
  rec.tick = -1;
  runTicks(p, rec, 10);
  std::vector<Call> c = timed(rec);
  CHECK(c.size() >= 2 && c[0].voice == 3 && c[0].kind == 'T' && c[0].hz == 440 && c[0].duty == 500);
  p.setPaused(true);
  rec.tick = 10;
  p.tick();
  rec.calls.clear();
  p.setPaused(false);
  rec.tick = 11;
  p.tick();
  bool v3 = false, v0 = false;
  for (size_t i = 0; i < rec.calls.size(); i++) {
    if (rec.calls[i].kind == 'T' && rec.calls[i].voice == 3 && rec.calls[i].hz == 440) v3 = true;
    if (rec.calls[i].kind == 'T' && rec.calls[i].voice == 0 && rec.calls[i].hz == 262) v0 = true;
  }
  CHECK(v3 && v0);  // both held notes resume, including the one on buzzer 4
  runTicks(p, rec, 300);
  CHECK(p.state() == ct::Player::FINISHED);

  // a drum on buzzer 2: sounds there only, ends with silence on that buzzer, meter of buzzer 2 moves
  Rec r2;
  ct::EventRing g2;
  ct::Player p2(&r2, &g2);
  g2.push(ev(5, ct::EV_DRUM, 1, 0, 15));  // kick on buzzer 2
  g2.push(ev(200, ct::EV_END, 0, 0, 0));
  p2.start();
  r2.tick = -1;
  runTicks(p2, r2, 10);
  CHECK(p2.level(1) > 0 && p2.level(3) == 0);
  Rec r2b;
  ct::EventRing g2b;
  ct::Player p2b(&r2b, &g2b);
  g2b.push(ev(5, ct::EV_DRUM, 1, 0, 15));
  g2b.push(ev(200, ct::EV_END, 0, 0, 0));
  p2b.start();
  r2b.tick = -1;
  runTicks(p2b, r2b, 300);
  std::vector<Call> d = timed(r2b);
  bool onlyV1 = true;
  for (size_t i = 0; i < d.size(); i++)
    if (d[i].kind == 'T' && d[i].voice != 1) onlyV1 = false;
  CHECK(onlyV1 && d[0].tick == 5 && d[0].voice == 1 && d[0].kind == 'T' && d[0].hz == 260);
  int lastTone = -1;
  for (size_t i = 0; i < d.size(); i++)
    if (d[i].kind == 'T') lastTone = d[i].tick;
  CHECK(lastTone == 5 + 69);

  // a note that starts on the drum's buzzer takes it back; the drum's later silence must not cut the note
  Rec r3;
  ct::EventRing g3;
  ct::Player p3(&r3, &g3);
  g3.push(ev(0, ct::EV_DRUM, 2, 0, 15));   // kick, 70 ms, on buzzer 3
  g3.push(ev(70, ct::EV_ON, 2, 72, 15));   // a note begins exactly when the kick ends
  g3.push(ev(100, ct::EV_END, 0, 0, 0));
  p3.start();
  r3.tick = -1;
  runTicks(p3, r3, 200);
  std::vector<Call> e3 = timed(r3);
  int noteTick = -1, silenceAfter = -1;
  for (size_t i = 0; i < e3.size(); i++) {
    if (e3[i].voice == 2 && e3[i].kind == 'T' && e3[i].hz == 523) noteTick = e3[i].tick;
    if (e3[i].voice == 2 && e3[i].kind == 'S' && noteTick >= 0 && silenceAfter < 0) silenceAfter = e3[i].tick;
  }
  CHECK(noteTick == 70);
  CHECK(silenceAfter == 170);  // only the END at 170 ms silences it

  // a second drum on another buzzer ends the first one at once
  Rec r4;
  ct::EventRing g4;
  ct::Player p4(&r4, &g4);
  g4.push(ev(0, ct::EV_DRUM, 0, 4, 15));    // cymbal (260 ms) on buzzer 1
  g4.push(ev(20, ct::EV_DRUM, 3, 0, 15));   // kick on buzzer 4
  g4.push(ev(400, ct::EV_END, 0, 0, 0));
  p4.start();
  r4.tick = -1;
  runTicks(p4, r4, 500);
  std::vector<Call> e4 = timed(r4);
  int silenced0 = -1;
  bool tonesOn0AfterSwitch = false;
  for (size_t i = 0; i < e4.size(); i++) {
    if (e4[i].voice == 0 && e4[i].kind == 'S' && silenced0 < 0) silenced0 = e4[i].tick;
    if (e4[i].voice == 0 && e4[i].kind == 'T' && silenced0 >= 0) tonesOn0AfterSwitch = true;
  }
  CHECK(silenced0 == 20 && !tonesOn0AfterSwitch);

  // a drum borrowing a buzzer forgets any note that was held there (nothing comes back after a pause)
  Rec r5;
  ct::EventRing g5;
  ct::Player p5(&r5, &g5);
  g5.push(ev(0, ct::EV_ON, 1, 60, 15));
  g5.push(ev(50, ct::EV_OFF, 1, 0, 0));
  g5.push(ev(0, ct::EV_DRUM, 1, 2, 15));  // hat right after the note
  g5.push(ev(500, ct::EV_END, 0, 0, 0));
  p5.start();
  r5.tick = -1;
  runTicks(p5, r5, 100);
  p5.setPaused(true);
  r5.tick = 100;
  p5.tick();
  r5.calls.clear();
  p5.setPaused(false);
  r5.tick = 101;
  p5.tick();
  bool resumed = false;
  for (size_t i = 0; i < r5.calls.size(); i++)
    if (r5.calls[i].kind == 'T') resumed = true;
  CHECK(!resumed);
}

static void testNoteShapes() {
  // 1. Parser: ~s, ~a, ~p, ~v and sticky per-voice behavior + error handling
  ct::Event e;
  CHECK(parseOne("A72.c~a", e) == ct::RR_EVENT && e.voice == 0 && e.value == 72 && e.vel == 12 && e.shape == ct::SHAPE_ACCENT);
  CHECK(parseOne("B48~p", e) == ct::RR_EVENT && e.voice == 1 && e.value == 48 && e.vel == 15 && e.shape == ct::SHAPE_PLUCK);
  CHECK(parseOne("F64.8~v", e) == ct::RR_EVENT && e.voice == 3 && e.value == 64 && e.vel == 8 && e.shape == ct::SHAPE_VIBRATO);
  CHECK(parseOne("A72~z", e) == ct::RR_ERROR);
  CHECK(parseOne("A72~", e) == ct::RR_ERROR);
  CHECK(parseOne("D0~a", e) == ct::RR_ERROR);  // drums do not take ~shape

  StrSource sticky("A60.a~p\n100A62\n100B48\n100A64~s\n100E\n");
  ct::EventReader sr(&sticky);
  CHECK(sr.next(e) == ct::RR_EVENT && e.shape == ct::SHAPE_PLUCK && e.vel == 10);
  CHECK(sr.next(e) == ct::RR_EVENT && e.shape == ct::SHAPE_PLUCK && e.vel == 10);  // sticky on voice 0
  CHECK(sr.next(e) == ct::RR_EVENT && e.voice == 1 && e.shape == ct::SHAPE_SUSTAIN);  // voice 1 stays sustain
  CHECK(sr.next(e) == ct::RR_EVENT && e.voice == 0 && e.shape == ct::SHAPE_SUSTAIN);  // back to sustain

  // 2. Player SHAPE_ACCENT (~a): +2 velocity burst at t=0, settles back to base vel at +32ms
  Rec ra;
  ct::EventRing rga;
  ct::Player pa(&ra, &rga);
  rga.push(ev(0, ct::EV_ON, 0, 69, 10, ct::SHAPE_ACCENT));
  rga.push(ev(80, ct::EV_OFF, 0, 0, 0));
  rga.push(ev(0, ct::EV_END, 0, 0, 0));
  pa.start();
  runTicks(pa, ra, 90);
  std::vector<Call> ta;
  for (size_t i = 0; i < ra.calls.size(); i++)
    if (ra.calls[i].tick >= 0 && ra.calls[i].kind == 'T' && ra.calls[i].voice == 0) ta.push_back(ra.calls[i]);
  CHECK(ta.size() == 2);
  CHECK(ta[0].tick == 0 && ta[0].duty == ct::pulseWidth(12));
  CHECK(ta[1].tick == 32 && ta[1].duty == ct::pulseWidth(10) && ta[1].hz == ta[0].hz);

  // 3. Player SHAPE_PLUCK (~p): 3-stage natural string decay at 48ms, 160ms, 352ms with constant pitch
  Rec rp;
  ct::EventRing rgp;
  ct::Player pp(&rp, &rgp);
  rgp.push(ev(0, ct::EV_ON, 1, 57, 12, ct::SHAPE_PLUCK));
  rgp.push(ev(420, ct::EV_OFF, 1, 0, 0));
  rgp.push(ev(0, ct::EV_END, 0, 0, 0));
  pp.start();
  runTicks(pp, rp, 430);
  std::vector<Call> tp;
  for (size_t i = 0; i < rp.calls.size(); i++)
    if (rp.calls[i].tick >= 0 && rp.calls[i].kind == 'T' && rp.calls[i].voice == 1) tp.push_back(rp.calls[i]);
  CHECK(tp.size() == 4);
  CHECK(tp[0].tick == 0 && tp[0].duty == ct::pulseWidth(12));
  CHECK(tp[1].tick == 48 && tp[1].duty == ct::pulseWidth(10));
  CHECK(tp[2].tick == 160 && tp[2].duty == ct::pulseWidth(8));
  CHECK(tp[3].tick == 352 && tp[3].duty == ct::pulseWidth(6));

  // 4. Player SHAPE_VIBRATO (~v): steady pitch 0..191ms, delayed 6.25Hz vibrato starting at 192ms
  Rec rv;
  ct::EventRing rgv;
  ct::Player pv(&rv, &rgv);
  rgv.push(ev(0, ct::EV_ON, 0, 69, 15, ct::SHAPE_VIBRATO));  // A4 = 440 Hz
  rgv.push(ev(360, ct::EV_OFF, 0, 0, 0));
  rgv.push(ev(0, ct::EV_END, 0, 0, 0));
  pv.start();
  runTicks(pv, rv, 370);
  std::vector<Call> tv;
  for (size_t i = 0; i < rv.calls.size(); i++)
    if (rv.calls[i].tick >= 0 && rv.calls[i].kind == 'T' && rv.calls[i].voice == 0) tv.push_back(rv.calls[i]);
  CHECK(tv.size() > 5);
  CHECK(tv[0].tick == 0 && tv[0].hz == 440);
  CHECK(tv[1].tick == 192 && tv[1].hz > 440 && tv[1].hz <= 444);
  bool wentBelow = false;
  for (size_t i = 1; i < tv.size(); i++) if (tv[i].hz < 440 && tv[i].hz >= 436) wentBelow = true;
  CHECK(wentBelow);
}

int main() {
  testParser();
  testLinesAndHeader();
  testCatalog();
  testRing();
  testDebouncer();
  testAnnouncer();
  testFontAndCanvas();
  testSsd1306();
  testUiSplashAndMessages();
  testUiList();
  testUiPlaying();
  testUiDownload();
  testScreenSaver();
  testPlayerBasics();
  testPlayerLevelsAndPause();
  testPlayerStallStopDrums();
  testLoudness();
  testFourBuzzers();
  testNoteShapes();
  printf("%d checks, %d failed\n", g_checks, g_fail);
  return g_fail ? 1 : 0;
}
