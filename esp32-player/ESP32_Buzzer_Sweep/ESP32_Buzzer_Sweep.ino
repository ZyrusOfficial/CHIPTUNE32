/*
  ESP32 Buzzer Sweep Test  -  how loud is each of your buzzers at each pitch?

  Small passive buzzers are loud around one pitch (their resonance) and weak elsewhere. The converter can use a table
  of your buzzers' loudness to keep the melody where your buzzers sound best. This sketch builds that table.

  Open the Serial Monitor at 115200 baud, line ending "Newline". Same wiring as the player:
  buzzers on GPIO 25, 26, 27, 32. Uses the same driver settings as the player.

  Commands (type, then Enter):
    1 2 3 4   choose the buzzer to test (starts on 1)
    a         beep all four buzzers one after another (wiring check)
    s         rating sweep on the chosen buzzer: it plays notes, you type a rating for each:
                0 = cannot hear it ... 9 = as loud as it gets.   Enter = play again,  x = stop.
              (options: "s 48 96 2" = from MIDI 48 to 96, every 2nd note. Default 48 96 2)
    j         print the table as JSON: save it as response.json and give it to the converter with --response
    c         click test: switches pitch every 33 ms for 3 seconds, like a fast arpeggio. Listen for clicks.
    r         forget all ratings

  If your four buzzers are the same model, rating buzzer 1 is enough: the table uses every buzzer you rated.
*/
#include <Arduino.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "driver/ledc.h"

static const uint8_t PINS[4] = {25, 26, 27, 32};
static const ledc_mode_t kMode = LEDC_LOW_SPEED_MODE;

static int8_t rating[4][128];  // -1 = not rated, otherwise 0-9
static uint8_t cur = 0;        // chosen buzzer 0-3
static uint32_t hzNow[4];

static const char* NAMES[12] = {"C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"};

static bool buzzersBegin() {
  for (int i = 0; i < 4; i++) {
    hzNow[i] = 0;
    ledc_timer_config_t t = {};
    t.speed_mode = kMode;
    t.duty_resolution = LEDC_TIMER_10_BIT;
    t.timer_num = (ledc_timer_t)i;
    t.freq_hz = 1000;
    t.clk_cfg = LEDC_AUTO_CLK;
    if (ledc_timer_config(&t) != ESP_OK) return false;
    ledc_channel_config_t c = {};
    c.gpio_num = PINS[i];
    c.speed_mode = kMode;
    c.channel = (ledc_channel_t)i;
    c.intr_type = LEDC_INTR_DISABLE;
    c.timer_sel = (ledc_timer_t)i;
    c.duty = 0;
    c.hpoint = 0;
    if (ledc_channel_config(&c) != ESP_OK) return false;
  }
  return true;
}

static uint32_t midiHz(int n) { return (uint32_t)(440.0f * powf(2.0f, (float)(n - 69) / 12.0f) + 0.5f); }

static void toneOn(uint8_t v, uint32_t hz) {
  if (hz < 80) hz = 80;
  if (hz > 12000) hz = 12000;
  if (hz != hzNow[v] && ledc_set_freq(kMode, (ledc_timer_t)v, hz) == ESP_OK) hzNow[v] = hz;
  ledc_set_duty(kMode, (ledc_channel_t)v, 512);  // 50 %: the same width the player uses
  ledc_update_duty(kMode, (ledc_channel_t)v);
}
static void toneOff(uint8_t v) {
  ledc_set_duty(kMode, (ledc_channel_t)v, 0);
  ledc_update_duty(kMode, (ledc_channel_t)v);
}

static void playNote(uint8_t v, int midi, uint32_t ms) {
  toneOn(v, midiHz(midi));
  delay(ms);
  toneOff(v);
}

// ---- line input ----------------------------------------------------------------------------------------
static char line[48];
static void readLine() {
  size_t n = 0;
  for (;;) {
    while (!Serial.available()) delay(5);
    int c = Serial.read();
    if (c == '\r') continue;
    if (c == '\n') break;
    if (n < sizeof(line) - 1) line[n++] = (char)c;
  }
  line[n] = 0;
}

static void printNote(int m) { Serial.printf("MIDI %d (%s%d, %u Hz)", m, NAMES[m % 12], m / 12 - 1, (unsigned)midiHz(m)); }

