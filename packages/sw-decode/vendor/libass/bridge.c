// packages/sw-decode/vendor/libass/bridge.c — libass renderer bridge.
// libass is ISC; FreeType (FTL/GPLv2), FriBidi (LGPL-2.1+), HarfBuzz (MIT).
// See BUILD.md. This bridge is original.
//
// assr_create(w, h) -> slot or <0
// assr_add_font(slot, name, data, len) -> 0/<0
// assr_header(slot, data, len)
// assr_chunk(slot, line, len, start_ms, duration_ms)
// assr_render(slot, now_ms, out_rgba, cap, &w, &h) -> 1 image(s), 0 none
// assr_clear(slot) / assr_set_frame_size(slot,w,h) / assr_destroy(slot)
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

#include <libass/ass.h>

static ASS_Library *g_lib = NULL;
static ASS_Renderer *g_renderer = NULL;
static ASS_Track *g_track = NULL;
static int g_w = 0, g_h = 0;
static int g_ready = 0;

static void msg_cb(int level, const char *fmt, va_list va, void *data) {
  (void)level; (void)fmt; (void)va; (void)data;
}

int assr_create(int w, int h) {
  if (g_ready) return 0;
  g_lib = ass_library_init();
  if (!g_lib) return -1;
  ass_set_message_cb(g_lib, msg_cb, NULL);
  g_renderer = ass_renderer_init(g_lib);
  if (!g_renderer) return -2;
  g_w = w > 0 ? w : 1920;
  g_h = h > 0 ? h : 1080;
  ass_set_frame_size(g_renderer, g_w, g_h);
  ass_set_pixel_aspect(g_renderer, 1.0);
  // NOTE: ass_set_fonts() is deferred until after the embedded font
  // attachments are added: libass builds its embedded-font provider at that
  // point and ignores fonts added later.
  g_track = ass_new_track(g_lib);
  if (!g_track) return -3;
  g_ready = 1;
  return 0;
}

int assr_add_font(const char *name, const char *data, int len) {
  if (!g_ready || !data || len <= 0) return -1;
  ass_add_font(g_lib, name ? name : "font.ttf", data, len);
  return 0;
}

void assr_set_fonts(void) {
  if (g_ready) ass_set_fonts(g_renderer, NULL, "Liberation Sans", ASS_FONTPROVIDER_NONE, NULL, 0);
}

void assr_header(const char *data, int len) {
  if (!g_ready || !data || len <= 0) return;
  ass_process_codec_private(g_track, data, len);
}

void assr_chunk(const char *line, int len, int start_ms, int duration_ms) {
  if (!g_ready || !line || len <= 0) return;
  ass_process_chunk(g_track, line, len, start_ms, duration_ms);
}

void assr_set_frame_size(int w, int h) {
  if (!g_ready) return;
  g_w = w > 0 ? w : g_w;
  g_h = h > 0 ? h : g_h;
  ass_set_frame_size(g_renderer, g_w, g_h);
}

/**
 * Compose libass images into a transparent RGBA frame.
 * ASS_Image::color is 0xAABBGGRR (libass convention).
 */
int assr_render(int now_ms, uint8_t *out, int cap, int *o_w, int *o_h) {
  if (!g_ready || !out || cap <= 0) return -1;
  const int need = g_w * g_h * 4;
  if (cap < need) return -1;
  memset(out, 0, (size_t)need);
  int change = 0;
  ASS_Image *img = ass_render_frame(g_renderer, g_track, now_ms, &change);
  int any = 0;
  for (; img; img = img->next) {
    any = 1;
    const int w = img->w, h = img->h;
    if (w <= 0 || h <= 0) continue;
    const uint32_t c = img->color;
    // libass packs colors as 0xRRGGBBAA (see ass_parse.h: _r/_g/_b/_a).
    const int cr = (c >> 24) & 0xff;
    const int cg = (c >> 16) & 0xff;
    const int cb = (c >> 8) & 0xff;
    // ASS alpha is inverted (0 = opaque).
    const int ca = 255 - (c & 0xff);
    for (int y = 0; y < h; y++) {
      const int dy = img->dst_y + y;
      if (dy < 0 || dy >= g_h) continue;
      const uint8_t *row = img->bitmap + y * img->stride;
      for (int x = 0; x < w; x++) {
        const int dx = img->dst_x + x;
        if (dx < 0 || dx >= g_w) continue;
        const int a = (row[x] * ca + 127) / 255;
        if (a <= 0) continue;
        uint8_t *p = out + (size_t)(dy * g_w + dx) * 4;
        // Source-over onto the transparent frame.
        const int ia = 255 - a;
        p[0] = (uint8_t)((cr * a + p[0] * ia + 127) / 255);
        p[1] = (uint8_t)((cg * a + p[1] * ia + 127) / 255);
        p[2] = (uint8_t)((cb * a + p[2] * ia + 127) / 255);
        p[3] = (uint8_t)(a + (p[3] * ia + 127) / 255);
      }
    }
  }
  if (o_w) *o_w = g_w;
  if (o_h) *o_h = g_h;
  return any;
}

void assr_clear(void) {
  if (g_ready) ass_flush_events(g_track);
}

void assr_destroy(void) {
  if (g_track) { ass_free_track(g_track); g_track = NULL; }
  if (g_renderer) { ass_renderer_done(g_renderer); g_renderer = NULL; }
  if (g_lib) { ass_library_done(g_lib); g_lib = NULL; }
  g_ready = 0;
}
