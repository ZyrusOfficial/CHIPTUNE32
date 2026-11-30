#pragma once
#include <stdint.h>

typedef struct {
  struct {
    struct {
      struct {
        uint32_t duty_scale : 10;
        uint32_t duty_cycle : 10;
        uint32_t duty_num : 10;
        uint32_t duty_inc : 1;
        uint32_t duty_start : 1;
      } conf1;
    } channel[8];
  } channel_group[2];
} ledc_dev_t;

extern ledc_dev_t LEDC;
