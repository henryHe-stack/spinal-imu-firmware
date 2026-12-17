import { AXIS_COLORS, nearestFrameIndex, sessionPosition } from "./signals.js";
import { ALERT_BANDS, ALERT_SETTINGS } from "./posture-alerts.js";
import { preparePlot } from "./canvas-resolution.js";
import { DRIVE_LABELS } from "./driver-rules.js";

const MAX_HISTORY_FRAMES = 30_000;
const PLOT_LEFT = 42, PLOT_RIGHT = 10;
const alertNames = {
  forward: "前屈", back: "后仰", right: "右侧倾", left: "左侧倾", nod: "重复点头",
  ...DRIVE_LABELS,
};
const isNod = key => key === "nod" || key === "drive-nod" || key === "drive-dip";
const formatDeviceTime = (us) => `${(us / 1_000_000).toFixed(3)} s`;
const formatSigned = (value) => Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}°` : "—";
function formatHostTime(ms) {
  const date = new Date(ms), pad = (value, width = 2) => String(value).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

// Selected history and incoming acquisition have separate state. Seeking never
// stops reception. Call onSelect with an immutable, complete three-node frame.
export class PoseTimeline {
  constructor({ range, ticks, notices, canvases, current, hostTime, mode, count, playButton, liveButton, previousButton, nextButton, speed, readouts, onSelect, isCurrentSnapshot }) {
    Object.assign(this, { range, ticks, notices, canvases, current, hostTime, mode, count, playButton, liveButton, previousButton, nextButton, speed, readouts, onSelect, isCurrentSnapshot });
    this.history = []; this.index = 0; this.live = true; this.playing = false; this.playTimer = null;
    this.alerts = []; this.nativeOnly = false;
    this.nextId = 0; this.tickWrites = 0; this.lastDrawAt = 0;
    this.listeners = new Set();
    this.anglesFor = (snapshot) => snapshot.relativeAngles ?? [snapshot.angleDegrees ?? 0, 0, 0];
    range.addEventListener("input", () => this.seek(Number(range.value)));
    playButton.addEventListener("click", () => this.togglePlayback());
    liveButton.addEventListener("click", () => this.goLive());
    previousButton.addEventListener("click", () => this.seek(this.index - 1));
    nextButton.addEventListener("click", () => this.seek(this.index + 1));
    ticks.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-id]");
      if (button) this.seek(Math.max(0, this.history.findIndex((item) => item.historyId === Number(button.dataset.id))));
    });
    notices?.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-time]");
      if (button) this.seek(nearestFrameIndex(this.history, Number(button.dataset.time)));
    });
    const resize = new ResizeObserver(() => this.draw());
    window.addEventListener("resize", () => this.draw());
    for (const canvas of canvases) {
      canvas.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        const bounds = canvas.getBoundingClientRect();
        const fraction = (event.clientX - bounds.left - PLOT_LEFT) / Math.max(1, bounds.width - PLOT_LEFT - PLOT_RIGHT);
        const start = this.history[0]?.sessionSeconds ?? 0, end = this.history.at(-1)?.sessionSeconds ?? start;
        this.seek(nearestFrameIndex(this.history, start + Math.max(0, Math.min(1, fraction)) * (end - start)));
      });
      resize.observe(canvas);
    }
  }

  reset() {
    this.history = []; this.live = true; this.index = 0;
    this.alerts = []; this.nativeOnly = false;
    this.renderAlerts();
    this.stopPlayback();
    this.range.value = this.range.max = "0"; this.range.disabled = true;
    this.count.textContent = "0"; this.current.textContent = this.hostTime.textContent = "—";
    delete this.current.dataset.sequence;
    this.updateReadouts(null);
    for (const button of [this.playButton, this.previousButton, this.nextButton]) button.disabled = true;
    this.renderTicks(); this.draw();
  }

  add(snapshot) {
    this.history.push({ ...snapshot, ...sessionPosition(this.history.at(-1), snapshot), historyId: this.nextId++ });
    let expiredSelection = false;
    if (this.history.length > MAX_HISTORY_FRAMES) {
      const removed = this.history.length - MAX_HISTORY_FRAMES;
      this.history.splice(0, removed); expiredSelection = !this.live && this.index < removed;
      this.index = Math.max(0, this.index - removed);
      if (this.alerts.length && this.alerts[0].time < this.history[0].sessionSeconds) {
        this.alerts = this.alerts.filter(event => event.time >= this.history[0].sessionSeconds);
        this.renderAlerts();
      }
    }
    this.range.max = String(this.history.length - 1); this.range.disabled = false;
    this.count.textContent = this.history.length.toLocaleString();
    for (const button of [this.playButton, this.previousButton, this.nextButton]) button.disabled = this.history.length < 2;
    if (this.live) this.index = this.history.length - 1;
    this.range.value = String(this.index);
    if (this.live || expiredSelection) this.present(false);
    this.tickWrites += 1;
    if (this.tickWrites >= 15 || this.history.length < 7) { this.renderTicks(); this.tickWrites = 0; }
    // Keep stream-rate parsing independent from chart paint frequency.
    if (performance.now() - this.lastDrawAt > 60) this.draw();
    this.notify();
    return this.history.at(-1);
  }

  addAlert(timestampUs, epoch, event) {
    for (let i = this.history.length - 1; i >= 0; i -= 1) {
      const frame = this.history[i];
      if (frame.sourceEpoch !== epoch) break;
      if (frame.timestampUs > timestampUs && i > 0) continue;
      const time = Math.min(this.history.at(-1).sessionSeconds, frame.sessionSeconds + (timestampUs - frame.timestampUs) / 1e6);
      if (Math.abs(timestampUs - frame.timestampUs) > ALERT_SETTINGS.maxGapMs * 1000) return;
      this.alerts.push({ ...event, time });
      if (this.alerts.length > 500) this.alerts.shift();
      this.renderAlerts();
      this.draw();
      return;
    }
  }

  renderAlerts() {
    if (!this.notices) return;
    this.notices.replaceChildren();
    for (const event of this.alerts.slice(-6)) {
      const button = document.createElement("button");
      button.type = "button"; button.dataset.time = String(event.time);
      const name = alertNames[event.key] ?? "姿态";
      const caption = event.key.startsWith("health-") ? name + (event.tier === 2 ? "二级" : "一级") :
        isNod(event.key) || event.key.startsWith("drive-") ? name : name + (event.level === 2 ? "重档" : "轻档");
      button.textContent = `${event.time.toFixed(1)} s · ${caption}`;
      this.notices.append(button);
    }
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify() { for (const listener of this.listeners) listener(); }

  currentSnapshot() { return this.history[this.index] ?? null; }

  readoutSnapshot() {
    const snapshot = this.currentSnapshot();
    return this.live && this.isCurrentSnapshot && !this.isCurrentSnapshot(snapshot) ? null : snapshot;
  }

  updateReadouts(snapshot) {
    if (!this.readouts) return;
    const values = snapshot ? this.anglesFor(snapshot) : [null, null, null];
    for (let i = 0; i < 3; i += 1) {
      if (this.readouts[i]) this.readouts[i].textContent = formatSigned(values[i]);
    }
  }

  present(immediate) {
    const snapshot = this.currentSnapshot(); if (!snapshot) return;
    this.current.textContent = formatDeviceTime(snapshot.timestampUs);
    this.hostTime.textContent = `接收于 ${formatHostTime(snapshot.receivedAt)}`;
    this.current.dataset.sequence = String(snapshot.sequence);
    this.updateReadouts(this.readoutSnapshot());
    this.onSelect(snapshot, immediate);
    this.notify();
  }

  seek(index) {
    if (!this.history.length) return;
    this.stopPlayback(); this.live = false;
    this.index = Math.max(0, Math.min(this.history.length - 1, Math.round(index)));
    this.range.value = String(this.index);
    this.updateMode(); this.present(true); this.draw();
  }

  goLive() {
    this.stopPlayback(); this.live = true;
    this.index = Math.max(0, this.history.length - 1); this.range.value = String(this.index);
    this.updateMode(); this.present(true); this.draw();
  }

  togglePlayback() {
    if (this.playing) { this.stopPlayback(); return; }
    if (this.history.length < 2) return;
    this.live = false;
    if (this.index >= this.history.length - 1) this.index = 0;
    this.playing = true; this.playButton.textContent = "Ⅱ";
    this.playButton.setAttribute("aria-label", "暂停历史姿态");
    this.updateMode(); this.range.value = String(this.index); this.present(true);
    this.scheduleNext();
  }

  scheduleNext() {
    if (!this.playing) return;
    if (this.index >= this.history.length - 1) { this.stopPlayback(); return; }
    const current = this.history[this.index], next = this.history[this.index + 1];
    const deviceDelta = (next.timestampUs - current.timestampUs) / 1000;
    const hostDelta = Math.max(1, next.receivedAt - current.receivedAt);
    const delay = (deviceDelta > 0 ? deviceDelta : hostDelta) / Number(this.speed.value);
    this.playTimer = window.setTimeout(() => {
      this.index = Math.min(this.index + 1, this.history.length - 1);
      this.range.value = String(this.index); this.present(true); this.draw(); this.scheduleNext();
    }, Math.min(60_000, Math.max(1, delay)));
  }

  stopPlayback() {
    if (this.playTimer !== null) window.clearTimeout(this.playTimer);
    this.playTimer = null; this.playing = false; this.playButton.textContent = "▶";
    this.playButton.setAttribute("aria-label", "播放历史姿态"); this.updateMode();
  }

  updateMode() {
    this.mode.textContent = this.live ? "实时" : this.playing ? "回放" : "历史";
    this.mode.classList.toggle("history", !this.live);
    this.liveButton.setAttribute("aria-pressed", String(this.live));
    this.notify();
  }

  renderTicks() {
    this.ticks.replaceChildren(); if (!this.history.length) return;
    const last = this.history.length - 1;
    const indexes = [...new Set(Array.from({ length: 6 }, (_, i) => Math.round(last * i / 5)))];
    for (const index of indexes) {
      const snapshot = this.history[index], button = document.createElement("button");
      button.type = "button"; button.dataset.id = String(snapshot.historyId);
      button.textContent = formatDeviceTime(snapshot.timestampUs);
      button.title = `跳转至第 ${snapshot.sequence} 帧`;
      this.ticks.append(button);
    }
  }

  draw() {
    const selected = this.readoutSnapshot();
    this.updateReadouts(selected);
    if (!this.canvases.some((canvas) => canvas.clientWidth)) return;
    this.lastDrawAt = performance.now();
    // Reuse each frame's angle triple across the three tracks.
    const frames = this.nativeOnly ? this.history.filter(frame => frame.nativeAngles) : this.history;
    const last = frames.length - 1, step = Math.max(1, Math.ceil(frames.length / 650));
    const points = [];
    let gap = false, prior = null;
    for (let index = 0; index <= last; index += 1) {
      const frame = frames[index];
      gap ||= frame.clockReset || frame.dataGap || prior !== null && frame.sessionSeconds - prior > ALERT_SETTINGS.maxGapMs / 1000;
      prior = frame.sessionSeconds;
      if (index % step && index !== last && !gap) continue;
      points.push({ time: prior, angles: this.anglesFor(frame), gap });
      gap = false;
    }
    const angles = selected ? this.anglesFor(selected) : [];
    this.canvases.forEach((canvas, axis) => this.drawTrack(canvas, axis, points, angles[axis]));
  }

  drawTrack(canvas, axis, points, selectedValue) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ctx = preparePlot(canvas, width, height);
    const left = PLOT_LEFT, right = Math.max(left + 1, width - PLOT_RIGHT), top = 10, bottom = height - 19;
    const first = this.history[0]?.sessionSeconds ?? 0, end = this.history.at(-1)?.sessionSeconds ?? first;
    const xOf = (time) => left + (right - left) * (time - first) / Math.max(0.001, end - first);
    const bands = ALERT_BANDS[axis];
    let maxAbs = Math.max(bands?.[1] ?? 10, Math.abs(selectedValue ?? 0));
    for (const { angles } of points) {
      if (Number.isFinite(angles[axis])) maxAbs = Math.max(maxAbs, Math.abs(angles[axis]));
    }
    maxAbs = 5 * Math.ceil(maxAbs * 1.08 / 5);
    const yOf = (value) => top + (maxAbs - value) / (2 * maxAbs) * (bottom - top);
    ctx.lineWidth = 1;
    ctx.font = '12px Inter, "Segoe UI", sans-serif'; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    if (bands) {
      const [light, heavy] = bands, limits = [maxAbs, heavy, light, -light, -heavy, -maxAbs];
      const colors = ["#f9d8d8", "#fff0c0", "#e4f3e9", "#fff0c0", "#f9d8d8"];
      for (let i = 0; i < colors.length; i += 1) {
        ctx.fillStyle = colors[i];
        ctx.fillRect(left, yOf(limits[i]), right - left, yOf(limits[i + 1]) - yOf(limits[i]));
      }
    }
    if (end > first) {
      const divisions = width < 460 ? 3 : 5;
      ctx.textAlign = "center";
      for (let i = 0; i <= divisions; i += 1) {
        const time = first + (end - first) * i / divisions, x = xOf(time);
        ctx.strokeStyle = "#798ba330";
        ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
        if (axis === 2 || axis === this.canvases.length - 1) {
          ctx.fillStyle = "#405b73";
          ctx.textAlign = i === divisions ? "right" : i === 0 ? "left" : "center";
          ctx.fillText(`${Number(time.toFixed(end - first < 10 ? 2 : 1))} s`, x, height - 8);
        }
      }
    }
    ctx.textAlign = "right";
    ctx.fillStyle = "#405b73";
    for (const value of bands ? [bands[1], bands[0], 0, -bands[0], -bands[1]] : [maxAbs, 0, -maxAbs]) {
      const y = yOf(value);
      ctx.strokeStyle = value === 0 ? "#bacbde" : "#e4edf8";
      ctx.setLineDash(value === 0 ? [3, 3] : []);
      ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
      ctx.fillText(`${value > 0 ? "+" : ""}${value}°`, left - 6, y);
    }
    ctx.setLineDash([]);
    if (!points.length) return;

    ctx.beginPath();
    let previous = null;
    for (const point of points) {
      const value = point.angles[axis];
      if (!Number.isFinite(value)) { previous = null; continue; }
      const x = xOf(point.time), y = yOf(value);
      if (previous === null || point.gap || Math.abs(previous - value) > 180) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      previous = value;
    }
    ctx.strokeStyle = AXIS_COLORS[axis]; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.stroke();

    for (const event of this.alerts) {
      if (event.axis !== axis || event.time < first || event.time > end || !Number.isFinite(event.value)) continue;
      const mx = xOf(event.time), my = Math.min(bottom - 5, Math.max(top + 5, yOf(event.value)));
      const nod = isNod(event.key);
      ctx.fillStyle = nod ? "#633da4" : event.key.startsWith("drive-") ? "#16538f" : event.level === 2 ? "#b32032" : "#8c5500";
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(mx, my - 5);
      ctx.lineTo(mx + 5, my + (nod ? 0 : 4));
      if (nod) ctx.lineTo(mx, my + 5);
      ctx.lineTo(mx - 5, my + (nod ? 0 : 4)); ctx.closePath(); ctx.fill(); ctx.stroke();
    }
    const x = xOf(this.history[this.index]?.sessionSeconds ?? first);
    ctx.strokeStyle = this.live ? "#8bb4dd" : "#c7a35f"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    if (Number.isFinite(selectedValue)) {
      ctx.fillStyle = "#fff";
      ctx.strokeStyle = AXIS_COLORS[axis];
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, yOf(selectedValue), 2.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
}
