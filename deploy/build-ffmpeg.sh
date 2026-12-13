#!/bin/sh
# Grid starts a converter for each short fragment. Loading the distribution's
# full set of shared libraries on every invocation costs a significant part of
# the CPU budget. Keep the command-line tools and build in the formats we use.
set -eu

version=9.1
sha256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
archive=ffmpeg-$version.tar.xz
source_dir=/out/share/ffmpeg
asm=
case "$(apk --print-arch)" in
  x86|x86_64) asm=nasm ;;
esac
apk add --no-cache build-base curl pkgconf x264-dev xz $asm
mkdir -p "$source_dir" /out/bin
cd "$source_dir"
curl -fsSL --proto '=https' --retry 3 -o "$archive" "https://ffmpeg.org/releases/$archive"
echo "$sha256  $archive" | sha256sum -c -
tar xJf "$archive" -C /tmp
cd "/tmp/ffmpeg-$version"

# MP4 input via loopback HTTP, HLS output, and MPEG-TS preview conversion.
# The packaged playback check also creates a test movie and probes both
# video and audio. Keep native SIMD optimizations on amd64 and arm64.
./configure --disable-debug --disable-doc --disable-autodetect --disable-everything \
  --enable-ffmpeg --enable-ffprobe --enable-gpl --enable-libx264 \
  --enable-protocol=file,http,tcp,pipe --enable-demuxer=mov,mpegts \
  --enable-parser=aac,aac_latm,h264,hevc,mpeg4video,mpegaudio,mpegvideo,ac3 \
  --enable-decoder=aac,aac_latm,h264,hevc,mpeg4,mp3,ac3,eac3,alac,opus,pcm_s16le,pcm_s16be,pcm_s24le,wrapped_avframe,rawvideo \
  --enable-encoder=libx264,aac --enable-filter=select,scale,aformat,aresample,format \
  --enable-bsf=aac_adtstoasc,extract_extradata,h264_mp4toannexb,hevc_mp4toannexb \
  --enable-muxer=hls,mpegts,mp4 --enable-indev=lavfi --enable-filter=testsrc2,sine
make -j4 ffmpeg ffprobe
cp ffmpeg ffprobe /out/bin/
cp COPYING.GPLv2 LICENSE.md "$0" "$source_dir/"
