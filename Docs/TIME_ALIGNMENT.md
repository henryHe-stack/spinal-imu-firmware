# IMU/Camera Time Alignment

This document describes the host-side time-alignment module in `HostApp/js/time-align.js`.
It is intentionally small: no firmware or protocol change, no camera driver, no UI change.

## Problem

The firmware timestamp is the MCU **read midpoint** of a 51-byte BNO055 I2C
transaction. It is not the BNO055 fusion sample instant. The three nodes are
read sequentially (C0 -> C4 -> C7), so one frame contains three different
read midpoints. The following is an illustrative schedule, not a bench measurement:

```
C0 read: 0.0 .. 4.6 ms
C4 read: 5.0 .. 9.6 ms
C7 read: 10.0 .. 14.6 ms
```

Represent each camera frame by a reference time, preferably its exposure
midpoint. This does not model per-row exposure in a rolling shutter. The
alignment problem is:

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

Direct synchronization pairs are fitted without binning. For arrival-time
estimation, `clockPairsFromFrames` uses only valid C4 samples and
`receivedAtUs` or `receivedAt`. `fitClockFromFrames` keeps the lowest
`hostUs - deviceUs` pair in each time bin (default 2 s) to reduce the
influence of variable transport delay. If there is only one distinct device
time after selection, the fit can estimate an offset but not drift (`a = 1`).

**Important:** arrival pairs contain the minimum transport latency. The fitted
`b` is biased by that latency. This is acceptable for a first software-only
alignment, but it is exactly why a hardware FSYNC/trigger is the next step.
FSYNC integrations can pass captured `(mcu_us, host_us)` pairs directly to
`fitAffineClock` if both timestamps refer to the same physical event. Neither a
small fit residual nor a high alignment quality proves absolute timing accuracy.

### Aligner

```js
import { TimeAligner } from "../js/time-align.js";

const aligner = new TimeAligner({ clock, strategy: "slerp", maxGapMs: 60 });
for (const frame of imuFrames) aligner.pushFrame(frame);

const aligned = aligner.align({ timestampUs: cameraExposureHostUs });
// aligned.samples.C0.q, aligned.samples.C4.q, aligned.samples.C7.q
// aligned.quality: 1 at zero age, 0 when stale
// aligned.stale: true when a node is unavailable or max age > maxGapMs
```

`TimeAligner` keeps at most `maxSamples` per node (default 512) and ignores
backward/duplicate timestamps, explicitly unknown sample times, and invalid
quaternions. Use one device session per aligner. If `sourceEpoch` is present,
a change raises an error; after a device restart create a new aligner and fit
a new clock. Pass already unwrapped device timestamps from one session.

### Batch helper

```js
import { alignFrames } from "../js/time-align.js";

const { clock, aligned } = alignFrames(imuFrames, cameraFrames, {
  strategy: "slerp",
  maxGapMs: 60,
});
```

`alignFrames` fits the clock from C4 arrival pairs if `clock` is not supplied.
It retains all supplied IMU samples for offline alignment; the live
`maxSamples` limit does not apply. Process large data sets in batches with
overlapping boundaries or use a streaming aligner. CSV/rosbag parsing is not
included.

## Quality

`align` returns:

- `maxAgeMs`: maximum distance from the camera time to the used sample (0 for
  interpolated frames, >0 at buffer edges);
- `valid`: all three nodes have a result;
- `stale`: `true` if a node is unavailable or `maxAgeMs > maxGapMs`;
- `quality`: `0` when stale, otherwise `1 - maxAgeMs / maxGapMs`;
- per-node `mode`: `exact`, `slerp`, `nearest`, or `edge`.

An exact timestamp uses the observed sample. SLERP returns no value for a
node when its bracketing interval exceeds `maxGapMs`, even if the target is
close to one endpoint.

`edge` means the camera time was outside the node's buffer and the nearest edge
sample was held. Callers should treat `stale`/`quality` as a gate, not silently
use the value.

## Why no firmware change

The firmware already emits per-node `timestamp_start/mid/end` in v1. This
module consumes those timestamps and preserves them. It does not reinterpret
the protocol and does not require a new frame field.

A future hardware step is to capture the same timing event on the camera and
MCU sides and verify how each timestamp relates to exposure. That capture,
protocol integration and timing characterization are outside this PR.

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
- No BNO055 internal sample-latency compensation. Common clock events do not
  by themselves identify when the BNO055 acquired or fused a sample.
- No skin-slip, magnetic-disturbance, or visual-model compensation.
- No UI integration in this PR. The module is a library with tests so the
  workstation can adopt it without changing the current visualization.
