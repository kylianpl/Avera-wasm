// packages/sw-decode/vendor/bitmap/bridge.c — PGS / VobSub bitmap subtitles.
// FFmpeg libavcodec subtitle decoders (pgssub/dvdsub), LGPL-2.1+, see BUILD.md.
//
// bitmap_create(name, w, h) -> slot or <0
// bitmap_decode(slot, in, len, out, cap, &x, &y, &w, &h) -> 1 bitmap / 0 none
// bitmap_flush(slot) / bitmap_free(slot)
//
// The output is RGBA for the union bounding box of the decoded rects; x/y are
// its top-left in the video frame. The JS worker draws it on the subtitle
// canvas at the packet's start/end time.
#include <stdint.h>
#include <string.h>
#include <stdlib.h>

#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/pixfmt.h>

#define MAX_SLOTS 2

static AVCodecContext *G_ctx[MAX_SLOTS] = {0, 0};
static AVPacket *G_pkt[MAX_SLOTS] = {0, 0};
static AVSubtitle G_sub[MAX_SLOTS];

static void slot_clear(int slot) {
  if (G_pkt[slot]) av_packet_free(&G_pkt[slot]);
  if (G_ctx[slot]) avcodec_free_context(&G_ctx[slot]);
  memset(&G_sub[slot], 0, sizeof(AVSubtitle));
}

int bitmap_create(const char *name, int width, int height) {
  if (!name) return -1;
  av_log_set_level(AV_LOG_ERROR);
  const char *decoder = strcmp(name, "vobsub") == 0 ? "dvdsub" : "pgssub";
  const AVCodec *dec = avcodec_find_decoder_by_name(decoder);
  if (!dec) return -1;
  int slot = -1;
  for (int i = 0; i < MAX_SLOTS; i++) if (!G_ctx[i]) { slot = i; break; }
  if (slot < 0) return -2;
  AVCodecContext *ctx = avcodec_alloc_context3(dec);
  if (!ctx) return -3;
  if (width > 0) ctx->width = width;
  if (height > 0) ctx->height = height;
  if (avcodec_open2(ctx, dec, NULL) < 0) {
    avcodec_free_context(&ctx);
    return -4;
  }
  G_pkt[slot] = av_packet_alloc();
  if (!G_pkt[slot]) {
    slot_clear(slot);
    return -5;
  }
  G_ctx[slot] = ctx;
  memset(&G_sub[slot], 0, sizeof(AVSubtitle));
  return slot;
}

int bitmap_decode(int slot, const uint8_t *in, int in_len, uint8_t *out, int cap,
                  int *ox, int *oy, int *ow, int *oh) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return -1;
  if (!out || cap <= 0) return -2;
  AVCodecContext *ctx = G_ctx[slot];
  AVPacket *pkt = G_pkt[slot];
  AVSubtitle *sub = &G_sub[slot];
  avsubtitle_free(sub);
  pkt->data = (uint8_t *)in;
  pkt->size = in_len;
  int got = 0;
  int ret = avcodec_decode_subtitle2(ctx, sub, &got, pkt);
  av_packet_unref(pkt);
  if (ret < 0) return -3;
  if (!got || sub->num_rects <= 0) return 0;

  int x0 = 1 << 30, y0 = 1 << 30, x1 = -1, y1 = -1;
  for (unsigned i = 0; i < sub->num_rects; i++) {
    AVSubtitleRect *r = sub->rects[i];
    if (!r || r->type != SUBTITLE_BITMAP || r->w <= 0 || r->h <= 0) continue;
    if (r->x < x0) x0 = r->x;
    if (r->y < y0) y0 = r->y;
    if (r->x + r->w > x1) x1 = r->x + r->w;
    if (r->y + r->h > y1) y1 = r->y + r->h;
  }
  if (x1 <= x0 || y1 <= y0) { avsubtitle_free(sub); return 0; }
  const int bw = x1 - x0, bh = y1 - y0;
  if (bw * bh * 4 > cap) { avsubtitle_free(sub); return -6; }
  memset(out, 0, (size_t)bw * bh * 4);

  for (unsigned i = 0; i < sub->num_rects; i++) {
    AVSubtitleRect *r = sub->rects[i];
    if (!r || r->type != SUBTITLE_BITMAP || r->w <= 0 || r->h <= 0) continue;
    const uint8_t *src = r->data[0];
    const uint32_t *pal = (const uint32_t *)r->data[1];
    if (!src || !pal) continue;
    const int stride = r->linesize[0];
    for (int y = 0; y < r->h; y++) {
      const int dy = r->y - y0 + y;
      if (dy < 0 || dy >= bh) continue;
      const uint8_t *row = src + (size_t)y * stride;
      for (int x = 0; x < r->w; x++) {
        const int dx = r->x - x0 + x;
        if (dx < 0 || dx >= bw) continue;
        const uint32_t c = pal[row[x]];
        const int a = (c >> 24) & 0xff;
        if (!a) continue;
        // FFmpeg palette is 0xAARRGGBB.
        const int rr = (c >> 16) & 0xff;
        const int gg = (c >> 8) & 0xff;
        const int bb = c & 0xff;
        uint8_t *p = out + ((size_t)dy * bw + dx) * 4;
        const int ia = 255 - a;
        p[0] = (uint8_t)((rr * a + p[0] * ia + 127) / 255);
        p[1] = (uint8_t)((gg * a + p[1] * ia + 127) / 255);
        p[2] = (uint8_t)((bb * a + p[2] * ia + 127) / 255);
        p[3] = (uint8_t)(a + (p[3] * ia + 127) / 255);
      }
    }
  }
  if (ox) *ox = x0;
  if (oy) *oy = y0;
  if (ow) *ow = bw;
  if (oh) *oh = bh;
  avsubtitle_free(sub);
  return 1;
}

void bitmap_flush(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return;
  avcodec_flush_buffers(G_ctx[slot]);
  avsubtitle_free(&G_sub[slot]);
}

void bitmap_free(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS) return;
  slot_clear(slot);
}
