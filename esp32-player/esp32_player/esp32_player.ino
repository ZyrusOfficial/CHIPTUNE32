// Chiptune player: gets a song list from the internet, you pick a song with four buttons
// (up, down, confirm, back), the player downloads it and plays it on four buzzers.
// Board: ESP32 Dev Module (classic ESP32). Edit secrets.h first. Serial Monitor: 115200 baud.

#include <Arduino.h>
#include <LittleFS.h>
#include <WiFi.h>
#include "esp_timer.h"

#include "config.h"
#include "ct_format.h"
#include "player_core.h"
#include "keypad.h"
#include "announce.h"
#include "buzzer_output.h"
#include "storage.h"
#include "ssd1306.h"
#include "ui.h"
#include "screensaver.h"
#include "wire_bus.h"

static BuzzerOutput buzzers;
static ct::EventRing ring;
static ct::Player player(&buzzers, &ring);
static ct::ButtonPads buttons(BUTTON_PINS, 4);
static ct::KeyDebouncer debouncer(3);
static ct::Announcer announcer(&buzzers);

static ct::CatalogEntry catalog[MAX_SONGS];
static int songCount = 0;
static int selected = 0;  // the highlighted song

static File songFile;
static store::FileSource* songSrc = nullptr;
static ct::EventReader* songReader = nullptr;
static bool songFeeding = false;
static int playingIndex = -1;
static String serialLine;

// ---- screen ---------------------------------------------------------------------------------------

static WireBus wireBus;
static ct::Ssd1306* oled = nullptr;
static ct::Canvas canvas;
static ct::Ui ui;
static ct::ScreenSaver saver(SCREEN_DIM_MS, SCREEN_OFF_MS, SCREEN_DIM_PLAYING_MS);
static ct::ScreenSaver::Level screenLevel = ct::ScreenSaver::FULL;
static uint32_t lastScreenMs = 0;

static void initDisplay() {
  if (!USE_DISPLAY) return;
  wireBus.begin(OLED_SDA, OLED_SCL);
  for (int i = 0; i < 2 && !oled; i++) {
    ct::Ssd1306* d = new ct::Ssd1306(&wireBus, OLED_ADDRESSES[i], OLED_FLIP, OLED_CONTRAST);
    if (d->begin()) oled = d;
    else delete d;
  }
  Serial.println(oled ? "Screen found." : "No screen found (continuing without it).");
}

static void applyScreenLevel(ct::ScreenSaver::Level lv) {
  if (lv == screenLevel) return;
  if (oled) {
    if (lv == ct::ScreenSaver::OFF) {
      oled->setPower(false);
    } else {
      if (screenLevel == ct::ScreenSaver::OFF) {
        oled->setPower(true);
        oled->invalidate();  // send the whole picture again
      }
      oled->setContrast(lv == ct::ScreenSaver::DIM ? OLED_DIM_CONTRAST : OLED_CONTRAST);
    }
  }
  screenLevel = lv;
}

// Any button press, message or song change wakes the screen and restarts the idle timer.
static void touchScreen() {
  saver.touch(millis());
  applyScreenLevel(ct::ScreenSaver::FULL);
}

// Draws the current state on the screen. Only sends what changed, at most every 60 ms.
static void drawScreen(bool force) {
  if (!oled) return;
  uint32_t now = millis();
  applyScreenLevel(saver.update(now, playingIndex >= 0 && !player.paused()));
  if (screenLevel == ct::ScreenSaver::OFF) return;
  if (!force && now - lastScreenMs < 60) return;
  lastScreenMs = now;
  ui.render(canvas, now);
  oled->flush(canvas.data());
}

static void fillRow(ct::Ui::Row& r, int idx) {
  strncpy(r.title, catalog[idx].title, sizeof(r.title) - 1);
  r.title[sizeof(r.title) - 1] = 0;
  r.valid = true;
  String p = String("/") + catalog[idx].file;
  r.saved = LittleFS.exists(p.c_str());
}

