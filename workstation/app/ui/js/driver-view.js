import { DRIVER_RULES, DriverMonitor } from "./driver-monitor.js";

const contextReady = "停车、坐在驾驶座并看正前方，然后点「设置前方参考」。";
const activeMessage = "正在监测头颈动作 · 未检测到本模式的提醒条件";
const caution = {
  "drive-nod": "检测到连续点头。若有困意，请在安全地点停车休息。",
  "drive-left": "持续向左转头，请注意前方路况。",
  "drive-right": "持续向右转头，请注意前方路况。",
  "drive-down": "持续低头，请注意前方路况。",
  "drive-tilt-left": "持续左侧屈，请在安全时调整坐姿。",
  "drive-tilt-right": "持续右侧屈，请在安全时调整坐姿。",
  "drive-repeat": "短时间反复低头，请注意前方路况。",
  "drive-combined": "持续低头并转头，请注意前方路况。",
  "drive-dip": "检测到反复垂头。若有困意，请在安全地点停车休息。",
};

export class DriverView {
  constructor(root, { canCapture, emit, notify, setHealth }) {
    Object.assign(this, { root, canCapture, emit, notify, setHealth });
    this.detector = new DriverMonitor();
    this.generation = 0;
    this.toggle = root.querySelector("#driverEnabled");
    this.sound = root.querySelector("#driverSound");
    this.capture = root.querySelector("#driverReference");
    this.status = root.querySelector("#driverStatus");
    this.voice = root.querySelector("#driverVoice");
    this.summary = root.querySelector("#driverSummary");
    this.counts = new Map();
    this.lastSound = new Map();
    this.toggle.addEventListener("change", () => {
      this.reset(this.toggle.checked ? contextReady : "驾驶辅助未开启");
      this.capture.disabled = !this.toggle.checked;
      if (this.enabled && this.sound.checked) void this.prepareSound();
    });
    this.sound.addEventListener("change", () => { if (this.sound.checked) void this.prepareSound(); });
    this.voice.addEventListener("change", () => {
      if (!this.voice.checked && this.utterance) {
        this.utterance = null; window.speechSynthesis?.cancel();
      } else if (this.voice.checked && (!window.speechSynthesis || !window.SpeechSynthesisUtterance)) {
        this.voice.checked = false;
        this.notify("当前环境不支持中文语音，可改用驾驶提示音。");
      }
    });
    this.capture.addEventListener("click", () => {
      const reason = this.canCapture();
      if (reason) { this.notify(reason); if (!this.tracking) this.render(reason); return; }
      this.startReference();
      if (this.sound.checked) void this.prepareSound();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.deadline && !this.simulated)
        this.reset("前方参考采集中断。请停车后在前台重试。");
      if (!document.hidden) this.expire(performance.now());
    });
  }

  get enabled() { return this.toggle.checked || this.simulated; }
  get tracking() { return !!(this.enabled && this.ready && this.wall !== null); }
  get monitoring() { return !!(this.enabled && (this.worker || this.simulated && (this.deadline || this.ready))); }

  render(message, level = 0) {
    const text = this.simulated ? `模拟测试 · ${message}` : message;
    if (this.status.textContent !== text) this.status.textContent = text;
    this.root.dataset.level = level;
  }

  reset(message = contextReady) {
    const hadSession = this.worker || this.ready || this.deadline;
    this.worker?.terminate(); this.worker = null; this.generation++;
    this.detector.reset(); this.wall = null; this.token = null; this.deadline = null; this.ready = false;
    this.lastSound.clear(); this.lastPlayed = null;
    if (this.utterance) { window.speechSynthesis?.cancel(); this.utterance = null; }
    this.lastTimeUs = null;
    this.render(this.enabled ? message : "驾驶辅助未开启");
    if (hadSession && !this.simulated) this.setHealth("驾驶检测已结束，等待实时姿态");
  }

  startDemo() {
    this.simulated = true; this.toggle.disabled = true; this.capture.disabled = true;
    this.startReference();
  }
  clearSummary() { this.counts.clear(); this.summary.textContent = ""; }

  endDemo() {
    if (!this.simulated) return;
    this.simulated = false;
    this.toggle.disabled = false; this.capture.disabled = !this.toggle.checked;
    this.reset("模拟已结束。停车后可为真实串口设置前方参考。");
    if (!this.enabled) this.render("模拟已结束 · 可在曲线上查看驾驶提醒标记");
  }

  startReference() {
    this.reset();
    this.clearSummary();
    if (this.simulated) this.detector.startReference();
    else {
      try {
        const worker = new Worker(new URL("./driver-worker.js", import.meta.url), { type: "module" });
        this.worker = worker;
        worker.onmessage = ({ data }) => {
          if (this.worker !== worker || data.generation !== this.generation) return;
          if (performance.now() - data.sent > DRIVER_RULES.maxGapMs) {
            this.noData("驾驶提醒处理延迟，已暂停"); return;
          }
          this.present(data.timestampUs, data.result);
        };
        worker.onerror = () => {
          if (this.worker === worker) this.reset("驾驶检测线程不可用，请停车后重新启动工作站。");
        };
        worker.postMessage({ command: "start" });
      } catch { this.reset("无法启动驾驶检测，请检查工作站或浏览器。"); return; }
    }
    this.deadline = performance.now() + 10_000;
    this.setHealth("等待驾驶前方参考");
    this.render("正在设置前方参考，请面向正前方保持稳定 2 秒。");
  }

  noData(message = "实时姿态中断，驾驶提醒暂停") {
    if (!this.monitoring) return;
    if (this.wall !== null) {
      this.generation++;
      this.worker?.postMessage({ command: "gap" });
    }
    if (this.simulated) this.detector.breakStream();
    this.wall = null; this.render(message); this.setHealth(message);
  }

  expire(now) {
    if (!this.enabled) return;
    if (this.deadline !== null && now > this.deadline) this.reset("前方参考未完成。请确认已有 IMU 零位，再停车重试。");
    else if (this.wall !== null && now - this.wall > DRIVER_RULES.maxGapMs) this.noData();
  }

  feed(timestampUs, angles, token, gap = false) {
    if (!this.monitoring) return;
    if (!token || !Number.isFinite(timestampUs) || !angles.every(Number.isFinite)) {
      this.noData("等待已归零且有效的三节点实时姿态"); return;
    }
    if (this.token && this.token !== token) return this.reset("IMU 参考已变化，请停车后重新设置前方参考。");
    else if (this.lastTimeUs !== null && timestampUs < this.lastTimeUs)
      return this.reset("采集时钟已重置，请停车后重新设置前方参考。");
    this.token = token;
    if (timestampUs === this.lastTimeUs) return;
    this.lastTimeUs = timestampUs;
    const wall = performance.now();
    gap ||= this.wall !== null && wall - this.wall > DRIVER_RULES.maxGapMs;
    if (gap) this.generation++;
    this.wall = wall;
    if (this.worker) {
      this.worker.postMessage({ generation: this.generation, timestampUs, angles, gap, sent: wall });
      return;
    }
    this.present(timestampUs, this.detector.update(timestampUs / 1000, angles, gap));
  }

  present(timestampUs, result) {
    if (!result) return;
    if (result.phase === "calibrating") {
      this.render(`正在设置前方参考 · 保持面向正前方（${Math.floor(result.progress * 100)}%）`);
    } else if (result.phase === "tracking") {
      this.deadline = null; this.ready = true;
      const health = result.health.map(item => item.label + (item.tier === 2 ? "（二级）" : "（一级）"));
      this.setHealth(health.join("；") || "颈部姿态监测中", health.length ? 1 : 0);
      const active = result.active[0];
      this.render(active ? caution[active.key] : activeMessage, active?.level ?? 0);
      for (const event of result.events) {
        this.emit(timestampUs, event, this.simulated);
        this.counts.set(event.label, (this.counts.get(event.label) ?? 0) + 1);
      }
      if (result.events.length) {
        this.summary.textContent = (this.simulated ? "模拟记录：" : "本次记录：") +
          [...this.counts].map(([label,count]) => label + " " + count + " 次").join(" · ");
        this.play(result.events, active);
      }
    }
  }

  async prepareSound() {
    try {
      this.audio ??= new AudioContext();
      await this.audio.resume();
    } catch {
      this.sound.checked = false;
      this.notify("当前环境无法播放驾驶提示音，文字提醒仍可用。");
    }
  }

  play(events, active) {
    const event = events.filter(e => e.level > 1).sort((a,b) => b.level - a.level)[0];
    if (!event || event.level < (active?.level ?? 0) || !this.voice.checked && !this.sound.checked) return;
    const group = ["drive-nod", "drive-dip"].includes(event.key) ? "nod" :
      ["drive-left", "drive-right"].includes(event.key) ? "turn" : event.key;
    const now = performance.now();
    const previous = this.lastSound.get(group);
    if (previous && now - previous.time < 20000 && previous.level >= event.level) return;
    if (this.lastPlayed && now - this.lastPlayed.time < 2000 && this.lastPlayed.level >= event.level) return;
    this.lastPlayed = { time: now, level: event.level };
    this.lastSound.set(group, this.lastPlayed);
    if (this.voice.checked && window.speechSynthesis && window.SpeechSynthesisUtterance) {
      if (this.utterance) window.speechSynthesis.cancel();
      const line = new SpeechSynthesisUtterance(group === "nod" ? "如有困意，请在安全地点停车休息" :
        group.startsWith("drive-tilt") ? "请在安全时调整坐姿" : "请注意前方路况");
      line.lang = "zh-CN"; this.utterance = line;
      line.onerror = () => { if (this.utterance === line) this.notify("驾驶语音不可用，请在停车时检查系统语音设置。"); };
      window.speechSynthesis.speak(line);
    }
    if (!this.sound.checked || this.audio?.state !== "running") return;
    const notes = event.level >= 3 ? [660, 820, 660] : [580, 740];
    for (const [i, frequency] of notes.entries()) {
      const tone = this.audio.createOscillator(), volume = this.audio.createGain();
      const start = this.audio.currentTime + i * 0.18;
      tone.frequency.value = frequency;
      volume.gain.setValueAtTime(0, start);
      volume.gain.linearRampToValueAtTime(0.13, start + 0.02);
      volume.gain.linearRampToValueAtTime(0, start + 0.14);
      tone.connect(volume).connect(this.audio.destination);
      tone.start(start); tone.stop(start + 0.16);
    }
  }
}
