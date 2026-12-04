# Models

Used by `src/dsp_analyzer/mlVocalDetector.ts` (Ring Breaker's Drop style).

## yamnet/

YAMNet audio event classifier (Google, AudioSet), converted to TensorFlow.js graph format
(input: 16 kHz mono waveform; outputs: class scores, 1024-d embeddings, log-mel
spectrogram). Only the embeddings are used.

- Source: https://tfhub.dev/google/tfjs-model/yamnet/tfjs/1
- License: Apache License 2.0

## voice-instrumental/head.bin

The `voice_instrumental-audioset-yamnet-1` classification head by the Music Technology
Group, Universitat Pompeu Fabra (Essentia models), converted from its ONNX release to raw
little-endian float32: dense kernel [1024×100], dense bias [100], dense_1 kernel [100×2],
dense_1 bias [2]. Output classes: [instrumental, voice].

- Source: https://essentia.upf.edu/models/classification-heads/voice_instrumental/
- License: Creative Commons Attribution-NonCommercial-ShareAlike 4.0
  (https://creativecommons.org/licenses/by-nc-sa/4.0/). Non-commercial use only;
  derivatives must be shared under the same license.
