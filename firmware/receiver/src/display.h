// Umrechnung Wandbild (zeilenweise, oben links) -> HUB75-Bitebenen der Panel-Kette
#pragma once
#include <stdbool.h>
#include <stdint.h>

#include "config.h"

typedef struct {
    uint16_t width, height;   // Wandbild
    uint16_t chain_w;         // Spalten der ganzen Kette
    uint16_t rows;            // Adresszeilen (= Panelhöhe / 2)
    uint32_t buf_size;        // Bytes je Bildpuffer
    uint8_t perm[3];          // Farbreihenfolge
    uint8_t bitpos[2][3];     // Bit im Spaltenbyte für R/G/B der oberen [0] und unteren [1] Hälfte
    uint16_t lut[256];        // Gamma + Helligkeit -> 10 Bit
    uint32_t map[CFG_MAX_PIXELS]; // Pufferoffset | (Bitversatz << 24), 0xFFFFFFFF = kein Panel
} display_t;

enum { FMT_RGB888, FMT_RGB565 };

void display_setup(display_t *d, const config_t *c);
void display_set_lut(display_t *d, uint8_t brightness, uint8_t gamma_x10);
// Standard: R0 G0 B0 R1 G1 B1 = Bit 0..5. Andere Adapter verteilen die Pins anders.
void display_set_bitpos(display_t *d, const uint8_t upper[3], const uint8_t lower[3]);
// src: width*height Pixel im Format fmt -> dst (buf_size Byte)
void display_convert(const display_t *d, const uint8_t *src, int fmt, uint8_t *dst);

// Zeichnen in ein RGB888-Wandbild (für Testbilder und Adressanzeige)
enum { TEST_OFF, TEST_COLORS, TEST_GRADIENT, TEST_PANELS, TEST_GRID, TEST_WHITE,
       TEST_RED, TEST_GREEN, TEST_BLUE, TEST_CHECKER, TEST_SCAN, TEST_COUNT };
void draw_test(const config_t *c, int mode, uint8_t *canvas);
// Bewegte Testbilder (TEST_SCAN): step zählt die Animationsschritte
void draw_test_step(const config_t *c, int mode, uint32_t step, uint8_t *canvas);
#define TEST_ANIMATED(m) ((m) == TEST_SCAN)
#define TEST_STEP_MS 40
void draw_ident(const config_t *c, uint8_t *canvas);
