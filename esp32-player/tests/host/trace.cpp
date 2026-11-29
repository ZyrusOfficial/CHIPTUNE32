// Plays a .ct file through the real decoder + player and prints every sound command.
// Usage: trace file.ct [--starve]     --starve feeds one event every 7 ms to test late data
#include <stdio.h>
#include <string.h>
#include "../../esp32_player/ct_format.h"
#include "../../esp32_player/player_core.h"

struct FileSrc : ct::ByteSource {
  FILE* f;
  int read() override { return fgetc(f); }
};
static long g_tick = -1;
struct Out : ct::Output {
  void tone(uint8_t v, uint32_t hz, uint16_t d) override { printf("T %ld %d %u %u\n", g_tick, v, hz, d); }
  void silence(uint8_t v) override { printf("S %ld %d\n", g_tick, v); }
};

int main(int argc, char** argv) {
  if (argc < 2) return 2;
  bool starve = argc > 2 && strcmp(argv[2], "--starve") == 0;
  FileSrc src;
  src.f = fopen(argv[1], "rb");
  if (!src.f) {
    printf("ERR cannot open\n");
    return 2;
  }
  ct::EventReader rd(&src);
  ct::Header h;
  if (!rd.readHeader(h)) {
    printf("ERR header: %s\n", rd.error());
    return 1;
  }
  Out out;
  static ct::EventRing ring;
  ct::Player player(&out, &ring);
  bool eof = false;
  long fed = 0;
  auto feed = [&](int maxEvents) {
    ct::Event e;
    for (int i = 0; i < maxEvents && !eof && ring.space() > 0; i++) {
      ct::ReadResult r = rd.next(e);
      if (r == ct::RR_EVENT || r == ct::RR_END) {
        ring.push(e);
        ++fed;
        if (r == ct::RR_END) eof = true;
      } else {
        printf("ERR line %u: %s\n", rd.line(), rd.error() ? rd.error() : "end of file without END");
        eof = true;
        return false;
      }
    }
    return true;
  };
  if (!feed(starve ? 1 : 100000)) return 1;
  player.start();
  long limit = (long)h.lengthMs * 20 + 100000;
  for (g_tick = 0; g_tick < limit && player.state() == ct::Player::PLAYING; g_tick++) {
    if (starve) {
      if (g_tick % 7 == 0 && !feed(1)) return 1;
    } else if (!feed(256)) {
      return 1;
    }
    player.tick();
  }
  printf("END %ld %u %ld %u\n", g_tick - 1, player.stalls(), fed, h.eventCount);
  return player.state() == ct::Player::FINISHED ? 0 : 1;
}
