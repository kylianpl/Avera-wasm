// packages/sw-decode/vendor/aacopus/bridge.c — decode-only AAC + Opus.
// Built with FFmpeg libavcodec/libavutil/libswresample (LGPL-2.1-or-later),
// see BUILD.md. The bridge is original (same contract as eac3/mp4v).
//
// slot = aacopus_create(codec_id, extradata, extra_len, channels, sample_rate)
//   codec_id: 86018=AAC, 86022=Opus; returns 0..3, <0 on error.
// n = aacopus_decode(slot, in, len, out, cap, &sr, &ch, &nb)
//   Writes interleaved float32; n = samples per channel (>=0), <0 on error.
// aacopus_flush(slot) / aacopus_free(slot)
#include <stdint.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavutil/channel_layout.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/samplefmt.h>

#define MAX_SLOTS 4
#define MAX_CHANNELS 8

static AVCodecContext *G_ctx[MAX_SLOTS] = {0, 0, 0, 0};
static AVPacket *G_pkt[MAX_SLOTS] = {0, 0, 0, 0};
static AVFrame *G_frm[MAX_SLOTS] = {0, 0, 0, 0};

static void slot_clear(int slot) {
  if (G_frm[slot]) av_frame_free(&G_frm[slot]);
  if (G_pkt[slot]) av_packet_free(&G_pkt[slot]);
  if (G_ctx[slot]) avcodec_free_context(&G_ctx[slot]);
}

int aacopus_create(int codec_id, const uint8_t *extra, int extra_len,
                   int channels, int sample_rate) {
  const char *name = (codec_id == 86022) ? "opus" : (codec_id == 86018 ? "aac" : NULL);
  if (!name) return -1;
  av_log_set_level(AV_LOG_ERROR);
  const AVCodec *dec = avcodec_find_decoder_by_name(name);
  if (!dec) return -1;
  int slot = -1;
  for (int i = 0; i < MAX_SLOTS; i++) {
    if (!G_ctx[i]) { slot = i; break; }
  }
  if (slot < 0) return -2;
  AVCodecContext *ctx = avcodec_alloc_context3(dec);
  if (!ctx) return -3;
  ctx->request_sample_fmt = AV_SAMPLE_FMT_FLTP;
  if (channels > 0 && channels <= MAX_CHANNELS) {
    av_channel_layout_default(&ctx->ch_layout, channels);
  }
  if (sample_rate > 0) ctx->sample_rate = sample_rate;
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

static int write_frame(AVFrame *frm, float *out, int cap, int *total,
                       int *ch0, int *o_sr, int *o_ch, int *o_nb) {
  const int nb = frm->nb_samples;
  const int ch = frm->ch_layout.nb_channels;
  if (nb <= 0 || ch <= 0 || ch > MAX_CHANNELS) return -6;
  if (*ch0 < 0) *ch0 = ch;
  if (ch != *ch0 || *total + nb > cap) return -6;
  if (frm->format == AV_SAMPLE_FMT_FLTP) {
    for (int c = 0; c < ch; c++) {
      const float *plane = (const float *)frm->extended_data[c];
      for (int i = 0; i < nb; i++) out[(*total + i) * ch + c] = plane[i];
    }
  } else if (frm->format == AV_SAMPLE_FMT_FLT) {
    memcpy(out + (size_t)(*total) * ch, frm->extended_data[0],
           (size_t)nb * ch * sizeof(float));
  } else if (frm->format == AV_SAMPLE_FMT_S16P) {
    for (int c = 0; c < ch; c++) {
      const int16_t *plane = (const int16_t *)frm->extended_data[c];
      for (int i = 0; i < nb; i++) out[(*total + i) * ch + c] = plane[i] / 32768.0f;
    }
  } else if (frm->format == AV_SAMPLE_FMT_S16) {
    const int16_t *src = (const int16_t *)frm->extended_data[0];
    for (int i = 0; i < nb * ch; i++) out[*total * ch + i] = src[i] / 32768.0f;
  } else {
    return -5;
  }
  *total += nb;
  if (o_sr) *o_sr = frm->sample_rate;
  if (o_ch) *o_ch = ch;
  if (o_nb) *o_nb = *total;
  return 0;
}

int aacopus_decode(int slot, const uint8_t *in, int in_len, float *out, int cap,
                   int *o_sr, int *o_ch, int *o_nb) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return -1;
  if (!in || in_len <= 0 || !out || cap <= 0) return -2;
  AVCodecContext *ctx = G_ctx[slot];
  AVPacket *pkt = G_pkt[slot];
  AVFrame *frm = G_frm[slot];
  pkt->data = (uint8_t *)in;
  pkt->size = in_len;
  int ret = avcodec_send_packet(ctx, pkt);
  av_packet_unref(pkt);
  if (ret < 0) return -3;
  int total = 0, ch0 = -1;
  for (;;) {
    ret = avcodec_receive_frame(ctx, frm);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) break;
    if (ret < 0) return -4;
    const int wr = write_frame(frm, out, cap, &total, &ch0, o_sr, o_ch, o_nb);
    av_frame_unref(frm);
    if (wr < 0) return wr;
  }
  if (o_nb) *o_nb = total;
  return total;
}

void aacopus_flush(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS || !G_ctx[slot]) return;
  avcodec_flush_buffers(G_ctx[slot]);
}

void aacopus_free(int slot) {
  if (slot < 0 || slot >= MAX_SLOTS) return;
  slot_clear(slot);
}
