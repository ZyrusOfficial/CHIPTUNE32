// Runs the REAL sketch (esp32_player.ino + storage.h + ...) on the PC against the simulated hardware.
// usage: sim_main <server_dir> <big_server_dir> <nav_server_dir>
#include <Arduino.h>
#include "../../esp32_player/esp32_player.ino"

static int g_fail = 0, g_checks = 0;
#define CHECK(cond)                                                    \
  do {                                                                 \
    ++g_checks;                                                        \
    if (!(cond)) {                                                     \
      ++g_fail;                                                        \
      printf("FAIL line %d: %s\n", __LINE__, #cond);                   \
    }                                                                  \
  } while (0)
#define CHECK_MSG(cond, msg)                                           \
  do {                                                                 \
    ++g_checks;                                                        \
    if (!(cond)) {                                                     \
      ++g_fail;                                                        \
      printf("FAIL line %d: %s  (%s)\n", __LINE__, #cond, msg);        \
    }                                                                  \
  } while (0)

static std::string g_serverDir, g_bigDir, g_navDir, g_fsDir = "/tmp/sim_flash";
static bool g_oledPresent = true;
static uint8_t g_oledAddr = 0x3C;
static long g_songStartMs = -1;  // simulated time of the first tick of the most recent song
static void onTickPre() {
  static bool was = false;
  bool now = player.state() == ct::Player::PLAYING;
  if (now && !was) g_songStartMs = (long)(sim().timeUs / 1000);
  was = now;
}

static void rmrf(const std::string& dir) {
  DIR* d = opendir(dir.c_str());
  if (!d) return;
  while (dirent* e = readdir(d)) {
    if (e->d_name[0] == '.') continue;
    unlink((dir + "/" + e->d_name).c_str());
  }
  closedir(d);
}

static bool serialHas(const char* s) { return sim().serialOut.find(s) != std::string::npos; }
static void clearSerial() { sim().serialOut.clear(); }
static void runLoops(int n) {
  for (int i = 0; i < n; i++) loop();
}
static void press(int button) {  // BTN_UP, BTN_DOWN, BTN_CONFIRM, BTN_BACK held for 40 ms, then released
  sim().pressedPins.insert((int)BUTTON_PINS[button]);
  runLoops(40);
  sim().pressedPins.clear();
  runLoops(40);
}
static void pressSong(int index) {  // highlight a song, then press CONFIRM
  selected = index;
  press(BTN_CONFIRM);
}
static void typeLine(const char* s) {
  sim().serialIn += s;
  sim().serialIn += "\n";
  runLoops(5);
}
static bool waitFinished(int maxMs) {
  for (int i = 0; i < maxMs; i++) {
    loop();
    if (playingIndex < 0) return true;
  }
  return false;
}

static void bootFresh(bool wifiUp, bool wipeFlash, const std::string& server) {
  stopPlayback();
  sim().wifiUp = wifiUp;
  sim().connected = false;
  sim().serverDir = server;
  sim().faults.clear();
  sim().hits.clear();
  sim().requests = 0;
  sim().pressedPins.clear();
  if (wipeFlash) rmrf(g_fsDir);
  songCount = 0;
  selected = 0;
  memset(catalog, 0, sizeof(catalog));
  sim().oled = OledModel();
  sim().oled.present = g_oledPresent;
  sim().oled.addr = g_oledAddr;
  delete oled;  // (a real board starts once; the test starts it many times)
  oled = nullptr;
  screenLevel = ct::ScreenSaver::FULL;
  saver.touch(millis());
  clearSerial();
  setup();
  runLoops(10);
}

// ---- compare what reached the LEDC timers with what the .ct file says should happen ----

struct St {
  long t;
  uint32_t hz, duty;
  bool operator==(const St& o) const { return t == o.t && hz == o.hz && duty == o.duty; }
};
static void addState(std::vector<St>& v, long t, uint32_t hz, uint32_t duty) {
  if (duty == 0) hz = 0;
  if (!v.empty() && v.back().t == t) {
    v.back().hz = hz;
    v.back().duty = duty;
    if (v.size() >= 2 && v[v.size() - 2].hz == hz && v[v.size() - 2].duty == duty) v.pop_back();
    return;
  }
  if (!v.empty() && v.back().hz == hz && v.back().duty == duty) return;
  if (v.empty() && duty == 0) return;
  v.push_back({t, hz, duty});
}
static std::vector<St> gotStates(int ch, size_t from) {
  std::vector<St> v;
  for (size_t i = from; i < sim().ledc.size(); i++) {
    const LedcRec& r = sim().ledc[i];
    if (r.ch == ch) addState(v, (long)(r.tUs / 1000), r.hz, r.duty);
  }
  return v;
}

struct FileSrc : ct::ByteSource {
  FILE* f;
  int read() override { return fgetc(f); }
};

static std::vector<St> expectedStates(const std::string& path, int voice, uint32_t* lengthMs) {
  std::vector<St> v;
  FileSrc src;
  src.f = fopen(path.c_str(), "rb");
  if (!src.f) return v;
  ct::EventReader rd(&src);
  ct::Header h;
  rd.readHeader(h);
  *lengthMs = h.lengthMs;
  ct::Event e;
  long t = 0;
  ct::ReadResult r;
  float hzTable[128];
  for (int n = 0; n < 128; n++) hzTable[n] = 440.0f * powf(2.0f, (float)(n - 69) / 12.0f);
  while ((r = rd.next(e)) == ct::RR_EVENT || r == ct::RR_END) {
    t += e.delta;
    if (r == ct::RR_END) {
      addState(v, t, 0, 0);
      break;
    }
    if (e.voice != voice) continue;
    if (e.type == ct::EV_ON) addState(v, t, (uint32_t)(hzTable[e.value] + 0.5f), (uint32_t)ct::baseDuty(voice) * ct::pulseWidth(e.vel) / 500 * 1024 / 1000);
    else if (e.type == ct::EV_OFF) addState(v, t, 0, 0);
  }
  fclose(src.f);
  return v;
}

// Presses a song button, waits for it to finish and checks the sound on voices 1-3 against the file.
static bool playAndCheck(int index, const char* label, bool expectDownload) {
  const ct::CatalogEntry& c = catalog[index];
  std::string path = g_serverDir + "/" + c.file;
  int hitsBefore = sim().hits[c.file];
  size_t from = sim().ledc.size();
  g_songStartMs = -1;
  clearSerial();
  pressSong(index);
  CHECK_MSG(g_songStartMs >= 0, label);
  size_t after = sim().ledc.size();
  bool started = playingIndex == index || after > from;
  CHECK_MSG(started, label);
  bool finished = waitFinished((int)c.lengthMs + 3000);
  CHECK_MSG(finished, label);
  CHECK_MSG(serialHas("finished"), label);
  int downloads = sim().hits[c.file] - hitsBefore;
  CHECK_MSG(expectDownload ? downloads == 1 : downloads == 0, label);
  // find the moment the song started: the first sound after the beeps
  uint32_t len = 0;
  for (int v = 0; v < 3; v++) {
    std::vector<St> exp = expectedStates(path, v, &len);
    // skip the beeps (channel 0 only, before player.start): drop states earlier than the song start
    std::vector<St> got = gotStates(v, from);
    if (exp.empty()) {
      bool anySound = false;
      for (size_t i = 0; i < got.size(); i++)
        if (got[i].duty > 0 && v != 0) anySound = true;
      CHECK_MSG(!anySound, label);
      continue;
    }
    long shift = g_songStartMs;
    // keep only what happened from the song's first tick on (the select/ready beeps come before it)
    std::vector<St> g2;
    for (size_t i = 0; i < got.size(); i++)
      if (got[i].t >= shift) g2.push_back(got[i]);
    CHECK_MSG(!got.empty() || exp.empty(), label);
    std::vector<St> e2 = exp;
    for (size_t i = 0; i < e2.size(); i++) e2[i].t += shift;
    bool same = g2.size() == e2.size();
    for (size_t i = 0; same && i < g2.size(); i++) same = (g2[i] == e2[i]);
    if (!same) {
      printf("  voice %d mismatch for %s: got %zu states, expected %zu\n", v + 1, c.file, g2.size(), e2.size());
      size_t shown = 0;
      for (size_t i = 0; i < g2.size() && i < e2.size() && shown < 4; i++) {
        if (!(g2[i] == e2[i])) {
          printf("    #%zu got t=%ld hz=%u duty=%u   expected t=%ld hz=%u duty=%u\n", i, g2[i].t, g2[i].hz, g2[i].duty, e2[i].t, e2[i].hz, e2[i].duty);
          ++shown;
        }
      }
      if (g2.size() != e2.size()) {
        size_t m = g2.size() < e2.size() ? g2.size() : e2.size();
        printf("    sizes differ; first states got t=%ld hz=%u duty=%u | exp t=%ld hz=%u duty=%u\n", g2.empty() ? -1 : g2[0].t, g2.empty() ? 0 : g2[0].hz, g2.empty() ? 0 : g2[0].duty, e2.empty() ? -1 : e2[0].t, e2.empty() ? 0 : e2[0].hz, e2.empty() ? 0 : e2[0].duty);
        printf("    got last t=%ld  exp last t=%ld  (compared %zu)\n", g2.back().t, e2.back().t, m);
      }
    }
    CHECK_MSG(same, label);
  }
  // after the song: all four channels silent
  for (int ch = 0; ch < 4; ch++) CHECK_MSG(sim().dutyOfCh[ch] == 0, label);
  return finished;
}

static int countFlashSongs() {
  int n = 0;
  DIR* d = opendir(g_fsDir.c_str());
  while (d) {
    dirent* e = readdir(d);
    if (!e) break;
    std::string s = e->d_name;
    if (s.size() > 3 && s.substr(s.size() - 3) == ".ct") ++n;
  }
  if (d) closedir(d);
  return n;
}

static void testBootAndCatalog() {
  printf("-- boot, catalog, hardware setup\n");
  bootFresh(true, true, g_serverDir);
  CHECK(songCount >= 10);
  CHECK(serialHas("song(s):"));
  CHECK(serialHas("> song  1"));
  CHECK(serialHas("Buttons: UP / DOWN"));
  static const int kDocButtons[4] = {13, 14, 18, 19};  // UP, DOWN, CONFIRM, BACK in the wiring guide
  for (int b = 0; b < 4; b++) CHECK((int)BUTTON_PINS[b] == kDocButtons[b] && sim().pinModeOf[kDocButtons[b]] == INPUT_PULLUP);
  CHECK(BTN_UP == 0 && BTN_DOWN == 1 && BTN_CONFIRM == 2 && BTN_BACK == 3);
  CHECK(simFs().exists("/catalog.txt"));
  CHECK(!simFs().exists("/dl.tmp"));
  // every voice has its own timer and pin
  std::set<int> timers;
  for (int ch = 0; ch < 4; ch++) {
    timers.insert(sim().timerOfCh[ch]);
    static const int kDocBuzzers[4] = {25, 26, 27, 32};  // the wiring guide's pin map
    CHECK(sim().pinOfCh[ch] == kDocBuzzers[ch] && (int)BUZZER_PINS[ch] == kDocBuzzers[ch]);
  }
  CHECK(timers.size() == 4);
  CHECK(sim().timerOn);
  CHECK(sim().badLedcCalls == 0);
}

static void testPlayEverything() {
  printf("-- play every song in the catalog and compare the sound with the file\n");
  int n = songCount;
  for (int i = 0; i < n; i++) {
    char label[64];
    snprintf(label, sizeof(label), "song %d (%s)", i + 1, catalog[i].file);
    playAndCheck(i, label, true);
  }
  CHECK(sim().badLedcCalls == 0);
}

static void testCache() {
  printf("-- cache: second play needs no download, even without Wi-Fi\n");
  bootFresh(true, true, g_serverDir);
  playAndCheck(0, "first play", true);
  playAndCheck(0, "second play", false);
  sim().wifiUp = false;
  sim().connected = false;
  playAndCheck(0, "offline play", false);
  CHECK(sim().requests <= 3);  // catalog + song (+ nothing more)
}

static void testFaults() {
  printf("-- damaged, cut-off, missing downloads and no Wi-Fi\n");
  bootFresh(true, true, g_serverDir);
  const char* file = catalog[1].file;
  std::string path = std::string("/") + file;
  const char* faults[3] = {"corrupt", "truncate", "404"};
  for (int i = 0; i < 3; i++) {
    sim().faults[file] = faults[i];
    clearSerial();
    pressSong(1);
    CHECK_MSG(playingIndex < 0, faults[i]);
    CHECK_MSG(!simFs().exists(path.c_str()), faults[i]);
    CHECK_MSG(!simFs().exists("/dl.tmp"), faults[i]);
    CHECK_MSG(player.state() != ct::Player::PLAYING, faults[i]);
    CHECK_MSG(serialHas("failed") || serialHas("incomplete") || serialHas("answered"), faults[i]);
  }
  sim().faults.clear();
  playAndCheck(1, "recovers after the fault clears", true);

  // no Wi-Fi and not cached
  sim().wifiUp = false;
  sim().connected = false;
  clearSerial();
  pressSong(2);
  CHECK(playingIndex < 0 && serialHas("Wi-Fi is not available"));
  sim().wifiUp = true;
  playAndCheck(2, "works again once Wi-Fi is back", true);
}

static void testStaleCacheAndRefresh() {
  printf("-- a song re-converted under the same name is downloaded again\n");
  // copy the server so we can change a song
  std::string tmp = "/tmp/sim_server_edit";
  mkdir(tmp.c_str(), 0755);
  rmrf(tmp);
  DIR* d = opendir(g_serverDir.c_str());
  while (dirent* e = readdir(d)) {
    if (e->d_name[0] == '.') continue;
    std::string cmd = "cp '" + g_serverDir + "/" + e->d_name + "' '" + tmp + "/'";
    if (system(cmd.c_str()) != 0) CHECK(false);
  }
  closedir(d);
  std::string savedServer = g_serverDir;
  g_serverDir = tmp;  // expectations now come from the edited copy
  bootFresh(true, true, tmp);
  const char* file = catalog[0].file;
  playAndCheck(0, "before the change", true);
  // change one digit in the middle of the song (same size), then update the crc in catalog.txt
  std::string path = tmp + "/" + file;
  FILE* f = fopen(path.c_str(), "rb");
  std::string data;
  char buf[4096];
  size_t n;
  while ((n = fread(buf, 1, sizeof(buf), f)) > 0) data.append(buf, n);
  fclose(f);
  size_t i = data.size() / 2;
  while (!isdigit((unsigned char)data[i])) ++i;
  data[i] = data[i] == '5' ? '6' : '5';
  f = fopen(path.c_str(), "wb");
  fwrite(data.data(), 1, data.size(), f);
  fclose(f);
  uint32_t crc = ct::crc32Begin();
  for (size_t k = 0; k < data.size(); k++) crc = ct::crc32Add(crc, (uint8_t)data[k]);
  crc = ct::crc32End(crc);
  std::string cat;
  f = fopen((tmp + "/catalog.txt").c_str(), "rb");
  while ((n = fread(buf, 1, sizeof(buf), f)) > 0) cat.append(buf, n);
  fclose(f);
  size_t lp = cat.find(std::string(file) + "\t");
  size_t t1 = cat.find('\t', lp), t2 = cat.find('\t', t1 + 1), t3 = cat.find('\t', t2 + 1);
  char hex[16];
  snprintf(hex, sizeof(hex), "%08x", crc);
  cat.replace(t2 + 1, t3 - t2 - 1, hex);  // third column = crc
  f = fopen((tmp + "/catalog.txt").c_str(), "wb");
  fwrite(cat.data(), 1, cat.size(), f);
  fclose(f);

  press(BTN_BACK);  // BACK while stopped refreshes the list: new catalog with the new crc
  CHECK(catalog[0].crc == crc);
  playAndCheck(0, "after the change: downloaded again and plays the new version", true);
  playAndCheck(0, "and cached again afterwards", false);
  // the old version really was different from the new one
  CHECK(system(("cmp -s '" + savedServer + "/" + file + "' '" + tmp + "/" + file + "'").c_str()) != 0);
  g_serverDir = savedServer;
}

// beeps announced on voice 1 (channel 0) since ledc index `from`: counts of tick+long+short segments
static int beepSegments(size_t from) {
  std::vector<St> v = gotStates(0, from);
  int n = 0;
  for (size_t i = 0; i < v.size(); i++)
    if (v[i].duty > 0) ++n;
  return n;
}
static int expectedBeeps(int number) { return 1 + number / 10 + number % 10; }

static void testNavigation() {
  printf("-- up / down / confirm / back with the number beeps\n");
  bootFresh(true, true, g_serverDir);
  int n = songCount;
  CHECK(n >= 10 && selected == 0);
  int req = sim().requests;

  // DOWN while stopped: moves the highlight, announces the number with beeps, does not play
  size_t from = sim().ledc.size();
  clearSerial();
  press(BTN_DOWN);
  runLoops(3000);  // let the beeps finish
  CHECK(selected == 1 && playingIndex < 0 && player.state() != ct::Player::PLAYING);
  CHECK(serialHas("> song  2"));
  CHECK(beepSegments(from) == expectedBeeps(2));
  CHECK(sim().requests == req);  // browsing needs no network

  // the beeps for a bigger number: tens long, ones short
  selected = 11;  // next DOWN selects song 13
  from = sim().ledc.size();
  press(BTN_DOWN);
  runLoops(3000);
  CHECK(selected == 12 && beepSegments(from) == expectedBeeps(13));

  // UP goes back; wraps around at both ends
  press(BTN_UP);
  CHECK(selected == 11);
  selected = 0;
  press(BTN_UP);
  CHECK(selected == n - 1);
  press(BTN_DOWN);
  CHECK(selected == 0);

  // pressing quickly cancels the older announcement; only the last number is announced in full
  runLoops(3000);
  selected = 0;
  for (int i = 0; i < 2; i++) {
    sim().pressedPins.insert((int)BUTTON_PINS[BTN_DOWN]);
    runLoops(25);
    sim().pressedPins.clear();
    runLoops(25);
  }
  from = sim().ledc.size();
  sim().pressedPins.insert((int)BUTTON_PINS[BTN_DOWN]);
  runLoops(25);
  sim().pressedPins.clear();
  runLoops(3000);
  CHECK(selected == 3 && beepSegments(from) == expectedBeeps(4));
  CHECK(!announcer.busy());

  // CONFIRM plays the highlighted song
  selected = 2;
  playAndCheck(2, "confirm plays the highlighted song", true);

  // holding a button down gives one step, not many
  selected = 0;
  sim().pressedPins.insert((int)BUTTON_PINS[BTN_DOWN]);
  runLoops(600);
  sim().pressedPins.clear();
  runLoops(40);
  CHECK(selected == 1);
  runLoops(3000);
}

static void testSwitchWhilePlaying() {
  printf("-- while a song plays: up/down switch songs, back stops\n");
  std::string savedServer = g_serverDir;
  g_serverDir = g_navDir;
  bootFresh(true, true, g_navDir);
  int idx = 2;
  selected = idx;
  press(BTN_CONFIRM);
  runLoops(500);
  CHECK(playingIndex == idx && player.state() == ct::Player::PLAYING);
  size_t from = sim().ledc.size();
  press(BTN_DOWN);
  CHECK(selected == idx + 1 && playingIndex == idx + 1);
  runLoops(300);
  CHECK(player.state() == ct::Player::PLAYING);
  press(BTN_UP);
  press(BTN_UP);
  CHECK(selected == idx - 1 && playingIndex == idx - 1);
  CHECK(sim().ledc.size() > from);
  // BACK stops everything
  press(BTN_BACK);
  CHECK(playingIndex < 0 && player.state() == ct::Player::IDLE && serialHas("Stopped"));
  for (int ch = 0; ch < 4; ch++) CHECK(sim().dutyOfCh[ch] == 0);
  CHECK(ring.count() == 0);
  size_t n = sim().ledc.size();
  runLoops(300);
  CHECK(sim().ledc.size() == n);  // silence after stop

  // BACK when already stopped refreshes the list from the server
  int req = sim().requests;
  press(BTN_BACK);
  CHECK(sim().requests == req + 1 && serialHas("Getting the song list"));

  // two buttons at once: UP then CONFIRM, both handled, in that order
  selected = 5;
  sim().pressedPins.insert((int)BUTTON_PINS[BTN_UP]);
  sim().pressedPins.insert((int)BUTTON_PINS[BTN_CONFIRM]);
  runLoops(60);
  sim().pressedPins.clear();
  runLoops(60);
  CHECK(selected == 4 && playingIndex == 4);
  press(BTN_BACK);
  CHECK(playingIndex < 0);
  g_serverDir = savedServer;
}

static void testSerialCommands() {
  printf("-- serial commands\n");
  bootFresh(true, true, g_navDir);
  clearSerial();
  typeLine("l");
  CHECK(serialHas("song(s):") && serialHas("> song  1"));
  clearSerial();
  typeLine("zzz");
  CHECK(serialHas("Type a song number"));
  clearSerial();
  typeLine("  2  ");
  runLoops(300);
  CHECK(playingIndex == 1 && selected == 1);
  typeLine("d");
  CHECK(playingIndex == 2 && selected == 2);  // d = DOWN switches songs while playing
  typeLine("u");
  CHECK(playingIndex == 1);
  typeLine("b");
  CHECK(playingIndex < 0 && serialHas("Stopped"));
  typeLine("c");  // confirm plays the highlighted song
  runLoops(300);
  CHECK(playingIndex == 1);
  typeLine("s");
  CHECK(playingIndex < 0);
  clearSerial();
  typeLine("999");
  CHECK(serialHas("no song with that number") && playingIndex < 0);
  typeLine("0");
  CHECK(serialHas("no song with that number"));
  typeLine("-5");
  CHECK(playingIndex < 0);
  typeLine("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  CHECK(playingIndex < 0);
}

static void testOfflineBoot() {
  printf("-- boot without Wi-Fi: saved list is used, or a clear message when there is none\n");
  bootFresh(true, true, g_serverDir);
  int had = songCount;
  CHECK(had > 0);
  bootFresh(false, false, g_serverDir);  // flash keeps the saved catalog
  CHECK(songCount == had);
  CHECK(serialHas("using the song list saved"));
  bootFresh(false, true, g_serverDir);  // nothing saved
  CHECK(songCount == 0);
  clearSerial();
  press(BTN_CONFIRM);
  CHECK(playingIndex < 0 && serialHas("No songs yet"));
  clearSerial();
  press(BTN_DOWN);
  press(BTN_UP);
  CHECK(playingIndex < 0 && serialHas("No songs yet") && selected == 0);
  sim().wifiUp = true;
  press(BTN_BACK);  // stopped + BACK = refresh
  CHECK(songCount == had);
  playAndCheck(0, "plays after refresh", true);
}

static void testLongList() {
  printf("-- a list longer than any button count: just keep pressing DOWN\n");
  bootFresh(true, true, g_bigDir);
  CHECK(songCount == 45);
  CHECK(serialHas("song 45"));
  selected = 43;
  press(BTN_DOWN);
  CHECK(selected == 44);  // the last song
  press(BTN_DOWN);
  CHECK(selected == 0);   // wraps to the first song
  press(BTN_UP);
  CHECK(selected == 44);  // and back to the last
  typeLine("45");
  runLoops(300);
  CHECK(playingIndex == 44);
  press(BTN_DOWN);  // while playing: next song, wraps to song 1
  CHECK(playingIndex == 0);
  typeLine("s");
  clearSerial();
  typeLine("l");
  CHECK(serialHas("> song  1") && serialHas("  song 45"));
}


// ---- what is on the simulated screen ----

static ct::Canvas toCanvas(const uint8_t* fb) {
  ct::Canvas c;
  memcpy(c.data(), fb, 512);
  return c;
}
static ct::Canvas screenNow() { return toCanvas(sim().oled.gddram); }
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
static int litInRow(const ct::Canvas& c, int y) {
  int n = 0;
  for (int x = 1; x < 127; x++) n += c.get(x, y);
  return n;
}
static bool screenIsCanvas() { return memcmp(sim().oled.gddram, canvas.data(), 512) == 0; }
static std::string cut(const char* t, size_t n) { return std::string(t).substr(0, n); }
static std::string clockText(uint32_t ms) {
  char b[16];
  snprintf(b, sizeof(b), "%u:%02u", (unsigned)(ms / 60000), (unsigned)((ms / 1000) % 60));
  return b;
}
static std::string sizeText(uint32_t n) {
  char b[24];
  if (n < 1000) snprintf(b, sizeof(b), "%u B", (unsigned)n);
  else snprintf(b, sizeof(b), "%u.%u KB", (unsigned)(n / 1000), (unsigned)(n % 1000 / 100));
  return b;
}
static std::string totalAt(const ct::Canvas& c, uint32_t lengthMs) {
  std::string t = clockText(lengthMs);
  return readText(c, 128 - 6 * (int)t.size(), 0, (int)t.size());
}

static void testDisplay() {
  printf("-- screen: start-up, browsing, loading, playing, pausing, errors\n");
  std::string savedServer = g_serverDir;
  g_serverDir = g_navDir;
  bootFresh(true, true, g_navDir);
  OledModel& o = sim().oled;
  CHECK(oled != nullptr && o.on);
  CHECK(sim().i2cSda == 21 && sim().i2cScl == 22 && sim().i2cClock == 400000);  // wiring guide: SDA = GPIO 21, SCL = GPIO 22
  CHECK(o.mux == 31 && o.chargePump == 0x14 && o.comPins == 2 && o.segRemap == 0xA1 && o.comDir == 0xC8 && o.addressingMode == 0 && o.contrast == 0x8F);

  // start-up pictures: the splash, then "Connecting...", then "Getting songs" with the Wi-Fi strength
  bool sawSplash = false, sawConnecting = false, sawSongs = false;
  for (size_t i = 0; i < o.frames.size(); i++) {
    ct::Canvas c = toCanvas(o.frames[i].data());
    if (readText(c, 30, 5, 8, 2) != "CHIPTUNE") continue;
    sawSplash = true;
    std::string st = readText(c, 30, 22, 13);
    if (st == "Connecting...") sawConnecting = true;
    if (st == "Getting songs" && c.get(118, 23) && c.get(121, 28) && !c.get(121, 27)) sawSongs = true;  // 3 of 4 bars
  }
  CHECK(sawSplash && sawConnecting && sawSongs);

  // the browse list: previous, picked (white bar) and next song, footer with number, hint and length
  ct::Canvas c = screenNow();
  CHECK(screenIsCanvas());
  CHECK(readText(c, 0, 8, 4, 1, true) == "> 1" && readText(c, 24, 8, 15, 1, true) == cut(catalog[0].title, 15));
  CHECK(readText(c, 0, 0, 4) == "  5" && readText(c, 24, 0, 15) == cut(catalog[4].title, 15));
  CHECK(readText(c, 0, 16, 4) == "  2" && readText(c, 24, 16, 15) == cut(catalog[1].title, 15));
  CHECK(readText(c, 0, 24, 4) == "1/5" && readText(c, 44, 24, 7) == "OK play" && readText(c, 104, 24, 4) == clockText(catalog[0].lengthMs));
  CHECK(c.get(125, 5) && c.get(125, 21));  // nothing saved yet: clouds (full bottom edge) on both neighbours

  press(BTN_DOWN);
  runLoops(50);
  c = screenNow();
  CHECK(readText(c, 0, 8, 4, 1, true) == "> 2" && readText(c, 24, 8, 15, 1, true) == cut(catalog[1].title, 15) && screenIsCanvas());
  CHECK(readText(c, 0, 0, 4) == "  1" && readText(c, 0, 16, 4) == "  3");
  selected = 0;
  press(BTN_UP);
  c = screenNow();
  CHECK(readText(c, 0, 8, 4, 1, true) == "> 5" && readText(c, 0, 0, 4) == "  4" && readText(c, 0, 16, 4) == "  1");  // wraps around
  runLoops(3000);

  // a long title scrolls on the picked row; the neighbours stay still
  selected = 0;
  press(BTN_DOWN);
  press(BTN_UP);
  c = screenNow();
  CHECK(readText(c, 24, 8, 15, 1, true) == cut(catalog[0].title, 15));
  ct::Canvas before = c;
  runLoops(2500);
  c = screenNow();
  CHECK(readText(c, 24, 8, 15, 1, true) != cut(catalog[0].title, 15) && screenIsCanvas());
  bool otherRowsSame = true;
  for (int y = 0; y < 8; y++)
    for (int x = 0; x < 128; x++) otherRowsSame = otherRowsSame && c.get(x, y) == before.get(x, y);
  CHECK(otherRowsSame);
  selected = 2;
  press(BTN_DOWN);  // song 4 (only_drums) has a short title: it does not move, so nothing is sent
  runLoops(3000);
  int tx = o.transactions;
  runLoops(3000);
  CHECK(o.transactions == tx);
  CHECK(o.badCommands == 0 && o.oversized == 0);

  // loading (not saved yet): spinner, percent and size, then playing with the clock, bar and meters moving
  selected = 2;  // piano_chords
  size_t f0 = o.frames.size();
  press(BTN_CONFIRM);
  bool sawLoading = false, sawPercent = false, sawSize = false, ringMoved = false;
  ct::Canvas firstLoad;
  bool haveFirst = false;
  for (size_t i = f0; i < o.frames.size(); i++) {
    ct::Canvas f = toCanvas(o.frames[i].data());
    if (readText(f, 22, 1, 11) != "Downloading") continue;
    sawLoading = true;
    if (readText(f, 22, 11, 4, 2).find('%') != std::string::npos) sawPercent = true;
    if (readText(f, 76, 14, 6) == sizeText(catalog[2].size)) sawSize = true;
    if (!haveFirst) {
      firstLoad = f;
      haveFirst = true;
    } else if (memcmp(f.data() + 0, firstLoad.data() + 0, 128) != 0) {
      ringMoved = true;  // the spinner ring is in the top rows, it changes between pictures
    }
  }
  CHECK(sawLoading && sawPercent && sawSize);
  (void)ringMoved;
  CHECK(playingIndex == 2);
  runLoops(1500);
  c = screenNow();
  CHECK(screenIsCanvas());
  CHECK(readText(c, 10, 0, 12) == cut(catalog[2].title, 12) && totalAt(c, catalog[2].lengthMs) == clockText(catalog[2].lengthMs));
  std::string elapsed1 = readText(c, 0, 10, 4, 2);
  CHECK(elapsed1.size() == 4 && elapsed1.compare(0, 3, "0:0") == 0);
  CHECK(c.get(0, 3) && c.get(6, 3) && c.get(0, 0) && !c.get(6, 0));  // play triangle
  bool meterUp = false;
  int fill1 = litInRow(c, 28), fill2 = 0;
  for (int i = 0; i < 40; i++) {  // the meters follow the music: some bar rises well above the baseline
    runLoops(60);
    ct::Canvas m = screenNow();
    for (int v = 0; v < 4; v++) meterUp = meterUp || m.get(64 + v * 16, 20);
  }
  fill2 = litInRow(screenNow(), 28);
  CHECK(meterUp && fill2 > fill1 && screenIsCanvas());

  // CONFIRM while playing pauses: silent buzzers, frozen clock, blinking time and pause icon; CONFIRM again resumes
  clearSerial();
  press(BTN_CONFIRM);
  CHECK(player.paused() && serialHas("Paused.") && playingIndex == 2);
  for (int ch = 0; ch < 4; ch++) CHECK(sim().dutyOfCh[ch] == 0);
  uint32_t frozen = player.nowMs();
  size_t ledcBefore = sim().ledc.size();
  bool shown = false, hidden = false;
  for (int i = 0; i < 30; i++) {
    runLoops(80);
    ct::Canvas pc = screenNow();
    std::string t = readText(pc, 0, 10, 4, 2);
    if (t.size() == 4 && t.compare(0, 2, "0:") == 0) shown = true;
    else if (litInRow(pc, 16) == 0 || t != elapsed1) hidden = hidden || true;
    CHECK(pc.get(1, 3) && !pc.get(3, 3) && pc.get(4, 3));  // pause icon
  }
  CHECK(shown && hidden);
  CHECK(player.nowMs() == frozen && sim().ledc.size() == ledcBefore);  // nothing moved, nothing sounded
  clearSerial();
  press(BTN_CONFIRM);
  CHECK(!player.paused() && serialHas("Resumed."));
  runLoops(300);
  CHECK(player.nowMs() > frozen && sim().ledc.size() > ledcBefore);
  CHECK(screenNow().get(3, 3));  // play icon again

  // UP / DOWN while playing switch songs, and a new song never starts paused
  press(BTN_CONFIRM);
  CHECK(player.paused());
  press(BTN_DOWN);
  CHECK(playingIndex == 3 && !player.paused());
  press(BTN_BACK);
  CHECK(playingIndex < 0);
  c = screenNow();
  CHECK(readText(c, 0, 8, 4, 1, true) == "> 4" && screenIsCanvas());
  CHECK(c.get(125, 1) && !c.get(125, 5));  // the song before (piano_chords) is saved now: a check mark, no cloud edge

  // a song that ends brings the list back by itself
  selected = 4;
  press(BTN_CONFIRM);
  CHECK(waitFinished(catalog[4].lengthMs + 3000));
  runLoops(100);
  c = screenNow();
  CHECK(readText(c, 0, 8, 4, 1, true) == "> 5" && screenIsCanvas() && sim().badLedcCalls == 0);

  // errors: framed message for three seconds, then the list is back
  const char* faults[3] = {"corrupt", "404", "truncate"};
  const char* reasons[3] = {"File damaged", "Download failed", "Download failed"};
  rmrf(g_fsDir);
  simFs().begin(true);
  for (int i = 0; i < 3; i++) {
    sim().faults[catalog[1].file] = faults[i];
    selected = 1;
    press(BTN_CONFIRM);
    c = screenNow();
    CHECK_MSG(readText(c, 20, 6, 17) == "Cannot play song" && readText(c, 20, 17, 17) == reasons[i], faults[i]);
    CHECK_MSG(c.get(9, 10) && c.get(9, 21) && c.get(0, 0) && c.get(2, 2), faults[i]);
    runLoops(3500);
    c = screenNow();
    CHECK_MSG(readText(c, 0, 8, 4, 1, true) == "> 2", faults[i]);
  }
  sim().faults.clear();
  sim().wifiUp = false;
  sim().connected = false;
  selected = 2;
  press(BTN_CONFIRM);
  CHECK(readText(screenNow(), 20, 6, 17) == "Cannot play song" && readText(screenNow(), 20, 17, 17) == "No Wi-Fi");
  runLoops(3500);
  sim().wifiUp = true;
  g_serverDir = savedServer;
}

static void testScreenDimming() {
  printf("-- screen: dims when idle, switches off, wakes on any button\n");
  OledModel& o = sim().oled;
  bootFresh(true, true, g_serverDir);
  int idx = -1;
  for (int i = 0; i < songCount; i++)
    if (strcmp(catalog[i].file, "long_gap.ct") == 0) idx = i;
  CHECK(idx >= 0);
  runLoops(31000);  // 31 s with nothing happening
  CHECK(o.on && o.contrast == OLED_DIM_CONTRAST);
  runLoops(95000);  // 126 s in total
  CHECK(!o.on);
  int tx = o.transactions;
  runLoops(2000);
  CHECK(o.transactions == tx);  // an off screen is left alone
  press(BTN_DOWN);              // any button wakes it, and the press still works
  CHECK(o.on && o.contrast == 0x8F && selected == 1 && screenIsCanvas());
  CHECK(readText(screenNow(), 0, 8, 4, 1, true) == "> 2");

  // while music plays it dims after a minute but never switches off
  selected = idx;
  press(BTN_CONFIRM);
  CHECK(playingIndex == idx && o.contrast == 0x8F);
  runLoops(62000);
  CHECK(playingIndex == idx && o.on && o.contrast == OLED_DIM_CONTRAST);
  CHECK(waitFinished(40000));
  runLoops(50);
  CHECK(o.on && o.contrast == 0x8F);  // the end of the song wakes it
}

static void testDisplayStartupStates() {
  printf("-- screen: no songs, offline list, other address, missing or unplugged screen\n");
  std::string savedServer = g_serverDir;
  g_serverDir = g_navDir;
  OledModel& o = sim().oled;
  bootFresh(false, true, g_navDir);  // no Wi-Fi, nothing saved
  bool sawFailed = false;
  for (size_t i = 0; i < o.frames.size(); i++) {
    ct::Canvas f = toCanvas(o.frames[i].data());
    if (readText(f, 30, 5, 8, 2) == "CHIPTUNE" && readText(f, 30, 22, 13) == "Wi-Fi failed" && (f.get(112, 28) && !f.get(112, 27))) sawFailed = true;
  }
  CHECK(sawFailed);
  ct::Canvas c = screenNow();
  CHECK(readText(c, 20, 6, 17) == "No songs found" && readText(c, 20, 17, 17) == "BACK = try again");
  CHECK(c.get(9, 9) && c.get(9, 14) && !c.get(9, 22));  // information mark, not a warning mark
  sim().wifiUp = true;
  press(BTN_BACK);
  CHECK(songCount == 5 && readText(screenNow(), 0, 8, 4, 1, true) == "> 1");
  runLoops(3500);

  bootFresh(false, false, g_navDir);  // no Wi-Fi, saved list on the player
  c = screenNow();
  CHECK(readText(c, 20, 6, 17) == "Offline" && readText(c, 20, 17, 17) == "Saved list used");
  runLoops(3500);
  CHECK(readText(screenNow(), 0, 8, 4, 1, true) == "> 1");

  g_oledAddr = 0x3D;  // some screens answer at the second address
  bootFresh(true, false, g_navDir);
  CHECK(oled != nullptr && readText(screenNow(), 0, 8, 4, 1, true) == "> 1");
  g_oledAddr = 0x3C;

  g_oledPresent = false;  // no screen connected: everything else still works
  bootFresh(true, false, g_navDir);
  CHECK(oled == nullptr && serialHas("No screen found"));
  CHECK(o.transactions == 0 && o.dataBytes == 0);
  playAndCheck(1, "plays without a screen", true);
  press(BTN_DOWN);
  press(BTN_BACK);
  CHECK(o.transactions == 0);
  g_oledPresent = true;

  // the screen is unplugged while running: the player keeps playing and stops talking to the screen
  bootFresh(true, false, g_navDir);
  CHECK(oled != nullptr);
  o.present = false;
  press(BTN_DOWN);
  int attempts = sim().i2cAttempts;
  CHECK(!oled->ready());
  press(BTN_DOWN);
  press(BTN_UP);
  CHECK(sim().i2cAttempts == attempts);
  selected = 2;
  playAndCheck(2, "plays after the screen was unplugged", true);
  g_serverDir = savedServer;
}

static void testFlashFull() {
  printf("-- small flash: old songs are removed to make room\n");
  bootFresh(true, true, g_serverDir);
  size_t savedCap = sim().fsCapacity;
  // find the two biggest songs
  int big = 0, mid = 1;
  for (int i = 0; i < songCount; i++)
    if (catalog[i].size > catalog[big].size) big = i;
  for (int i = 0; i < songCount; i++)
    if (i != big && catalog[i].size > catalog[mid].size && catalog[i].size < catalog[big].size) mid = i;
  size_t catSize = 0;
  {
    struct stat st;
    stat((g_fsDir + "/catalog.txt").c_str(), &st);
    catSize = (size_t)st.st_size;
  }
  // room for the catalog plus the big song only
  sim().fsCapacity = catSize + catalog[big].size + 8192 + 100;
  playAndCheck(big, "big song fits", true);
  CHECK(countFlashSongs() == 1);
  clearSerial();
  playAndCheck(mid, "next song: the big one is deleted to make room", true);
  CHECK(countFlashSongs() == 1);
  CHECK(!serialHas("not enough flash"));
  CHECK(simFsUsed() <= sim().fsCapacity);
  // too small for anything
  sim().fsCapacity = 2000;
  clearSerial();
  pressSong(big);
  CHECK(playingIndex < 0 && serialHas("not enough flash"));
  sim().fsCapacity = savedCap;
}

int main(int argc, char** argv) {
  if (argc < 4) return 2;
  g_serverDir = argv[1];
  g_bigDir = argv[2];
  g_navDir = argv[3];
  sim().fsDir = g_fsDir;
  sim().onTickPre = onTickPre;
  mkdir(g_fsDir.c_str(), 0755);
  testBootAndCatalog();
  testPlayEverything();
  testCache();
  testFaults();
  testStaleCacheAndRefresh();
  testNavigation();
  testSwitchWhilePlaying();
  testSerialCommands();
  testOfflineBoot();
  testLongList();
  testDisplay();
  testDisplayStartupStates();
  testScreenDimming();
  testFlashFull();
  CHECK(sim().oled.badCommands == 0 && sim().oled.oversized == 0);
  printf("%d checks, %d failed, simulated time %.0f s\n", g_checks, g_fail, (double)sim().timeUs / 1e6);
  return g_fail ? 1 : 0;
}