// Shows the picked song: as the browse list, the download screen or the now-playing screen.
static void showSelected(ct::Ui::Mode mode) {
  touchScreen();
  if (songCount == 0) {
    ui.showMessage("No songs found", "BACK = try again");
  } else if (mode == ct::Ui::MODE_DOWNLOADING) {
    ui.showDownload(catalog[selected].title, catalog[selected].size, millis());
  } else if (mode == ct::Ui::MODE_PLAYING) {
    ui.showPlaying(catalog[selected].title, catalog[selected].lengthMs, millis());
  } else {
    ct::Ui::Row rows[3];
    for (int i = 0; i < 3; i++) {
      rows[i].title[0] = 0;
      rows[i].valid = false;
      rows[i].saved = false;
    }
    int n = songCount;
    fillRow(rows[1], selected);
    if (n >= 2) fillRow(rows[2], (selected + 1) % n);
    if (n >= 3) fillRow(rows[0], (selected + n - 1) % n);
    ui.showList(selected, n, rows, catalog[selected].lengthMs, millis());
  }
  drawScreen(true);
}

static void showError(const char* line1, const char* line2) {
  touchScreen();
  ui.flashMessage(line1, line2, millis(), 3000);
  drawScreen(true);
}

static void onDownloadProgress(uint32_t got, uint32_t total) {
  if (total) ui.setPermille((uint32_t)((uint64_t)got * 1000 / total));
  drawScreen(true);
}

static void onWaitTick() { drawScreen(false); }  // keeps the spinner turning during long waits

static int wifiBars() {
  if (WiFi.status() != WL_CONNECTED) return 0;
  long r = WiFi.RSSI();
  return r > -55 ? 4 : r > -65 ? 3 : r > -75 ? 2 : r > -85 ? 1 : 0;
}

static void togglePause() {
  bool p = !player.paused();
  player.setPaused(p);
  ui.setPaused(p);
  Serial.println(p ? "Paused." : "Resumed.");
  touchScreen();
  drawScreen(true);
}

// ---- sound feedback (only used while no song is playing) ----------------------------------------

static void beep(uint32_t hz, uint32_t ms) {
  buzzers.tone(0, hz, 500);
  delay(ms);
  buzzers.silence(0);
}
static void chirpSelect() { beep(1760, 40); }
static void chirpOk() {
  beep(1568, 70);
  delay(30);
  beep(2093, 90);
}
static void chirpError() {
  beep(400, 120);
  delay(60);
  beep(300, 200);
}

// ---- the 1 ms heartbeat that plays the song -----------------------------------------------------

static void tickCallback(void* arg) {
  (void)arg;
  player.tick();
}

static void startTick() {
  esp_timer_create_args_t args = {};
  args.callback = &tickCallback;
  args.arg = nullptr;
  args.dispatch_method = ESP_TIMER_TASK;
  args.name = "chiptune";
  args.skip_unhandled_events = true;
  esp_timer_handle_t handle;
  if (esp_timer_create(&args, &handle) == ESP_OK) esp_timer_start_periodic(handle, 1000);
  else Serial.println("Could not start the playback timer");
}

// ---- song file and ring buffer ------------------------------------------------------------------

static void closeSong() {
  if (songReader) {
    delete songReader;
    songReader = nullptr;
  }
  if (songSrc) {
    delete songSrc;
    songSrc = nullptr;
  }
  if (songFile) songFile.close();
  songFeeding = false;
}

// Reads events from the file into the ring so the 1 ms tick never has to wait for flash.
static void feedRing() {
  if (!songFeeding || !songReader) return;
  ct::Event e;
  int budget = 256;
  while (budget-- > 0 && ring.space() > 0) {
    ct::ReadResult r = songReader->next(e);
    if (r == ct::RR_EVENT) {
      ring.push(e);
    } else if (r == ct::RR_END) {
      ring.push(e);
      songFeeding = false;
      return;
    } else {  // damaged file or no END line: finish cleanly instead of hanging
      Serial.printf("  song data problem at line %u: %s\n", (unsigned)songReader->line(),
                    songReader->error() ? songReader->error() : "file ended without END");
      ct::Event endEv = {};
      endEv.type = ct::EV_END;
      ring.push(endEv);
      songFeeding = false;
      return;
    }
  }
}

static void stopPlayback() {
  player.requestStop();
  uint32_t t0 = millis();
  while (player.state() == ct::Player::PLAYING && millis() - t0 < 200) delay(1);
  closeSong();
  ring.clear();
  playingIndex = -1;
}

// ---- song list ----------------------------------------------------------------------------------

