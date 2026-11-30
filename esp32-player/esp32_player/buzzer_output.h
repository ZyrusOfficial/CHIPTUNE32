// Drives the four buzzers with the ESP-IDF LEDC driver: one timer and one channel per voice,
// so all four voices can have different pitches at the same time.
#pragma once
#include <stdint.h>
#include "driver/ledc.h"
#if defined(CONFIG_IDF_TARGET_ESP32)
#include "soc/ledc_struct.h"
#endif
#include "player_core.h"

class BuzzerOutput : public ct::Output {
 public:
  bool begin(const uint8_t pins[4]) {
    for (int i = 0; i < 4; i++) {
      hz_[i] = 0;
      duty_[i] = 0;
      busyTicks_[i] = 0;
      ledc_timer_config_t t = {};
      t.speed_mode = kMode;
      t.duty_resolution = LEDC_TIMER_10_BIT;
      t.timer_num = (ledc_timer_t)i;
      t.freq_hz = 1000;
      t.clk_cfg = LEDC_AUTO_CLK;
      if (ledc_timer_config(&t) != ESP_OK) return false;
      ledc_channel_config_t c = {};
      c.gpio_num = pins[i];
      c.speed_mode = kMode;
      c.channel = (ledc_channel_t)i;
      c.intr_type = LEDC_INTR_DISABLE;
      c.timer_sel = (ledc_timer_t)i;  // each voice has its own timer
      c.duty = 0;
      c.hpoint = 0;
      if (ledc_channel_config(&c) != ESP_OK) return false;
    }
    return true;
  }

  void tone(uint8_t voice, uint32_t hz, uint16_t duty1000) override {
    if (voice > 3) return;
    if (duty1000 == 0) {
      silence(voice);
      return;
    }
    if (hz < kMinHz) hz = kMinHz;  // a 10-bit timer cannot go much lower
    if (hz > kMaxHz) hz = kMaxHz;
    if (hz != hz_[voice]) {
      if (ledc_set_freq(kMode, (ledc_timer_t)voice, hz) == ESP_OK) hz_[voice] = hz;
    }
    uint32_t duty = (uint32_t)duty1000 * 1024u / 1000u;
    if (duty > 1023) duty = 1023;
    if (duty == 0) duty = 1;
    setDuty(voice, duty);
  }

  void silence(uint8_t voice) override {
    if (voice > 3 || duty_[voice] == 0) return;
#if defined(CONFIG_IDF_TARGET_ESP32)
    // On classic ESP32 under ESP-IDF 5.x, ledc_update_duty() spin-waits inside a critical section until
    // conf1.duty_start self-clears at the end of the PWM period (up to 12.5 ms at 80 Hz), starving CPU 0's
    //IDLE0 watchdog during 1 ms drum envelopes. ledc_stop() disables output immediately without spinning.
    LEDC.channel_group[kMode].channel[voice].conf1.duty_start = 0;
    ledc_stop(kMode, (ledc_channel_t)voice, 0);
    busyTicks_[voice] = 0;
#else
    ledc_set_duty(kMode, (ledc_channel_t)voice, 0);
    ledc_update_duty(kMode, (ledc_channel_t)voice);
#endif
    duty_[voice] = 0;
  }

 private:
  void setDuty(uint8_t voice, uint32_t duty) {
    if (duty == duty_[voice]) return;
#if defined(CONFIG_IDF_TARGET_ESP32)
    if (duty_[voice] != 0 && LEDC.channel_group[kMode].channel[voice].conf1.duty_start) {
      // Previous PWM period is still in flight; defer mid-cycle envelope step instead of busy-spinning CPU 0.
      if (++busyTicks_[voice] <= 12) return;
    }
    busyTicks_[voice] = 0;
    LEDC.channel_group[kMode].channel[voice].conf1.duty_start = 0;
#endif
    ledc_set_duty(kMode, (ledc_channel_t)voice, duty);
    ledc_update_duty(kMode, (ledc_channel_t)voice);
    duty_[voice] = duty;
  }

  static const ledc_mode_t kMode = LEDC_LOW_SPEED_MODE;
  static const uint32_t kMinHz = 80;
  static const uint32_t kMaxHz = 12000;
  uint32_t hz_[4];
  uint32_t duty_[4];
  uint8_t busyTicks_[4];
};
