# IMU/Camera Time Alignment

This document describes the host-side time-alignment module in `HostApp/js/time-align.js`.
It is intentionally small: no firmware or protocol change, no camera driver, no UI change.

## Problem

The firmware timestamp is the MCU **read midpoint** of a 51-byte BNO055 I2C
transaction. It is not the BNO055 fusion sample instant. The three nodes are
read sequentially (C0 -> C4 -> C7), so one frame contains three different
sample times:

```
C0 read: 0.0 .. 4.6 ms
C4 read: 5.0 .. 9.6 ms
C7 read: 10.0 .. 14.6 ms
```

A camera frame is exposed at one instant. The alignment problem is:

> given camera exposure time `t_cam` in host time, estimate `q_C0(t_cam)`,
> `q_C4(t_cam)`, and `q_C7(t_cam)` from the three per-node streams.

Taking the nearest IMU frame is not enough: the three nodes have different
ages, and the half-period quantization is 10 ms (1.2 deg at 120 deg/s).

## Two strategies

| Strategy | What it does | Use |
|---|---|---|
| `nearest` | maps device time to host time, picks the closest sample per node | baseline, debugging, very low CPU |
| `slerp` | maps device time to host time, SLERPs between the two bracketing samples per node | recommended default |

Both strategies use the same per-node buffers and the same clock fit. The only
difference is interpolation. This makes A/B comparison meaningful.

## API

### Input frames

IMU frame (HostApp snapshot or plain samples array):

```js
{
  sequence: 42,
  receivedAt: 1760000000123,       // Date.now() ms, optional if receivedAtUs given
  samples: [                       // array or {C0,C4,C7} object
    { node: "C0", timestampUs: 1234567, q: {w:1,x:0,y:0,z:0}, valid: true },
    { node: "C4", timestampUs: 1239571, q: {...}, valid: true },
    { node: "C7", timestampUs: 1244575, q: {...}, valid: true },
  ],
}
```

Camera frame:

```js
{ timestampUs: 1760000001000000 }  // host microseconds, preferably exposure midpoint
```

If `hostTimestampUs` is present it wins over `timestampUs`.

### Clock fit

```js
import { fitAffineClock, clockPairsFromFrames, fitClockFromFrames } from "../js/time-align.js";

const clock = fitAffineClock([
  { deviceUs: 1234567, hostUs: 1760000000123000 },
  { deviceUs: 1254567, hostUs: 1760000000143000 },
]);
clock.toHost(1234567); // host microseconds
```

`fitAffineClock` returns `{a, b, rmsUs, count, toHost}` and solves:

```
host_us = a * device_us + b
```

For arrival-time pairs, `clockPairsFromFrames` builds one pair per frame from
the C4 sample and `receivedAt`. `fitAffineClock` keeps the minimum-delay pair
in each time bin (lower envelope), so USB/Bluetooth/scheduler long tails do not
drag the offset.

**Important:** arrival pairs contain the minimum transport latency. The fitted
`b` is biased by that latency. This is acceptable for a first software-only
alignment, but it is exactly why a hardware FSYNC/trigger is the next step.
FSYNC integrations can pass captured `(mcu_us, host_us)` pairs directly to
`fitAffineClock` and get an unbiased clock.

### Aligner

```js
import { TimeAligner } from "../js/time-align.js";

const aligner = new TimeAligner({ clock, strategy: "slerp", maxGapMs: 60 });
for (const frame of imuFrames) aligner.pushFrame(frame);

const aligned = aligner.align({ timestampUs: cameraExposureHostUs });
// aligned.samples.C0.q, aligned.samples.C4.q, aligned.samples.C7.q
// aligned.quality: 1 at zero age, 0 when stale
// aligned.stale: true when a node has no sample or max age > maxGapMs
```

`TimeAligner` keeps at most `maxSamples` per node (default 512) and ignores
backward/duplicate timestamps and invalid samples (`valid === false` or `q` null).

### Batch helper

```js
import { alignFrames } from "../js/time-align.js";

const { clock, aligned } = alignFrames(imuFrames, cameraFrames, {
  strategy: "slerp",
  maxGapMs: 60,
});
```

`alignFrames` fits the clock from `receivedAt` if `clock` is not supplied, then
pushes all IMU frames and aligns all camera frames. This is the path used by
offline CSV/rosbag replay.

## Quality

`align` returns:

- `maxAgeMs`: maximum distance from the camera time to the used sample (0 for
  interpolated frames, >0 at buffer edges);
- `stale`: `true` if any node is empty or `maxAgeMs > maxGapMs`;
- `quality`: `0` when stale, otherwise `1 - maxAgeMs / maxGapMs`;
- per-node `mode`: `slerp`, `nearest`, or `edge`.

`edge` means the camera time was outside the node's buffer and the nearest edge
sample was held. Callers should treat `stale`/`quality` as a gate, not silently
use the value.

## Why no firmware change

The firmware already emits per-node `timestamp_start/mid/end` in v1. This
module consumes those timestamps and preserves them. It does not reinterpret
the protocol and does not require a new frame field.

The next hardware step (not in this PR) is FSYNC -> STM32 capture, which adds a
`sync_tick_us` to the frame and makes the clock fit unbiased. The host-side
`fitAffineClock` API already accepts those pairs, so the firmware change can be
reviewed separately.

## Verification

```powershell
cd HostApp
node --test tests/time-align.test.mjs
node --test tests/*.test.mjs
```

The tests use synthetic data only and cover:

- shortest-arc SLERP with a negated quaternion;
- affine fit with known scale/offset;
- lower-envelope arrival fit under jitter;
- removal of the 0/5/10 ms per-node offsets;
- nearest vs SLERP error difference;
- stale camera frames and invalid samples;
- HostApp snapshot-object input.

No hardware or camera data is required.

## Limitations

- The camera timestamp must already be host time. A driver that publishes
  delivery time instead of exposure time will still be wrong; this module
  cannot recover the exposure instant.
- No BNO055 internal sample-latency compensation. The nominal 0-10 ms fusion
  delay remains; FSYNC + DRDY is the hardware fix.
- No skin-slip, magnetic-disturbance, or visual-model compensation.
- No UI integration in this PR. The module is a library with tests so the
  workstation can adopt it without changing the current visualization.
