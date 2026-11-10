#!/bin/sh
# Образцы для тестов звука: речь через `say`, остальное через `ffmpeg`. Всё 16 кГц, моно, 16 бит.
# `say -o` пишет в файл и ничего не проигрывает.
set -e
cd "$(dirname "$0")"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
to_wav() { ffmpeg -y -loglevel error -i "$1" -ar 16000 -ac 1 -c:a pcm_s16le -bitexact -map_metadata -1 "$2"; }

say -v Milena -o "$TMP/ru.aiff" 'Здравствуйте, ребята. Сегодня мы разберём сложение дробей. Кто скажет, чему равна одна вторая плюс одна четвёртая?'
to_wav "$TMP/ru.aiff" speech-ru-16k.wav
say -v Samantha -o "$TMP/en.aiff" 'Could you please explain why the denominator stays the same when we add these two fractions together?'
to_wav "$TMP/en.aiff" speech-en-16k.wav
ffmpeg -y -loglevel error -f lavfi -i anullsrc=r=16000:cl=mono -t 5 -c:a pcm_s16le -bitexact silence-16k.wav
ffmpeg -y -loglevel error -f lavfi -i 'anoisesrc=r=16000:c=pink:a=0.003:seed=7' -ac 1 -t 5 -c:a pcm_s16le -bitexact room-noise-16k.wav
# Частота проверяется по числу пересечений нуля: 440 Гц из файла 48 кГц должны остаться 440 Гц в кадрах 16 кГц.
ffmpeg -y -loglevel error -f lavfi -i 'sine=frequency=440:sample_rate=48000' -t 6 -ac 1 -c:a pcm_s16le -bitexact tone-440-48k.wav
