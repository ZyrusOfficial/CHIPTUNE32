#pragma once
#include "../esp_err.h"
#include "../sim_state.h"
typedef enum { LEDC_LOW_SPEED_MODE = 0 } ledc_mode_t;
typedef enum { LEDC_TIMER_0, LEDC_TIMER_1, LEDC_TIMER_2, LEDC_TIMER_3 } ledc_timer_t;
typedef enum { LEDC_CHANNEL_0, LEDC_CHANNEL_1, LEDC_CHANNEL_2, LEDC_CHANNEL_3, LEDC_CHANNEL_4, LEDC_CHANNEL_5, LEDC_CHANNEL_6, LEDC_CHANNEL_7 } ledc_channel_t;
typedef enum { LEDC_TIMER_10_BIT = 10 } ledc_timer_bit_t;
typedef enum { LEDC_AUTO_CLK = 0 } ledc_clk_cfg_t;
typedef enum { LEDC_INTR_DISABLE = 0 } ledc_intr_type_t;
typedef struct {
  ledc_mode_t speed_mode;
  ledc_timer_bit_t duty_resolution;
  ledc_timer_t timer_num;
  uint32_t freq_hz;
  ledc_clk_cfg_t clk_cfg;
} ledc_timer_config_t;
typedef struct {
  int gpio_num;
  ledc_mode_t speed_mode;
  ledc_channel_t channel;
  ledc_intr_type_t intr_type;
  ledc_timer_t timer_sel;
  uint32_t duty;
  int hpoint;
} ledc_channel_config_t;

// 10-bit duty on an 80 MHz clock: about 77 Hz to 78 kHz is possible; anything else is refused by the chip.
inline bool simFreqOk(uint32_t hz) { return hz >= 77 && hz <= 78000; }
inline esp_err_t ledc_timer_config(const ledc_timer_config_t* c) {
  if (c->duty_resolution != LEDC_TIMER_10_BIT || !simFreqOk(c->freq_hz)) return ESP_FAIL;
  sim().hzOfTimer[c->timer_num] = c->freq_hz;
  return ESP_OK;
}
inline esp_err_t ledc_channel_config(const ledc_channel_config_t* c) {
  sim().timerOfCh[c->channel] = c->timer_sel;
  sim().pinOfCh[c->channel] = c->gpio_num;
  sim().dutyOfCh[c->channel] = c->duty;
  return ESP_OK;
}
inline esp_err_t ledc_set_freq(ledc_mode_t, ledc_timer_t t, uint32_t hz) {
  if (!simFreqOk(hz)) {
    ++sim().badLedcCalls;
    return ESP_FAIL;
  }
  sim().hzOfTimer[t] = hz;
  for (int ch = 0; ch < 8; ch++)
    if (sim().timerOfCh[ch] == (int)t) simSnapshot(ch);
  return ESP_OK;
}
inline esp_err_t ledc_set_duty(ledc_mode_t, ledc_channel_t ch, uint32_t duty) {
  if (duty > 1023) ++sim().badLedcCalls;
  sim().pendingDuty[ch] = duty;
  return ESP_OK;
}
inline esp_err_t ledc_update_duty(ledc_mode_t, ledc_channel_t ch) {
  sim().dutyOfCh[ch] = sim().pendingDuty[ch];
  simSnapshot(ch);
  return ESP_OK;
}
