# Windows Whisper under changing CPU load

With no added workers, the adaptive build saved about 120 ms per command and finished sooner in 63 of 64 pairs. It chose eight threads in 62 of 64 requests in those stages and only twice in 64 requests with added workers.

Under load, there was no consistent improvement in scroll latency. With 16 workers, each build won eight scroll pairs and the longest wait rose from 1.33 s to 1.59 s. With eight workers, the adaptive build had a lower scroll median in each pass but a higher median when pooled. The passes ran at different background loads, so the table also gives differences within each pair.

Upstream [3bc96a2](https://github.com/saadkamal/opensky/commit/3bc96a2402d6df1cdbb8a81633308ab048d7de1f) used four threads throughout. The [adaptive build](https://github.com/MoncefAfif/opensky/commit/dea624fabe93ac29cfd60c03deceb70c405754b1) started at four, requested eight below 20% CPU use and returned to four at 30% or without a fresh sample. Each build kept one server and one model loaded across all four stages of a pass.

## Timings in milliseconds

Each stage contributed eight pairs per measurement in each of two passes. Both zero-worker stages are pooled. Δ is the median of the paired differences (adaptive minus upstream). Negative values mean the adaptive build finished sooner. The last column counts native inferences using eight threads on the adaptive build.

| Workers | Measurement | Upstream median | Adaptive median | Paired Δ | Adaptive faster | Upstream max | Adaptive max | Eight threads |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | Scroll | 558.2 | 434.6 | -119.9 | 31/32 | 616.8 | 610.9 | 30/32 |
| 0 | Transcript | 427.2 | 304.1 | -121.4 | 32/32 | 538.5 | 391.1 | 32/32 |
| 8 | Scroll | 715.0 | 749.6 | -15.3 | 9/16 | 898.8 | 880.7 | 0/16 |
| 8 | Transcript | 598.5 | 584.2 | -25.7 | 13/16 | 772.8 | 718.5 | 1/16 |
| 16 | Scroll | 1018.2 | 1023.5 | -4.9 | 8/16 | 1332.7 | 1590.1 | 1/16 |
| 16 | Transcript | 1026.5 | 1003.8 | -7.0 | 8/16 | 1435.9 | 1203.5 | 0/16 |

All 128 measured scroll actions had the correct direction and distance. All 128 measured direct transcripts matched the command. The [paired timings](windows-whisper.csv) include one unscored warm-up per build, measurement and stage. Earlier tests of a synchronous sampler are excluded. Its CPU reads could stall command dispatch under load. The measured version takes two readings asynchronously during the first word and defaults to four threads if the result is late or over three seconds old.

## How load changed during each pass

The CPU column is the average across the whole stage, including transcription. The decision for each clip used a separate sample taken before inference. Times are medians in milliseconds, upstream → adaptive. Counts exclude warm-ups.

| Pass | Workers | CPU | Scroll | Transcript | Eight threads |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 0 | 26.4% | 545.3 → 436.3 | 425.3 → 296.4 | 16/16 |
| 1 | 8 | 74.4% | 843.9 → 833.4 | 723.1 → 685.7 | 0/16 |
| 1 | 16 | 97.0% | 1156.1 → 1244.7 | 1104.8 → 1046.7 | 0/16 |
| 1 | 0 | 25.1% | 561.5 → 423.9 | 445.4 → 318.7 | 16/16 |
| 2 | 0 | 31.1% | 578.8 → 460.0 | 430.6 → 311.3 | 14/16 |
| 2 | 16 | 53.4% | 776.6 → 811.7 | 843.3 → 865.0 | 1/16 |
| 2 | 8 | 37.4% | 645.4 → 635.5 | 513.9 → 508.0 | 1/16 |
| 2 | 0 | 20.9% | 544.3 → 423.6 | 422.6 → 303.8 | 16/16 |

## Method

- Windows 11 (build 26300), Intel Core i5-12600KF, 16 logical processors, Node.js 24.24.0. Both builds used the same pinned whisper.cpp 1.9.6 and multilingual `ggml-base-q5_1.bin` model. Both ran at above-normal priority. The harness compared each requested count with the server’s reported thread count.
- Each pass began after CPU use stayed below 18% for six seconds. The first added 0, 8, 16 and 0 normal-priority CPU workers. The second added 0, 16, 8 and 0 workers and reversed the server launch order. Zero means no added workers. Other applications could still use the processor. Each stage balanced which build went first and ran requests one at a time.
- **Scroll** measures the time from delivery of the last loud 20 ms audio frame to a simulated local action. The test alternated synthetic English “Scroll down” and “Scroll up” at normal speed. The regular voice path handled previews and padding. No microphone or display timing is included.
- **Transcript** times `transcribe()` on the same “Scroll down” clip with `audio_ctx=1024`. Both builds had a 400 ms interval before each timed call. The adaptive build sampled background load during this interval. Direct calls ran after the scroll pairs, with the prior inference estimate restored after each call.

These measurements cover two short commands on one PC. They don’t establish performance on other processors, longer dictation or other languages.
