// packages/sw-decode/vendor/h264/bridge.c — decode-only H.264/AVC.
// Built with FFmpeg libavcodec/libavutil (LGPL-2.1-or-later), see BUILD.md.
//
// slot = h264_create(extradata, extra_len, width, height)
// r = h264_decode(slot, in, len, out, cap, exp_w, exp_h, &o_w, &o_h)
//   in is Annex B (the JS session converts length-prefixed packets).
//   1 = I420 frame written, 0 = no output (delay/EAGAIN), <0 = error.
// h264_flush(slot) / h264_free(slot)
#include <stdint.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/pixfmt.h>

#define MAX_SLOTS 4

static AVCodecContext *G_ctx[MAX_SLOTS] = {0, 0, 0, 0};
static AVPacket *G_pkt[MAX_SLOTS] = {0, 0, 0, 0};
static AVFrame *G_frm[MAX_SLOTS] = {0, 0, 0, 0};

static void slot_clear(int slot) {
  if (G_frm[slot]) av_frame_free(&G_frm[slot]);
  if (G_pkt[slot]) av_packet_free(&G_pkt[slot]);
  if (G_ctx[slot]) avcodec_free_context(&G_ctx[slot]);
}

int h264_create(const uint8_t *extra, int extra_len, int width, int height) {
  av_log_set_level(AV_LOG_ERROR);
  const AVCodec *dec = avcodec_find_decoder_by_name("h264");
  if (!dec) return -1;
  int slot = -1;
  for (int i = 0; i < MAX_SLOTS; i++) {
    if (!G_ctx[i]) { slot = i; break; }
  }
  if (slot < 0) return -2;
  AVCodecContext *ctx = avcodec_alloc_context3(dec);
  if (!ctx) return -3;
  if (width > 0) ctx->width = width;
  if (height > 0) ctx->height = height;
  if (extra && extra_len > 0) {
    ctx->extradata = av_mallocz((size_t)extra_len + AV_INPUT_BUFFER_PADDING_SIZE);
    if (!ctx->extradata) {
      avcodec_free_context(&ctx);
      return -3;
    }
    memcpy(ctx->extradata, extra, (size_t)extra_len);
    ctx->extradata_size = extra_len;
  }
  if (avcodec_open2(ctx, dec, NULL) < 0) {
    avcodec_free_context(&ctx);
    return -4;
  }
  G_pkt[slot] = av_packet_alloc();
  G_frm[slot] = av_frame_alloc();
  if (!G_pkt[slot] || !G_frm[slot]) {
    slot_clear(slot);
    return -5;
  }
  G_ctx[slot] = ctx;
  return slot;
}

static void copy_plane(uint8_t *dst, int dst_stride, const uint8_t *src,
                       int src_stride, int w, int h, int sx, int sy) {
  for (int y = 0; y < h; y++) {
    const uint8_t *row = src + (y * sy) * src_stride;
    uint8_t *d = dst + y * dst_stride;
    if (sx == 1 && sy == 1) {
      memcpy(d, row, w);
    } else {
      for (int x = 0; x < w; x++) {
        int sum = 0;
        for (int ay = 0; ay < sy; ay++)
          for (int ax = 0; ax < sx; ax++)
            sum += row[ay * src_stride + x * sx + ax];
        d[x] = (uint8_t)((sum + (sx * sy) / 2) / (sx * sy));
      }
    }
  }
}

int h264_decode(int slot, const uint8_t *in, int in_len, uint8_t *out, int cap,
                int exp_w, int exp_h, int *o_w, int *o_h) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return -1;
  if (!out || cap <= 0) return -2;
  AVCodecContext *ctx = G_ctx[slot];
  AVPacket *pkt = G_pkt[slot];
  AVFrame *frm = G_frm[slot];
  int ret;
  if (!in || in_len <= 0) {
    ret = avcodec_send_packet(ctx, NULL);
    if (ret < 0) return 0;
  } else {
    pkt->data = (uint8_t *)in;
    pkt->size = in_len;
    ret = avcodec_send_packet(ctx, pkt);
    av_packet_unref(pkt);
    if (ret < 0) return -3;
  }
  ret = avcodec_receive_frame(ctx, frm);
  if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return 0;
  if (ret < 0) return -4;
  const int w = frm->width, h = frm->height;
  if (o_w) *o_w = w;
  if (o_h) *o_h = h;
  if (w != exp_w || h != exp_h || w <= 0 || h <= 0) {
    av_frame_unref(frm);
    return -6;
  }
  const int uv_w = (w + 1) >> 1, uv_h = (h + 1) >> 1;
  const int y_size = w * h, uv_size = uv_w * uv_h;
  if (y_size + 2 * uv_size > cap) {
    av_frame_unref(frm);
    return -6;
  }
  int sx = 1, sy = 1, planes = 3;
  switch (frm->format) {
    case AV_PIX_FMT_YUV420P:
    case AV_PIX_FMT_YUVJ420P:
      sx = 1; sy = 1; break;
    case AV_PIX_FMT_YUV422P:
    case AV_PIX_FMT_YUVJ422P:
      sx = 1; sy = 2; break;
    case AV_PIX_FMT_YUV444P:
    case AV_PIX_FMT_YUVJ444P:
      sx = 2; sy = 2; break;
    default:
      av_frame_unref(frm);
      return -5;
  }
  copy_plane(out, w, frm->data[0], frm->linesize[0], w, h, 1, 1);
  copy_plane(out + y_size, uv_w, frm->data[1], frm->linesize[1], uv_w, uv_h, sx, sy);
  copy_plane(out + y_size + uv_size, uv_w, frm->data[2], frm->linesize[2], uv_w, uv_h, sx, sy);
  av_frame_unref(frm);
  return 1;
}

void h264_flush(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return;
  avcodec_flush_buffers(G_ctx[slot]);
}

void h264_free(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS) return;
  slot_clear(slot);
}
