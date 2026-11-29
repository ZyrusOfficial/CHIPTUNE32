#pragma once
#include "esp_err.h"
#include "sim_state.h"
typedef struct esp_timer* esp_timer_handle_t;
typedef void (*esp_timer_cb_t)(void*);
typedef enum { ESP_TIMER_TASK = 0 } esp_timer_dispatch_t;
typedef struct {
  esp_timer_cb_t callback;
  void* arg;
  esp_timer_dispatch_t dispatch_method;
  const char* name;
  bool skip_unhandled_events;
} esp_timer_create_args_t;
inline esp_err_t esp_timer_create(const esp_timer_create_args_t* a, esp_timer_handle_t* h) {
  sim().timerCb = a->callback;
  sim().timerArg = a->arg;
  *h = (esp_timer_handle_t)&sim();
  return ESP_OK;
}
inline esp_err_t esp_timer_start_periodic(esp_timer_handle_t, uint64_t us) {
  if (us != 1000) return ESP_FAIL;
  sim().timerOn = true;
  sim().nextTickUs = sim().timeUs + 1000;
  return ESP_OK;
}