static void printSong(int idx) {
  unsigned secs = (unsigned)(catalog[idx].lengthMs / 1000);
  Serial.printf("%s song %2d  %s  (%u:%02u)\n", idx == selected ? ">" : " ", idx + 1, catalog[idx].title, secs / 60, secs % 60);
}

static void printCatalog() {
  Serial.printf("\n%d song(s):\n", songCount);
  for (int i = 0; i < songCount; i++) printSong(i);
  Serial.println("Buttons: UP / DOWN = choose, CONFIRM = play, BACK = stop (or refresh the list when stopped)");
}

static bool loadCachedCatalog() {
  File f = LittleFS.open("/catalog.txt", "r");
  if (!f) return false;
  String txt = f.readString();
  f.close();
  int n = ct::parseCatalog(txt.c_str(), txt.length(), catalog, MAX_SONGS);
  if (n < 0) return false;
  songCount = n;
  return true;
}

static bool refreshCatalog() {
  stopPlayback();
  Serial.println("Getting the song list...");
  ui.showSplash("Connecting...", -1);
  drawScreen(true);
  bool got = false;
  if (store::connectWifi()) {
    ui.showSplash("Getting songs", wifiBars());
    drawScreen(true);
    String url = store::baseUrl() + "catalog.txt";
    if (CACHE_BUST_CATALOG) url += "?t=" + String(millis());
    String txt;
    if (store::getText(url, txt, 16000)) {
      int n = ct::parseCatalog(txt.c_str(), txt.length(), catalog, MAX_SONGS);
      if (n >= 0) {
        songCount = n;
        got = true;
        File f = LittleFS.open("/catalog.txt", "w");
        if (f) {
          f.print(txt);
          f.close();
        }
      } else {
        Serial.println("  the song list on the server is not in the expected format");
      }
    }
  } else {
    Serial.println("  Wi-Fi is not available");
    ui.showSplash("Wi-Fi failed", 0);
    drawScreen(true);
  }
  if (!got) {
    if (loadCachedCatalog()) Serial.println("  using the song list saved on the player");
    else songCount = 0;
  }
  if (selected >= songCount) selected = 0;
  printCatalog();
  showSelected(ct::Ui::MODE_LIST);
  if (!got && songCount > 0) showError("Offline", "Saved list used");
  return songCount > 0;
}

// ---- playing a song -----------------------------------------------------------------------------

static void startSong(int index) {
  announcer.cancel();
  stopPlayback();
  if (index < 0 || index >= songCount) {
    Serial.println("There is no song with that number.");
    chirpError();
    return;
  }
  selected = index;
  const ct::CatalogEntry& c = catalog[index];
  Serial.printf("[%d] %s\n", index + 1, c.title);
  chirpSelect();
  showSelected(ct::Ui::MODE_DOWNLOADING);
  String path;
  store::progressHook() = onDownloadProgress;
  bool have = store::ensureSong(c, path);
  store::progressHook() = nullptr;
  if (!have) {
    showSelected(ct::Ui::MODE_LIST);
    showError("Cannot play song", store::lastError());
    chirpError();
    return;
  }
  songFile = LittleFS.open(path.c_str(), "r");
  if (!songFile) {
    Serial.println("  could not open the song file");
    showSelected(ct::Ui::MODE_LIST);
    showError("Cannot play song", "File error");
    chirpError();
    return;
  }
  songSrc = new store::FileSource(songFile);
  songReader = new ct::EventReader(songSrc);
  ct::Header h;
  if (!songReader->readHeader(h)) {
    Serial.printf("  bad song file: %s\n", songReader->error());
    closeSong();
    showSelected(ct::Ui::MODE_LIST);
    showError("Cannot play song", "Bad song file");
    chirpError();
    return;
  }
  songFeeding = true;
  feedRing();  // fill the buffer before the music starts
  if (WIFI_OFF_WHILE_PLAYING) store::wifiOff();
  player.start();
  playingIndex = index;
  showSelected(ct::Ui::MODE_PLAYING);
  Serial.printf("  playing (%u:%02u)\n", (unsigned)(h.lengthMs / 60000), (unsigned)((h.lengthMs / 1000) % 60));
}

// ---- buttons and typed commands -----------------------------------------------------------------