static void sweep(int from, int to, int step) {
  if (from < 40) from = 40;
  if (to > 108) to = 108;
  if (step < 1) step = 1;
  Serial.printf("Rating buzzer %d. For each note type 0-9 (0 = silent, 9 = loudest) and Enter. Enter alone = again, x = stop.\n", cur + 1);
  for (int m = from; m <= to; m += step) {
    for (;;) {
      playNote(cur, m, 450);
      printNote(m);
      Serial.print(": rating? ");
      readLine();
      if (line[0] == 'x' || line[0] == 'X') {
        Serial.println("stopped");
        return;
      }
      if (line[0] >= '0' && line[0] <= '9') {
        rating[cur][m] = (int8_t)(line[0] - '0');
        Serial.printf("  saved %d\n", rating[cur][m]);
        break;
      }
    }
  }
  Serial.println("Sweep finished. Type j to print the table.");
}

// loudness 0..1 of one buzzer at one note, interpolated between the notes that were rated (-1 = no data)
static float interpolated(uint8_t b, int m) {
  int lo = -1, hi = -1;
  for (int k = m; k >= 0; k--) if (rating[b][k] >= 0) { lo = k; break; }
  for (int k = m; k < 128; k++) if (rating[b][k] >= 0) { hi = k; break; }
  if (lo < 0 && hi < 0) return -1.0f;
  if (lo < 0) return rating[b][hi] / 9.0f;
  if (hi < 0 || hi == lo) return rating[b][lo] / 9.0f;
  float t = (float)(m - lo) / (float)(hi - lo);
  return (rating[b][lo] + t * (rating[b][hi] - rating[b][lo])) / 9.0f;
}

static void printJson() {
  int first = -1, last = -1;
  for (int b = 0; b < 4; b++)
    for (int m = 0; m < 128; m++)
      if (rating[b][m] >= 0) {
        if (first < 0 || m < first) first = m;
        if (m > last) last = m;
      }
  if (first < 0) {
    Serial.println("No ratings yet. Use s first.");
    return;
  }
  Serial.println("Copy everything between the lines into a file called response.json:");
  Serial.println("----------------------------------------");
  Serial.print("{\"notes\": {");
  bool firstOut = true;
  for (int m = first; m <= last; m++) {
    float sum = 0;
    int cnt = 0;
    for (int b = 0; b < 4; b++) {
      float v = interpolated(b, m);
      if (v >= 0) {
        sum += v;
        cnt++;
      }
    }
    if (!cnt) continue;
    Serial.printf("%s\"%d\": %.2f", firstOut ? "" : ", ", m, sum / cnt);
    firstOut = false;
    if (m % 6 == 0) Serial.print("\n  ");
  }
  Serial.println("}}");
  Serial.println("----------------------------------------");
  Serial.println("Then convert songs with:  node dist/cli.js song.mid out --response response.json");
}

static void clickTest() {
  Serial.printf("Click test on buzzer %d: pitch changes every 33 ms for 3 seconds. Listen for clicks or ticks.\n", cur + 1);
  uint32_t t0 = millis();
  bool a = false;
  while (millis() - t0 < 3000) {
    toneOn(cur, midiHz(a ? 76 : 72));
    a = !a;
    delay(33);
  }
  toneOff(cur);
  Serial.println("Done. Steady buzzing is normal; sharp clicks at every change mean the player should use a smoother driver mode.");
}

void setup() {
  Serial.begin(115200);
  delay(500);
  memset(rating, -1, sizeof(rating));
  Serial.println("");
  Serial.println("=== ESP32 buzzer sweep test ===");
  if (!buzzersBegin()) Serial.println("Buzzer setup failed");
  Serial.println("Commands: 1-4 choose buzzer, a all, s sweep, j print table, c click test, r reset. Buzzer 1 chosen.");
}

void loop() {
  if (!Serial.available()) {
    delay(10);
    return;
  }
  readLine();
  if (line[0] >= '1' && line[0] <= '4' && line[1] == 0) {
    cur = (uint8_t)(line[0] - '1');
    Serial.printf("Buzzer %d chosen\n", cur + 1);
    playNote(cur, 72, 200);
  } else if (line[0] == 'a') {
    for (uint8_t v = 0; v < 4; v++) {
      Serial.printf("Buzzer %d\n", v + 1);
      playNote(v, 76, 350);
      delay(150);
    }
  } else if (line[0] == 's') {
    int from = 48, to = 96, step = 2;
    sscanf(line + 1, "%d %d %d", &from, &to, &step);
    sweep(from, to, step);
  } else if (line[0] == 'j') {
    printJson();
  } else if (line[0] == 'c') {
    clickTest();
  } else if (line[0] == 'r') {
    memset(rating, -1, sizeof(rating));
    Serial.println("All ratings forgotten");
  } else if (line[0]) {
    Serial.println("Unknown command. 1-4, a, s, j, c, r");
  }
}
