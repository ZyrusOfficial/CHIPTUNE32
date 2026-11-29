# esp32-player

Arduino sketch for a classic ESP32: downloads a song list from the internet, you pick a song with a button, it downloads
the song (a small text file made by chiptune-converter) and plays it on four buzzers.

## Files
- `esp32_player/`   the sketch. Open `esp32_player.ino` in the Arduino IDE. Edit `secrets.h` (Wi-Fi + web address) first.
- `ESP32_Buzzer_Sweep/`   a separate test sketch: rate how loud each buzzer is at each pitch and print a table for the converter's `--response` option (open its `.ino` on its own, not together with the player).
- `sample_songs/`   songs made by the first converter (3 buzzers + drum buzzer). They still play. You can publish this folder first to test the whole chain.
- `sample_songs_v2_3buzzer/`, `sample_songs_v2_4buzzer/`   the same test tunes made by converter engine 2 in both modes (the 4-buzzer ones need this firmware).
- `tests/`          checks that run on a PC (`sh tests/run_all_tests.sh`, needs g++ and python3).

## Arduino IDE setup
1. Install the "esp32 by Espressif Systems" board package (version 2.0.x or 3.x). Board: "ESP32 Dev Module". Default partition scheme.
2. No extra libraries needed (WiFi, HTTPClient, LittleFS are part of the board package).
3. Edit `secrets.h`: Wi-Fi name, password and BASE_URL (your Cloudflare Pages address, must end with `/`; the converter's
   `node dist/publish.js --setup <name>` prints the exact line).
4. Upload, then open the Serial Monitor at 115200 baud. The first start formats the flash (a few seconds).

## Hosting (Cloudflare Pages)
The converter publishes with `node dist/cli.js song.mid out --publish` (one time before: `npx wrangler login` and
`node dist/publish.js --setup <project-name>`). The ESP32 downloads `<BASE_URL>catalog.txt`, then `<BASE_URL><song>.ct`, and checks each
song's size, checksum and structure before saving it. If downloads fail with HTTP errors, set `USE_HTTP10 = false` in config.h.
TLS certificates are not checked by default (`TLS_INSECURE`), which is fine for public songs but means a man-in-the-middle could swap songs.

## Pins (classic ESP32 dev board, GPIO numbers; change them in config.h)
- Buzzers (each through 1k to a 2N3904 base): GPIO 25, 26, 27, 32 = buzzers 1-4. The converter decides what each plays (they are all the same width, 50 %)
- Buttons, each between the pin and GND (no resistor, no diode): GPIO 13 = UP, 14 = DOWN, 18 = CONFIRM, 19 = BACK
- Screen (0.91 inch 128x32 OLED, 4 pins, I2C): SDA = GPIO 21, SCL = GPIO 22, VCC = 3V3, GND = GND
- Avoid: 0 2 12 (boot), 6-11 (flash), 1 3 (USB serial), 34-39 (no pull-up, input only)

## Four-buzzer songs (new in this version)
Songs made with `--buzzers 4` may play notes on all four buzzers and drums on any buzzer: `F`/`f` = note on/off on buzzer 4, `G H I` = drum on buzzer 1, 2, 3
(`D` is still buzzer 4). A drum borrows its buzzer for the drum's length; a note that starts on that buzzer takes it back at once. All four buzzers now use the
same 50 % pulse width (before, voice 2 was 25 %) so a note sounds the same on any buzzer. Songs from the first converter play exactly as before.

## Loudness (new in this version)
A note's loudness (the `.x` in the song file, 1-15) now sets the pulse width so that the loudness of the main tone rises evenly from a quarter (1) to full (15 = a 50 %
pulse); before, the widest and narrowest notes differed by only about 3 dB. The converter uses this to keep chords and bass quieter than the melody.

## Buttons
- UP / DOWN: move the highlight to the previous / next song (wraps around). The player announces the song number with beeps on
  buzzer 1: a short high tick, then one LONG low beep per ten, then one SHORT high beep per one (song 23 = tick, 2 long, 3 short).
  While a song is playing, UP / DOWN switch to the previous / next song at once.
- CONFIRM: play the highlighted song (downloads it first if it is not saved on the player yet). While a song plays, CONFIRM pauses / resumes it.
- BACK: stop the music. When nothing is playing, BACK downloads the song list again.
Serial Monitor (115200): type a song number + Enter to play it, or `u` `d` `c` `b` (same as the buttons), `l` list, `r` refresh, `s` stop.

## Screen
A 0.91 inch 128x32 OLED (SSD1306 chip, I2C). No library is needed: the driver is part of the sketch (`ssd1306.h`, `canvas.h`, `ui.h`, `icons.h`, `font5x7.h`).
- **Start-up:** a splash with a note icon and "CHIPTUNE", the status ("Connecting...", "Getting songs") and the Wi-Fi strength.
- **Browsing:** three songs at once with the picked one on a white bar (long titles scroll), a check mark for songs already saved on the player or
  a cloud for songs that still need a download, and a footer with the number, "OK play" and the song length.
- **Downloading:** a spinning ring, the percent, the file size and a progress bar.
- **Playing:** the title, total time, big elapsed time, a progress bar and four live meters, one per buzzer. CONFIRM pauses and resumes
  (the pause icon shows and the time blinks); UP / DOWN switch songs. Set `CONFIRM_PAUSES = false` in config.h to make CONFIRM restart the song instead.
- **Messages:** framed text, with "!" for errors (shown for 3 seconds) and "i" for information.
- **Dimming:** the screen dims after 30 s with no button pressed and switches off after 2 minutes (it only dims while music plays). Any button wakes it.
  Times and brightness are in config.h (`SCREEN_DIM_MS`, `SCREEN_OFF_MS`, `SCREEN_DIM_PLAYING_MS`, `OLED_DIM_CONTRAST`).
The sketch works without a screen too.
- Blank screen: check GND, 3V3, and that SDA/SCL are not swapped. The sketch tries addresses 0x3C then 0x3D and prints "Screen found." or
  "No screen found" in the Serial Monitor.
- Picture upside down: set `OLED_FLIP = true` in config.h. Too dim or bright: change `OLED_CONTRAST`. Title scroll speed: `MARQUEE_PX_PER_SEC`.
- If the screen is unplugged while running, the sketch stops talking to it until the next restart.

## What was tested (on a PC, not on a real ESP32)
- Song decoder (including the four-buzzer codes), catalog parser, buffer, button debouncing, the number-beep announcer, the screen font, drawing, driver, layouts and dimming, and the
  player (including voice levels, pause, notes on buzzer 4 and drums borrowing any buzzer): unit tests plus playing every sample song and comparing every note with an independent reader.
- The sketch compiles against stand-ins for the ESP32 libraries, and the real sketch runs against a simulated flash drive, web
  server (with damaged, cut-off and missing files), Wi-Fi, the four buttons, LEDC timers and a model of the screen chip (every picture sent
  over I2C is checked). The pin numbers are checked against the wiring guide's pin map.
- NOT tested: the real ESP32 libraries, the real screen, real buzzers and real Wi-Fi/TLS. Expect to fix small things on first flash.
