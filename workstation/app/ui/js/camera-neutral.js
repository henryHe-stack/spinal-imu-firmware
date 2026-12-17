import { assessSidePose, NeutralHold, NEUTRAL_DEFAULTS } from "./neutral-pose.js";

export class CameraNeutralGuide {
  constructor({ getImu, capture, beforeStart = () => "", onBusy = () => {} }) {
    Object.assign(this, { getImu, capture, beforeStart, onBusy });
    this.root = document.querySelector("#cameraNeutral");
    this.video = this.root.querySelector("video");
    this.canvas = this.root.querySelector("canvas");
    this.status = this.root.querySelector("[data-camera-status]");
    this.progress = this.root.querySelector("progress");
    this.startButton = this.root.querySelector("[data-camera-start]");
    this.stopButton = this.root.querySelector("[data-camera-stop]");
    this.select = this.root.querySelector("[data-camera-select]");
    this.voice = this.root.querySelector("[data-camera-voice]");
    this.fields = [...this.root.querySelectorAll("input[type=number], select")];
    this.root.querySelector("[data-camera-pitch]").value = NEUTRAL_DEFAULTS.targetPitch;
    this.root.querySelector("[data-camera-tolerance]").value = NEUTRAL_DEFAULTS.pitchTolerance;
    this.root.querySelector("[data-camera-target-offset]").value = NEUTRAL_DEFAULTS.targetOffset;
    this.root.querySelector("[data-camera-offset]").value = NEUTRAL_DEFAULTS.offsetTolerance;
    this.generation = 0;
    this.startButton.addEventListener("click", () => void this.start());
    this.stopButton.addEventListener("click", () => this.stop("已取消摄像头校准，可重新开始"));
    this.voice.addEventListener("change", () => { if (!this.voice.checked) window.speechSynthesis?.cancel(); });
    window.addEventListener("pagehide", () => this.stop());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this.active) this.stop("页面已离开前台，请重新开始校准");
    });
  }

  say(message, { key = message, force = false } = {}) {
    const now = performance.now();
    if (!this.voice.checked || !window.speechSynthesis || !window.SpeechSynthesisUtterance ||
        (!force && (key === this.lastSpeechKey || now - (this.lastSpeechAt ?? -Infinity) < 4500))) return false;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = "zh-CN"; utterance.rate = 0.95;
    const voices = window.speechSynthesis.getVoices();
    utterance.voice = voices.find((voice) => /^zh[-_]/i.test(voice.lang)) ?? null;
    window.speechSynthesis.speak(utterance); this.lastSpeechAt = now; this.lastSpeechKey = key;
    return true;
  }

  async start() {
    const blocked = this.beforeStart();
    if (blocked) { this.status.textContent = blocked; return; }
    this.stop();
    const config = { ...NEUTRAL_DEFAULTS,
      targetPitch: Number(this.root.querySelector("[data-camera-pitch]").value),
      pitchTolerance: Number(this.root.querySelector("[data-camera-tolerance]").value),
      targetOffset: Number(this.root.querySelector("[data-camera-target-offset]").value),
      offsetTolerance: Number(this.root.querySelector("[data-camera-offset]").value),
    };
    if (!Number.isFinite(config.targetPitch) || Math.abs(config.targetPitch) > 60 ||
        !(config.pitchTolerance >= 2 && config.pitchTolerance <= 20) ||
        !Number.isFinite(config.targetOffset) || Math.abs(config.targetOffset) > 1 ||
        !(config.offsetTolerance >= 0.03 && config.offsetTolerance <= 0.5)) {
      this.status.textContent = "请填写有效判据：目标 −60～60°，角度容差 2～20°，前后目标 −1～1，前后容差 0.03～0.50"; return;
    }
    this.active = true; this.onBusy(true); this.startButton.disabled = true; this.stopButton.disabled = false;
    this.fields.forEach((field) => { field.disabled = true; });
    this.root.dataset.state = "guiding";
    this.status.textContent = "正在开启摄像头并加载本地姿态模型…";
    this.hold = new NeutralHold(config); this.config = config;
    this.announcedHold = false;
    const generation = this.generation;
    let acquired, detector;
    let loadingModel = false;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("请使用本机 Chrome/Edge 或工作站，并允许摄像头权限");
      acquired = await navigator.mediaDevices.getUserMedia({ audio: false, video: {
        ...(this.select.value ? { deviceId: { exact: this.select.value } } : {}),
        width: { ideal: 960 }, height: { ideal: 720 },
      } });
      if (generation !== this.generation) { acquired.getTracks().forEach((track) => track.stop()); return; }
      this.stream = acquired; this.video.srcObject = acquired;
      acquired.getVideoTracks()[0].addEventListener("ended", () => {
        if (this.active) this.stop("摄像头已断开，请重新开始校准");
      });
      await this.video.play();
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (generation !== this.generation) return;
      const current = acquired.getVideoTracks()[0].getSettings().deviceId;
      this.select.replaceChildren(...devices.filter((device) => device.kind === "videoinput").map((device, index) => {
        const option = document.createElement("option"); option.value = device.deviceId;
        option.textContent = device.label || `摄像头 ${index + 1}`; return option;
      }));
      this.select.value = current;
      loadingModel = true;
      const { PoseLandmarker, FilesetResolver } = await import("../vendor/tasks-vision/vision_bundle.mjs");
      const fileset = await FilesetResolver.forVisionTasks(new URL("../vendor/tasks-vision/wasm", import.meta.url).href);
      if (generation !== this.generation) return;
      detector = await PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: new URL("../vendor/models/pose_landmarker_lite.task", import.meta.url).href, delegate: "CPU" },
        runningMode: "VIDEO", numPoses: 2, minPoseDetectionConfidence: 0.65,
        minPosePresenceConfidence: 0.65, minTrackingConfidence: 0.65,
      });
      if (generation !== this.generation) { detector.close(); return; }
      this.detector = detector; this.lastVideoTime = -1; this.lastVideoAt = performance.now();
      this.say("请贴好三个传感器，侧身坐向摄像头，目视前方");
      this.timer = window.setInterval(() => this.tick(generation), 100);
    } catch (error) {
      if (generation !== this.generation) return;
      const messages = { NotAllowedError: "摄像头权限未允许，请在浏览器或 Windows 隐私设置中允许后重试",
        NotFoundError: "未找到摄像头，请连接摄像头后重试", NotReadableError: "摄像头被占用，请关闭占用它的程序后重试" };
      this.stop(messages[error.name] || (loadingModel
        ? `姿态识别模块加载失败，请重新打开新版上位机；网页版请重新双击“打开网页版上位机.cmd”。详情：${error.message}`
        : `摄像头启动失败：${error.message}`));
    }
  }

  tick(generation) {
    if (!this.active || generation !== this.generation) return;
    try {
      const now = performance.now();
      if (this.video.readyState < 2 || this.video.currentTime === this.lastVideoTime) {
        if (now - this.lastVideoAt > NEUTRAL_DEFAULTS.maxGapMs) {
          this.hold.reset(); this.progress.value = 0;
          this.status.textContent = "摄像头画面暂停，请检查摄像头";
          if (this.pending) this.stop("归零时摄像头画面中断，请重新开始校准");
        }
        return;
      }
      this.lastVideoTime = this.video.currentTime; this.lastVideoAt = now;
      // Read IMU data at video acquisition time. Synchronous WASM inference can
      // block serial callbacks; its runtime is not a sensor freshness failure.
      const imu = this.getImu();
      const result = this.detector.detectForVideo(this.video, now);
      const pose = assessSidePose(result.landmarks, this.video.videoWidth, this.video.videoHeight, this.config);
      this.draw(pose);
      const held = this.hold.update(pose, imu, now);
      this.progress.value = held.progress;
      this.status.textContent = this.pending ? "正在确认正式测量零位，请继续保持不动…" : held.message;
      this.root.dataset.calibrationPhase = this.pending ? "committing" : held.phase;
      if (!this.pending) {
        if (held.phase === "holding" && !this.announcedHold)
          this.announcedHold = this.say("位置合适，请保持不动三秒", { key: "holding", force: true });
        else if (held.phase !== "holding" && held.phase !== "ready")
          this.say(held.message, { key: held.phase === "pose" ? pose.code : held.phase });
      }
      if (this.pending && !held.ready) { this.stop("归零时姿态或 IMU 数据变化，请重新开始校准"); return; }
      if (held.ready && !this.pending) void this.confirm(imu.snapshot, generation);
    } catch (error) { this.stop(`姿态识别失败：${error.message}。请重新开始`); }
  }

  async confirm(snapshot, generation) {
    this.pending = new AbortController();
    this.root.dataset.calibrationPhase = "committing";
    this.status.textContent = "稳定确认完成，正在自动设置 IMU 中立位，请继续保持不动…";
    try {
      await this.capture(snapshot, this.pending.signal);
      if (generation !== this.generation) return;
      this.stop("校准完成，已将此时的三个 IMU 设为中立位，可以开始前屈／后仰、侧倾和旋转测量");
      this.root.dataset.state = "complete"; this.progress.value = 1;
      this.root.dataset.calibrationPhase = "complete";
      this.say("校准完成，已将三个 IMU 设为中立位，可以开始测量", { key: "complete", force: true });
    } catch (error) {
      if (generation === this.generation) this.stop(`中立位未设定：${error.message}。请重新开始`);
    }
  }

  draw(pose) {
    this.canvas.width = this.video.videoWidth; this.canvas.height = this.video.videoHeight;
    const ctx = this.canvas.getContext("2d");
    if (!pose.points) { this.root.querySelector("[data-camera-metrics]").textContent = "等待有效侧坐姿态"; return; }
    const { ear, eye, shoulder, nose } = pose.points;
    ctx.strokeStyle = pose.ok ? "#43e4ab" : "#ffcc73"; ctx.fillStyle = ctx.strokeStyle; ctx.lineWidth = 4;
    for (const [a, b] of [[ear, eye], [ear, shoulder], [eye, nose]]) {
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    ctx.setLineDash([8, 8]); ctx.beginPath(); ctx.moveTo(shoulder.x, shoulder.y);
    ctx.lineTo(shoulder.x, Math.max(0, ear.y - 40)); ctx.stroke();
    for (const point of [ear, eye, shoulder, nose]) { ctx.beginPath(); ctx.arc(point.x, point.y, 6, 0, 2 * Math.PI); ctx.fill(); }
    const { pitch, offset } = pose.metrics;
    this.root.querySelector("[data-camera-metrics]").textContent =
      `头部图像倾角 ${pitch.toFixed(1)}°（目标 ${this.config.targetPitch.toFixed(1)}°） · 耳肩前后偏移 ${offset.toFixed(3)}（目标 ${this.config.targetOffset.toFixed(3)}）`;
  }

  invalidate(message = "数据源或安装设置已变化，请重新确定中立位") {
    if (this.active || this.root.dataset.state === "complete") this.stop(message);
  }

  stop(message) {
    this.active = false; this.generation++; window.clearInterval(this.timer);
    this.pending?.abort(); this.pending = null;
    this.stream?.getTracks().forEach((track) => track.stop()); this.stream = null;
    this.video.pause(); this.video.srcObject = null;
    this.detector?.close(); this.detector = null;
    window.speechSynthesis?.cancel(); this.lastSpeechAt = -Infinity; this.lastSpeechKey = null;
    this.startButton.disabled = false; this.stopButton.disabled = true;
    this.fields.forEach((field) => { field.disabled = false; }); this.onBusy(false);
    this.root.dataset.state = "idle"; this.root.dataset.calibrationPhase = "idle"; this.progress.value = 0;
    if (message) this.status.textContent = message;
  }
}