// UP / DOWN move the highlight. While a song plays they switch to the previous / next song at once;
// when nothing plays they announce the song number with beeps and wait for CONFIRM.
static void moveSelection(int dir) {
  if (songCount == 0) {
    Serial.println("No songs yet. Press BACK to get the song list.");
    showError("No songs yet", "Press BACK");
    chirpError();
    return;
  }
  selected = (selected + dir + songCount) % songCount;
  printSong(selected);
  if (playingIndex >= 0) startSong(selected);
  else {
    showSelected(ct::Ui::MODE_LIST);
    announcer.start((unsigned)selected + 1, millis());
  }
}

static void handleButton(int b) {
  announcer.cancel();  // any press interrupts the beeps
  touchScreen();
  if (b == BTN_UP) {
    moveSelection(-1);
  } else if (b == BTN_DOWN) {
    moveSelection(1);
  } else if (b == BTN_CONFIRM) {
    if (songCount == 0) {
      Serial.println("No songs yet. Press BACK to get the song list.");
      chirpError();
    } else if (playingIndex >= 0 && CONFIRM_PAUSES) {
      togglePause();
    } else {
      startSong(selected);
    }
  } else if (b == BTN_BACK) {
    if (playingIndex >= 0) {
      stopPlayback();
      Serial.println("Stopped.");
      showSelected(ct::Ui::MODE_LIST);
    } else if (refreshCatalog()) {
      chirpOk();
    } else {
      chirpError();
    }
  }
}

static void handleCommand(String line) {
  touchScreen();
  line.trim();
  if (line.length() == 0) return;
  char c = line.charAt(0);
  if (c >= '0' && c <= '9') {
    startSong((int)line.toInt() - 1);
  } else if (c == 'u') {
    handleButton(BTN_UP);
  } else if (c == 'd') {
    handleButton(BTN_DOWN);
  } else if (c == 'c') {
    handleButton(BTN_CONFIRM);
  } else if (c == 'b') {
    handleButton(BTN_BACK);
  } else if (c == 'l') {
    printCatalog();
  } else if (c == 'r') {
    if (refreshCatalog()) chirpOk();
    else chirpError();
  } else if (c == 's') {
    stopPlayback();
    Serial.println("Stopped.");
    showSelected(ct::Ui::MODE_LIST);
  } else {
    Serial.println("Type a song number to play it, or: u = up, d = down, c = confirm (pause/resume while playing), b = back, l = list, r = refresh, s = stop");
  }
}

static void pollSerial() {
  while (Serial.available()) {
    char c = (char)Serial.read();
    if (c == '\n' || c == '\r') {
      handleCommand(serialLine);
      serialLine = "";
    } else if (serialLine.length() < 40) {
      serialLine += c;
    }
  }
}

static void pollButtons() {
  static uint32_t lastScan = 0;
  uint32_t now = millis();
  if (now - lastScan < 5) return;
  lastScan = now;
  uint64_t pressed = debouncer.update(buttons.scan());
  if (!pressed) return;
  for (int b = 0; b < 4; b++) {
    if ((pressed >> b) & 1) handleButton(b);
  }
}

// ---- Arduino entry points -----------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\nChiptune player starting");
  if (!LittleFS.begin(true)) Serial.println("Flash storage could not start");
  LittleFS.remove("/dl.tmp");  // leftover from an interrupted download
  if (!buzzers.begin(BUZZER_PINS)) Serial.println("Buzzer setup failed");
  buttons.begin();
  initDisplay();
  ui.setMarquee(MARQUEE_PX_PER_SEC, MARQUEE_HOLD_MS);
  store::tickHook() = onWaitTick;
  ui.showSplash("8-bit player", -1);
  drawScreen(true);
  startTick();
  if (refreshCatalog()) chirpOk();
  else chirpError();
  Serial.println("Type a song number to play it, or: u = up, d = down, c = confirm (pause/resume while playing), b = back, l = list, r = refresh, s = stop");
}

void loop() {
  pollButtons();
  pollSerial();
  announcer.update(millis());
  feedRing();
  if (playingIndex >= 0) {
    ui.setElapsed(player.nowMs());
    uint8_t lv[4] = {player.level(0), player.level(1), player.level(2), player.level(3)};
    ui.setLevels(lv);
  }
  if (playingIndex >= 0 && player.state() == ct::Player::FINISHED) {
    Serial.println("  finished");
    stopPlayback();
    showSelected(ct::Ui::MODE_LIST);
  }
  drawScreen(false);
  delay(1);
}
