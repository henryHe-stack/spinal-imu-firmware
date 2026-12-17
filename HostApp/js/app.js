import { attachMeasurement, DesktopSerialSource, desktopHost, requestCameraZero } from "./desktop.js";
import { CameraNeutralGuide } from "./camera-neutral.js";
import { DemoSource } from "./demo.js";
import { DriverView } from "./driver-view.js";
import { cameraNeutral, DrivingMonitor } from "./driving-posture.js";
import { ALERT_SETTINGS, PostureAlerts } from "./posture-alerts.js";
import {
  DEFAULT_MOUNTING,
  MOUNTING_PRESETS,
  eulerDegreesToQuaternion,
  nodeDisplayPose,
} from "./math.js";
import { ANGLE_VERSION, bodyAngles, qualityFlags, captureSegmentReference, parseRegistration, segmentPose } from "./neck-relative.js";
import { NODE_IDS, parseTelemetryLine, validateCompleteFrame } from "./protocol.js";
import { SerialSource } from "./serial.js";
import { frameSignals, PAIRS } from "./signals.js";
import { PoseTimeline } from "./timeline.js";
import { SignalCurves } from "./curves.js";
import { bindViewControls, ImuView, SpineView, startRendering } from "./visualization.js";
import { bindWorkspaceWindows } from "./workspace.js";

const MOUNTING_STORAGE_KEY = "spinal-imu-mounting-v1";
const $ = (selector, root = document) => root.querySelector(selector);
const elements = {
  baudRate: $("#baudRate"), connect: $("#connectButton"),
  neutral: $("#neutralButton"), export: $("#exportButton"),
  lamp: $("#connectionLamp"), connection: $("#connectionText"), sampleRate: $("#sampleRate"), frameCount: $("#frameCount"), lostCount: $("#lostCount"),
  timestamp: $("#latestTimestamp"), modelState: $("#modelState"), syncSpan: $("#syncSpan"), parseErrors: $("#parseErrors"), byteCount: $("#byteCount"),
  latestLine: $("#latestLine"), protocol: $("#protocolBadge"), toast: $("#toast"),
  mountPreset: $("#mountPreset"), invertFlexion: $("#invertFlexion"), invertLateral: $("#invertLateral"), invertAxial: $("#invertAxial"),
  timelineRange: $("#timelineRange"), timelineTicks: $("#timelineTicks"), timelineCurrent: $("#timelineCurrent"),
  timelineMode: $("#timelineMode"), historyCount: $("#historyCount"), playback: $("#playbackButton"), live: $("#liveButton"),
  timelineHostTime: $("#timelineHostTime"), previousFrame: $("#previousFrame"), nextFrame: $("#nextFrame"), playbackSpeed: $("#playbackSpeed"),
  timelineFlexion: $("#timelineFlexion"), timelineLateral: $("#timelineLateral"), timelineAxial: $("#timelineAxial"),
};

function loadMounting() {
  try {
    const raw = window.localStorage.getItem(MOUNTING_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MOUNTING };
    const parsed = JSON.parse(raw);
    return {
      preset: parsed.preset in MOUNTING_PRESETS ? parsed.preset : DEFAULT_MOUNTING.preset,
      invertFlexion: Boolean(parsed.invertFlexion),
      invertLateral: Boolean(parsed.invertLateral),
      invertAxial: Boolean(parsed.invertAxial),
    };
  } catch {
    return { ...DEFAULT_MOUNTING };
  }
}

function saveMounting(mounting) {
  try {
    window.localStorage.setItem(MOUNTING_STORAGE_KEY, JSON.stringify(mounting));
  } catch {
    // Ignore storage failures in restricted WebView/private contexts.
  }
}

const cards = Object.fromEntries(NODE_IDS.map((node) => [node, $(`.imu-card[data-node="${node}"]`)]));
const imuViews = Object.fromEntries(NODE_IDS.map((node) => [node, new ImuView($(`#imuCanvas${node}`), node)]));
const spineView = new SpineView($("#spineCanvas"));
const views = { spine: spineView, ...imuViews };
bindViewControls(views);
startRendering(Object.values(views));

const state = {
  mode: "idle", latest: {}, nodeSequences: {}, neutral: {}, mounting: loadMounting(),
  frameCount: 0, lostCount: 0, parseErrors: 0, bytes: 0,
  lastSequence: null, lastHistorySequence: null, framesThisWindow: 0, rateWindowAt: performance.now(), rows: [], dataGap: false,
};
const pendingCommands = new Map();
const segmentRows = new Map([...document.querySelectorAll("[data-segment]")].map((row) => [row.dataset.segment, [...row.querySelectorAll("td")]]));
let registration = null, segmentReference = null, sourceEpoch = 0;
let reviewNeutral = null, lastCompleteAt = null, lastPostureKey = "";
let cameraGuide = null;
let cameraBusy = false, alertAt = null, audio = null;
const nativeBySequence = new Map(), pendingNative = new Map();
const detector = new PostureAlerts();
const comparison = new DrivingMonitor();
const comparisonFields = { main: $("#driveMain"), c4: $("#driveC4"), phase: $("#drivePhase") };
let liveComparison = null;
const alertText = $("#postureStatus"), alertSound = $("#postureSound");
const alertTitle = $(".posture-title"), placementConfirmed = $("#c7PlacementConfirmed");
const driver = new DriverView($("#driverAssist"), {
  canCapture() {
    if (state.mode !== "serial" && !(state.mode === "measure" && state.measureKind === "SERIAL"))
      return "请连接三个真实 IMU；或选择「驾驶」模拟脚本。";
    if (!placementConfirmed.checked) return "请先在「贴装与归零」确认 C7 贴装。";
    if (cameraBusy || !timeline.live) return "请完成归零并回到实时界面，再设置前方参考。";
    if (state.mode === "serial" && !registration) return "请先在「分段角度」载入三节点配准文件，再归零。";
    if (state.mode === "serial" && (!segmentReference?.live || !comparison.reference))
      return "请先用有效的三节点实时姿态归零。";
    return "";
  },
  emit(timestampUs, event, simulated) {
    timeline.addAlert(timestampUs, sourceEpoch, event);
    if (desktopHost && !simulated && state.mode === "measure" && state.measureKind === "SERIAL")
      desktopHost.postMessage(`drive-note|${event.key}|${Math.round(timestampUs)}`);
  },
  setHealth: (message, level = 0) => alertStatus(message, level, true),
  notify: showToast,
});
const soundTimes = new Map();
const physicalOrDemo = () => state.mode === "serial" || state.mode === "demo";
const BODY_MOUNTING = { ...DEFAULT_MOUNTING, preset: "body-s06" };
const displayMounting = (sample) => sample.phase ? BODY_MOUNTING : sample.simulated ? DEFAULT_MOUNTING : state.mounting;
const displayRegistration = (sample) => sample.simulated ? null : registration;
const segmentMounting = (snapshot) => snapshot.phase || displayRegistration(snapshot) ? null : displayMounting(snapshot);
const displayNeutral = () => !timeline.live && reviewNeutral ? reviewNeutral.nodes : state.neutral;
const displayReference = (snapshot) => {
  const reference = !timeline.live && reviewNeutral ? reviewNeutral.segments : segmentReference;
  return reference?.snapshot.sourceEpoch === snapshot.sourceEpoch ? reference.pairs : null;
};

function showComparison(result, phase = "") {
  comparisonFields.phase.textContent = phase;
  for (const key of ["main", "c4"]) {
    const rule = result?.[key], output = comparisonFields[key];
    output.dataset.level = rule?.rank ?? 0;
    output.textContent = rule?.direction
      ? `${rule.state} · ${rule.direction} ${rule.angle.toFixed(1)}° · ${rule.seconds.toFixed(1)} 秒`
      : rule?.state ?? result?.status ?? "等待数据";
  }
}

function setComparison(result, phase = "") {
  liveComparison = { result, phase };
  if (timeline.live) showComparison(result, phase);
}

function advanceComparison(snapshot) {
  if (state.mode === "measure") {
    snapshot.driving = { status: state.measureKind === "REPLAY" ? "历史回放" : "D0 正式解算见顶部状态" };
    return;
  }
  if (lastCompleteAt !== null && state.lastFrameAt - lastCompleteAt > 500) comparison.breakContinuity();
  lastCompleteAt = state.lastFrameAt;
  snapshot.driving = registration || snapshot.simulated
    ? comparison.step(snapshot, displayRegistration(snapshot), segmentMounting(snapshot))
    : { status: "载入三节点配准后归零" };
  if (snapshot.driving.status === "个人中立位已建立") applyNeutral(comparison.reference.averaged, { alreadyCaptured: true });
  setComparison(snapshot.driving, snapshot.phase);
}

function alertStatus(message, level = 0, health = false) {
  if (state.mode === "demo") message = `模拟测试 · ${message}`;
  if (alertText.textContent !== message) alertText.textContent = message;
  const title = health ? "颈部姿态" : level === 2 ? /重档|二级/.test(message) ? "二级姿态预警" :
    message.includes("重复点头") ? "重复点头警报" : "姿态警报" : level === 1 ? "一级姿态预警" : "姿态提醒";
  if (alertTitle.textContent !== title) alertTitle.textContent = title;
  alertText.closest(".posture-alert").dataset.level = level;
}

function resetAlerts(message = "等待有效实时三节点并归零") {
  detector.reset(); alertAt = null; lastPostureKey = "";
  if (state.mode !== "measure") alertStatus(message);
}

alertSound.addEventListener("change", async () => {
  if (!alertSound.checked) return;
  try {
    audio ??= new AudioContext();
    await audio.resume();
  } catch {
    alertSound.checked = false;
    showToast("此环境无法播放提示音，文字提醒仍可用");
  }
});

function alertSounds(events) {
  if (driver.monitoring) return;
  if (!alertSound.checked || audio?.state !== "running") return;
  const now = performance.now();
  const due = events.filter(({ key, level }) => now - (soundTimes.get(`${key}:${level}`) ?? -Infinity) >= ALERT_SETTINGS.soundCooldownMs);
  if (!due.length) return;
  for (const { key, level } of due) soundTimes.set(`${key}:${level}`, now);
  const tone = audio.createOscillator(), volume = audio.createGain();
  tone.frequency.value = due.some(e => e.level === 2) ? 780 : 540;
  volume.gain.value = 0.14;
  tone.connect(volume).connect(audio.destination);
  tone.start(); tone.stop(audio.currentTime + 0.22);
}

function checkAlerts(snapshot) {
  if (!physicalOrDemo()) return;
  if (cameraBusy) { resetAlerts("正在确定中立位，提醒暂停"); return; }
  if (snapshot.driving?.status === "数据不足") {
    resetAlerts("节点状态不足，预警暂停");
    driver.noData("三节点校准或时间状态不足，驾驶提醒暂停");
    return;
  }
  if (!segmentReference?.live || segmentReference.snapshot.sourceEpoch !== snapshot.sourceEpoch) {
    resetAlerts("请先在实时画面中设置中立位");
    driver.noData("等待有效三节点并归零");
    return;
  }
  if (!snapshot.simulated && !registration) {
    resetAlerts("未配准，仅预览角度，常规预警需载入配准");
    alertAt = performance.now();
    if (driver.monitoring) driver.noData("先载入配准并归零");
    return;
  }
  const { signed } = segmentPose(snapshot, displayRegistration(snapshot), segmentReference.pairs, segmentMounting(snapshot)).overall;
  const { flexion, lateral, axial } = signed ?? {};
  if (state.mode === "serial" && registration && comparison.reference || driver.simulated)
    driver.feed(snapshot.timestampUs, [flexion, lateral, axial], `preview:${snapshot.sourceEpoch}`, snapshot.dataGap);
  else if (driver.monitoring) driver.noData("等待已配准且完成归零的三节点数据");
  if (driver.monitoring) {
    alertAt = null; lastPostureKey = ""; detector.reset();
    return;
  }
  if (!Number.isFinite(flexion) || !Number.isFinite(lateral) || !Number.isFinite(snapshot.timestampUs)) {
    resetAlerts("三节点角度不可用，提醒暂停"); return;
  }
  const result = detector.update({ t: snapshot.timestampUs / 1000, flexion, lateral },
    snapshot.dataGap || alertAt !== null && performance.now() - alertAt > ALERT_SETTINGS.maxGapMs);
  if (!result) return;
  alertAt = performance.now();
  const rule = snapshot.driving?.main;
  const level = rule?.rank >= 2 ? rule.rank - 1 : 0;
  const key = level ? ({ 前屈: "forward", 左侧屈: "left", 右侧屈: "right" })[rule.direction] : "";
  const messages = level ? [`${rule.state} · ${rule.direction}`] : [];
  const events = result.events.filter((event) => event.key === "nod");
  if (key && `${key}:${level}` !== lastPostureKey)
    events.push({ key, level, axis: key === "forward" ? 0 : 1, value: key === "forward" ? flexion : lateral });
  lastPostureKey = key ? `${key}:${level}` : "";
  const nodAlarm = result.nods >= ALERT_SETTINGS.nodCount;
  if (nodAlarm) messages.push("短时间重复点头");
  alertStatus(messages.join("；") || (registration || snapshot.simulated ? "实时监测中" : "常规预警需载入配准"), Math.max(nodAlarm ? 2 : 0, level));
  for (const event of events) timeline.addAlert(snapshot.timestampUs, snapshot.sourceEpoch, event);
  alertSounds(events);
}

elements.mountPreset.value = state.mounting.preset;
elements.invertFlexion.checked = state.mounting.invertFlexion;
elements.invertLateral.checked = state.mounting.invertLateral;
elements.invertAxial.checked = state.mounting.invertAxial;

function beginSource() {
  driver.clearSummary();
  comparison.reset(); reviewNeutral = null; lastCompleteAt = null;
  setComparison(null);
  driver.reset("数据源已切换，请停车后重新设置前方参考。");
  resetAlerts();
  soundTimes.clear();
  nativeBySequence.clear(); pendingNative.clear();
  cameraGuide?.invalidate();
  // A newly connected device may reuse a sequence seen in an older session.
  // Never assemble its partial frame using previous devices' node samples.
  state.latest = {}; state.nodeSequences = {};
  state.lastSequence = null; state.lastHistorySequence = null; state.dataGap = true;
  state.lastFrameAt = null; state.neutral = {};
  sourceEpoch += 1;
  segmentReference = null;
  curves.invalidate();
  renderSegments(null);
}

const timeline = new PoseTimeline({
  range: elements.timelineRange, ticks: elements.timelineTicks, canvases: [...document.querySelectorAll("[data-timeline-axis]")],
  notices: $("#timelineAlerts"),
  current: elements.timelineCurrent, mode: elements.timelineMode, count: elements.historyCount,
  playButton: elements.playback, liveButton: elements.live, onSelect: renderSnapshot,
  hostTime: elements.timelineHostTime, previousButton: elements.previousFrame, nextButton: elements.nextFrame, speed: elements.playbackSpeed,
  readouts: [elements.timelineFlexion, elements.timelineLateral, elements.timelineAxial],
  isCurrentSnapshot,
});
const curves = new SignalCurves({ timeline, getSignals: (snapshot) =>
  snapshot.resultOnly ? {
    nodes: Object.fromEntries(NODE_IDS.map(node => [node, {}])), segments: {},
    relative: { C0C7: { flexion: snapshot.nativeAngles[0], lateral: snapshot.nativeAngles[1], axial: snapshot.nativeAngles[2] } },
  } : frameSignals(snapshot, displayNeutral(), displayMounting(snapshot), {
    registration: displayRegistration(snapshot),
    segments: segmentPose(snapshot, displayRegistration(snapshot), displayReference(snapshot), segmentMounting(snapshot)),
  }) });
timeline.anglesFor = (snapshot) => {
  if (snapshot.nativeAngles) return snapshot.nativeAngles;
  if (timeline.nativeOnly) return [null, null, null];
  const rel = curves.signals(snapshot).relative.C0C7;
  return [rel.flexion, rel.lateral, rel.axial];
};
bindWorkspaceWindows({ onChange: (name) => {
  if (name !== "setup" && cameraGuide?.active) cameraGuide.invalidate("已离开贴装与归零，摄像头校准已停止。");
  curves.setActive(name === "curves");
  // The same canvas may have moved between panels; paint after layout settles.
  requestAnimationFrame(() => timeline.draw());
} });

function showToast(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add("visible");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => elements.toast.classList.remove("visible"), 2600);
}

function setConnection(mode, label) {
  state.mode = mode;
  elements.connection.textContent = label;
  elements.lamp.className = `status-lamp ${mode === "serial" || mode === "measure" ? "status-live" : mode === "error" ? "status-error" : "status-idle"}`;
  elements.connect.querySelector("span:last-child").textContent = mode === "measure" ? "停止采集 / 回放" : mode === "serial" ? "断开串口" : "连接串口";
  $("#demoButton").disabled = mode === "serial" || mode === "measure";
  $("#demoMode").disabled = mode === "demo" || mode === "serial" || mode === "measure";
  $("#demoButton").textContent = mode === "demo" ? "停止模拟" : "运行模拟数据";
  if (mode === "demo-review") resetAlerts("模拟已结束 · 可查看曲线上的报警标记");
  else if (!physicalOrDemo() && mode !== "measure") resetAlerts("等待连接真实串口并归零");
  if (mode === "idle" || mode === "error") driver.reset("数据源已停止，请重新连接并设置前方参考。");
  if (["idle", "error", "demo-review"].includes(mode)) {
    comparison.reset(); lastCompleteAt = null;
    setComparison({status: "等待连接"});
  }
}

function formatAngle(value) { return Number.isFinite(value) ? `${value >= 0 ? "+" : ""}${value.toFixed(1)}°` : "—"; }
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function adjustedSample(node, sample, neutral = displayNeutral()) {
  const pose = nodeDisplayPose(sample.q, neutral[node], displayMounting(sample));
  return { ...sample, q: pose.q, angles: pose.angles };
}

function updateCard(node, sample, immediate, displayMode) {
  const card = cards[node];
  if (sample.valid === false || !sample.q) {
    for (const field of ["flexion", "lateral", "axial", "quaternion", "calibration"]) $(`[data-field='${field}']`, card).textContent = "—";
    $(".node-state", card).textContent = "无效 / 重连中";
    $(".node-state", card).classList.remove("live");
    return null; // Freeze the last valid chip pose; never invent identity data.
  }
  const adjusted = adjustedSample(node, sample);
  const { angles } = adjusted;
  $("[data-field='flexion']", card).textContent = formatAngle(angles.flexion);
  $("[data-field='lateral']", card).textContent = formatAngle(angles.lateral);
  $("[data-field='axial']", card).textContent = formatAngle(angles.axial);
  $("[data-field='quaternion']", card).textContent = `q = [${adjusted.q.w.toFixed(3)}, ${adjusted.q.x.toFixed(3)}, ${adjusted.q.y.toFixed(3)}, ${adjusted.q.z.toFixed(3)}]`;
  $("[data-field='calibration']", card).textContent = `CAL ${Math.round(sample.calibration)}/3`;
  $(".node-state", card).textContent = displayMode;
  $(".node-state", card).classList.toggle("live", displayMode === "实时");
  imuViews[node].update(adjusted, immediate);
  return adjusted;
}

function blankRelativeAngles() {
  for (const field of document.querySelectorAll("[data-rel]")) field.textContent = "—";
  for (const { key } of PAIRS) $(`#${key.toLowerCase()}Angle`).textContent = "—";
}

function updateRelativeAngles(snapshot) {
  const { relative } = curves.signals(snapshot);
  for (const { key } of PAIRS) {
    const angles = relative[key];
    $(`#${key.toLowerCase()}Angle`).textContent = Number.isFinite(angles.total) ? `${angles.total.toFixed(1)}°` : "—";
    $(`[data-rel='${key}:flexion']`).textContent = formatAngle(angles.flexion);
    $(`[data-rel='${key}:lateral']`).textContent = formatAngle(angles.lateral);
    $(`[data-rel='${key}:axial']`).textContent = formatAngle(angles.axial);
  }
}

function setNative(target, { nativeAngles, nativeCorrected }) {
  Object.assign(target, { nativeAngles, nativeCorrected });
  if (target.exportInfo) {
    const [flexion, lateral, axial] = nativeAngles;
    const signed = nativeAngles.every(Number.isFinite) ? { flexion, lateral, axial } : null;
    Object.assign(target.exportInfo, { signed, flags: qualityFlags(target, signed) });
  }
  curves.cache.delete(target);
}

const qualityText = {
  ENDPOINT_SYS0: "C0/C7 未校准，暂缓使用", C4_SYS0: "C4 未校准，暂缓使用",
  CAL_SUBITEM: "校准子项未满", SYS_PARTIAL: "系统校准不完整", NODE_ERROR: "节点异常", NO_ANGLES: "角度不可用",
  NEW_NEAR_LOCK: "接近侧屈奇异位，提醒暂停", EXTREME_FLEX: "大幅屈伸，建议复核",
  NO_REGISTRATION: "未配准，仅预览", NO_ZERO: "未归零", D0_ZERO: "整体已归零", D0_NO_ZERO: "整体未归零",
};

function renderSegments(snapshot) {
  const reference = snapshot && displayReference(snapshot);
  const result = snapshot ? curves.signals(snapshot).segments : null;
  const ref = !timeline.live && reviewNeutral ? reviewNeutral.segments : segmentReference;
  const flags = snapshot ? qualityFlags(snapshot, result.overall.signed, reference && ref?.snapshot, !!registration) : [];
  const quality = $("#angleQuality");
  quality.textContent = "YZX · " + (!snapshot ? "等待三节点" : flags.map(flag => qualityText[flag]).join(" / ") || "已归零");
  quality.style.color = flags.some(flag => flag !== "D0_ZERO") ? "#a53712" : "";
  $("#segmentState").textContent = !result ? "等待三节点" : snapshot.nativeFrame ? "整体 D0 解算 · 其他段为预览" :
    `${snapshot.simulated ? "模拟数据" : registration ? "已加载配准" : "未配准 · 工程预览"} / ${reference ? "相对中立位" : "未归零"}`;
  for (const [key, cells] of segmentRows) {
    const pair = result?.[key];
    for (const [index, axis] of ["flexion", "lateral", "axial"].entries())
      cells[index].textContent = pair?.signed ? formatAngle(pair.signed[axis]) : "—";
    cells[3].textContent = pair ? pair.reason || "有效" : "—";
  }
}

function renderSnapshot(snapshot, immediate = false) {
  if (!snapshot) return;
  if (timeline.live && reviewNeutral) { reviewNeutral = null; curves.invalidate(); }
  const reading = timeline.live ? liveComparison : { result: snapshot.driving, phase: snapshot.phase };
  if (state.measureKind !== "SERIAL" || state.mode !== "measure") showComparison(reading?.result, reading?.phase);
  if (snapshot.resultOnly) {
    blankRelativeAngles();
    for (const [index, key] of ["flexion", "lateral", "axial"].entries())
      $(`[data-rel='C0C7:${key}']`).textContent = formatAngle(snapshot.nativeAngles[index]);
    elements.modelState.textContent = "BIN 角度结果回放 · 无三维原始帧";
    elements.timestamp.textContent = `${(snapshot.timestampUs / 1_000_000).toFixed(3)} s`;
    renderSegments(null);
    $("#angleQuality").textContent = snapshot.legacy ? "旧版结果换算至 YZX · 无原始四元数" : "YZX 模拟结果 · 无原始四元数";
    return;
  }
  if (timeline.live && !isCurrentSnapshot(snapshot)) {
    blankRelativeAngles(); renderSegments(null);
    return;
  }
  const adjusted = {};
  const displayMode = snapshot.simulated ? "模拟" : timeline.live && state.measureKind !== "REPLAY" ? "实时" : "回放";
  for (const node of NODE_IDS) adjusted[node] = updateCard(node, snapshot.samples[node], immediate, displayMode);
  if (NODE_IDS.every((node) => adjusted[node])) {
    const registrationForPose = displayRegistration(snapshot);
    if (snapshot.phase || registrationForPose) spineView.update(snapshot.samples, immediate, registrationForPose, displayNeutral());
    else spineView.update(adjusted, immediate, null, {}, true);
    updateRelativeAngles(snapshot);
  }
  renderSegments(snapshot);
  elements.modelState.textContent = displayMode === "模拟" ? "模拟数据 · 非样机实测" : displayMode === "实时" ? "驾驶员三节点实时驱动" : "历史姿态回放";
  if (snapshot.phase && timeline.live && state.mode === "demo-review")
    elements.modelState.textContent = "模拟已停止 · 保留最后姿态";
  elements.timestamp.textContent = Number.isFinite(snapshot.timestampUs) ? `${(snapshot.timestampUs / 1_000_000).toFixed(3)} s` : "—";
}

function onMountingChange() {
  comparison.reset(); reviewNeutral = null;
  driver.reset("安装朝向已修改，请停车后重新归零和设置前方参考。");
  resetAlerts("安装方向已调整，请重新设置中立位");
  cameraGuide?.invalidate();
  state.mounting = {
    preset: elements.mountPreset.value,
    invertFlexion: elements.invertFlexion.checked,
    invertLateral: elements.invertLateral.checked,
    invertAxial: elements.invertAxial.checked,
  };
  saveMounting(state.mounting);
  if (segmentReference) {
    segmentReference.live = false;
    segmentReference.pairs = captureSegmentReference(segmentReference.snapshot, displayRegistration(segmentReference.snapshot), segmentMounting(segmentReference.snapshot));
  }
  curves.invalidate();
  const current = timeline.currentSnapshot();
  if (current) renderSnapshot(current, true);
  else if (timeline.live) {
    for (const node of NODE_IDS) {
      if (state.latest[node]?.q && state.latest[node].valid !== false) updateCard(node, state.latest[node], true, "实时");
    }
  }
  timeline.draw();
}

$("#batchMount").addEventListener("click", () => {
  if (registration || state.mode === "measure") { showToast("已配准或 D0 模式使用各自的测量配置"); return; }
  elements.mountPreset.value = "back-neck";
  elements.invertFlexion.checked = elements.invertAxial.checked = true;
  elements.invertLateral.checked = false;
  onMountingChange();
  showToast("已使用本批采集方向。请检查前屈、左倾、左转是否为正，再归零。");
});

for (const control of [elements.mountPreset, elements.invertFlexion, elements.invertLateral, elements.invertAxial]) {
  control.addEventListener("change", onMountingChange);
}

function buildCompleteSnapshot(frame) {
  const allCurrent = NODE_IDS.every((node) => state.latest[node]?.q && state.latest[node].valid !== false && state.nodeSequences[node] === frame.sequence);
  if (!allCurrent || frame.sequence === state.lastHistorySequence) return null;
  state.lastHistorySequence = frame.sequence;
  const simulated = state.mode === "demo";
  const phase = frame.phase ?? "";
  const samples = Object.fromEntries(NODE_IDS.map((node) => [node, { ...structuredClone(state.latest[node]), simulated, phase }]));
  const timestampUs = Math.max(...NODE_IDS.map((node) => samples[node].timestampUs));
  return {
    sequence: frame.sequence, timestampUs, receivedAt: Date.now(), samples, vectorUnits: frame.vectorUnits,
    dataGap: state.dataGap, sourceEpoch, simulated, phase,
  };
}

function processFrame(frame, rawLine = "") {
  state.lastFrameAt = performance.now();
  if (state.lastSequence !== null && frame.sequence !== state.lastSequence) {
    const delta = (frame.sequence - state.lastSequence) >>> 0;
    if (delta < 0x80000000) state.lostCount += delta - 1;
    else {
      state.lastHistorySequence = null; state.dataGap = true; sourceEpoch += 1;
      cameraGuide?.invalidate();
      driver.reset("设备序号重新开始，请停车后重新设置前方参考。");
      comparison.reset(); reviewNeutral = null;
      state.neutral = {}; segmentReference = null; curves.invalidate();
    }
    if (delta !== 1 || state.lastHistorySequence !== state.lastSequence) state.dataGap = true;
  }
  state.lastSequence = frame.sequence;
  for (const sample of frame.samples) {
    state.latest[sample.node] = sample;
    state.nodeSequences[sample.node] = frame.sequence;
  }
  // Reception continues during historical playback, including quality gaps.
  if (frame.samples.some((sample) => sample.valid === false)) {
    state.dataGap = true;
    driver.noData("三节点数据不完整，驾驶提醒暂停");
    if (state.mode === "serial") resetAlerts("节点数据无效，提醒暂停");
    if (physicalOrDemo()) { comparison.breakContinuity(); setComparison({ status: "数据不足" }); }
  }

  const snapshot = buildCompleteSnapshot(frame);
  let stored;
  if (snapshot) {
    if (snapshot.simulated && !snapshot.phase && !timeline.history.length) {
      applyNeutral(snapshot);
      if (["driver-assist", "mirror", "repeat-down"].includes($("#demoMode").value)) driver.startDemo();
    }
    advanceComparison(snapshot);
    if (state.mode === "measure" && pendingNative.has(snapshot.sequence)) {
      Object.assign(snapshot, pendingNative.get(snapshot.sequence));
      pendingNative.delete(snapshot.sequence);
    }
    snapshot.nativeFrame = state.mode === "measure";
    stored = timeline.add(snapshot);
    if (state.mode === "measure") {
      nativeBySequence.set(snapshot.sequence, stored);
      if (nativeBySequence.size > 2048) nativeBySequence.delete(nativeBySequence.keys().next().value);
    }
    checkAlerts(snapshot); state.dataGap = false;
  }
  else if (timeline.live) {
    // A single-node bring-up stream remains visible before all three nodes
    // have produced a matching acquisition cycle for model reconstruction.
    for (const sample of frame.samples) updateCard(sample.node, sample, false, "实时");
    if (!isCurrentSnapshot(timeline.currentSnapshot())) {
      blankRelativeAngles();
      timeline.updateReadouts(null);
      curves.schedule();
    }
    renderSegments(null);
    if (frame.samples.some((sample) => sample.valid === false)) {
      elements.modelState.textContent = "节点未就绪 · 保留上次完整姿态";
      blankRelativeAngles();
    }
  }
  state.frameCount += 1;
  state.framesThisWindow += 1;
  elements.frameCount.textContent = state.frameCount.toLocaleString();
  elements.lostCount.textContent = state.lostCount.toLocaleString();
  const timestamps = frame.samples.map((sample) => sample.timestampUs);
  elements.syncSpan.textContent = validateCompleteFrame(frame) ? `${((Math.max(...timestamps) - Math.min(...timestamps)) / 1000).toFixed(2)} ms` : "等待完整帧";
  elements.protocol.textContent = `协议：${frame.protocol}`;
  if (rawLine) elements.latestLine.textContent = rawLine.length > 220 ? `${rawLine.slice(0, 220)}…` : rawLine;
  if (state.mode !== "demo") appendRows(frame, stored);
}

function appendRows(frame, snapshot) {
  const first = state.rows.length;
  const receivedAt = new Date().toISOString();
  for (const sample of frame.samples) {
    if (sample.valid === false || !sample.q) {
      state.rows.push([receivedAt, frame.sequence, sample.node, sample.timestampRawUs ?? sample.timestampUs, "", "", "", "", "", "", "", sample.calibration, sample.flags]);
      continue;
    }
    const adjusted = adjustedSample(sample.node, sample, state.neutral);
    const { q, angles } = adjusted;
    state.rows.push([receivedAt, frame.sequence, sample.node, sample.timestampRawUs ?? sample.timestampUs, q.w, q.x, q.y, q.z, angles.flexion, angles.lateral, angles.axial, sample.calibration, sample.flags]);
  }
  // Keep the reference used at acquisition, never the later playback cursor.
  const baseline = snapshot && segmentReference?.snapshot.sourceEpoch === snapshot.sourceEpoch ? segmentReference : null;
  const signed = snapshot && !snapshot.nativeFrame
    ? segmentPose(snapshot, displayRegistration(snapshot), baseline?.pairs, segmentMounting(snapshot)).overall.signed : null;
  const info = { signed, flags: qualityFlags(snapshot, signed, baseline?.snapshot, !!registration) };
  for (let i = first; i < state.rows.length; i++) state.rows[i].overall = info;
  if (snapshot?.nativeFrame) {
    snapshot.exportInfo = info;
    if (snapshot.nativeAngles) setNative(snapshot, snapshot);
  }
  if (state.rows.length > 100_000) state.rows.splice(0, 10_000);
}

function handleLine(line) {
  if (!line.trim()) return;
  try {
    const frame = parseTelemetryLine(line);
    if (frame) processFrame(frame, line);
  } catch (error) {
    state.parseErrors += 1;
    elements.parseErrors.textContent = state.parseErrors.toLocaleString();
    elements.latestLine.textContent = `解析失败：${error.message} · ${line.slice(0, 150)}`;
  }
}

const serial = new (desktopHost ? DesktopSerialSource : SerialSource)({
  onLine: handleLine,
  onFrame: (frame) => processFrame(frame, `BINARY v1 · seq=${frame.sequence} · ${frame.samples.length} nodes`),
  onReply: (reply) => {
    window.clearTimeout(pendingCommands.get(reply.requestId)); pendingCommands.delete(reply.requestId);
    $("#commandResult").textContent = `请求 ${reply.requestId} · 命令 ${reply.command} · ${reply.status === 0 ? "成功" : `状态 ${reply.status}`} · 返回 ${reply.value}`;
  },
  onProtocolError: (error) => { state.parseErrors++; elements.parseErrors.textContent = state.parseErrors.toLocaleString(); elements.latestLine.textContent = error.message; },
  onBytes: (count) => { state.bytes += count; elements.byteCount.textContent = formatBytes(state.bytes); },
  onState: (serialState) => {
    if (serialState === "connected") {
      beginSource();
      if (timeline.history.at(-1)?.simulated) timeline.reset();
    }
    else cameraGuide?.invalidate("串口已断开，请重新连接后确定中立位");
    setConnection(serialState === "connected" ? "serial" : "idle", serialState === "connected" ? "串口采集中" : "等待连接");
    if (serialState !== "connected" && timeline.live) renderSegments(null);
  },
  onError: (error) => { setConnection("error", "串口异常"); showToast(error.message); },
});
function stopDemo() {
  demo.stop();
  driver.endDemo();
  setConnection("demo-review", "模拟已停止 · 可回看");
  if (timeline.live && timeline.history.length) timeline.seek(timeline.history.length - 1);
}
const demo = new DemoSource(processFrame, stopDemo);
function startDemo() {
  if (state.mode === "demo") { stopDemo(); return; }
  if (state.mode === "serial" || state.mode === "measure") return;
  beginSource(); timeline.reset();
  Object.assign(state, { frameCount: 0, lostCount: 0, framesThisWindow: 0, rows: [] });
  setConnection("demo", "模拟测试中 · 非样机数据");
  const mode = $("#demoMode").value;
  if (mode === "driving") comparison.requestNeutral();
  demo.start(mode);
}
$("#demoButton").addEventListener("click", startDemo);
function markDesktopStale(label) {
  if (!timeline.live) return;
  for (const node of NODE_IDS) updateCard(node, { valid: false }, true, "等待数据");
  blankRelativeAngles();
  elements.modelState.textContent = label;
  renderSegments(null);
}

if (desktopHost) {
  let nativeStatus = null;
  $("#driverEnabled").addEventListener("change", () => {
    if (state.mode === "measure" && state.measureKind === "SERIAL" && !driver.enabled && nativeStatus)
      alertStatus(nativeStatus.message, nativeStatus.level);
  });
  $(".device-commands").style.display = "none";
  $("#desktopTools").hidden = false;
  let replayPaused = false;
  for (const [id, command] of [["desktopConfig", "config"], ["desktopZero", "zero"], ["desktopControl", "control"],
    ["desktopRecord", "record"], ["desktopReplay", "replay"]]) {
    $(`#${id}`).addEventListener("click", () => {
      if (command === "replay" && state.mode === "demo") stopDemo();
      desktopHost.postMessage(`measurement-${command}`);
    });
  }
  $("#desktopPause").addEventListener("click", () => {
    replayPaused = !replayPaused;
    $("#desktopPause").textContent = replayPaused ? "继续文件读取" : "暂停文件读取";
    desktopHost.postMessage(replayPaused ? "measurement-pause" : "measurement-resume");
  });
  desktopHost.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") return;
    const at = data.indexOf("|");
    if (at < 0) return;
    const kind = data.slice(0, at), payload = data.slice(at + 1);
    if (kind === "measurement-tools") {
      const [active, live, replay, canRecord, recording, path, link] = payload.split("|");
      $("#desktopConfig").disabled = active === "True";
      $("#desktopControl").disabled = live !== "True";
      $("#desktopZero").disabled = live !== "True";
      $("#desktopReplay").disabled = active === "True";
      $("#desktopPause").hidden = replay !== "True";
      if (replay !== "True") { replayPaused = false; $("#desktopPause").textContent = "暂停文件读取"; }
      $("#desktopRecord").disabled = canRecord !== "True" && recording !== "True";
      $("#desktopRecord").textContent = recording === "True" ? "停止记录" : "开始记录";
      $("#desktopRecordStatus").hidden = !path;
      $("#desktopRecordStatus").textContent = path;
      $("#desktopLinkStatus").textContent = link || "D0 样机：先核对安装配置，再连接串口。";
    } else if (kind === "measurement-error") showToast(payload);
    else if (state.mode === "measure" && kind === "measure-angles") {
      let refresh = false;
      for (const row of payload.trimEnd().split("\n")) {
        const [seq, time, raw, ...fields] = row.split(",");
        if (fields.length < 3 || fields.length > 5) continue;
        const values = fields.slice(0, 3), driverReference = fields[3] || "";
        const nativeAngles = values.map(value => value ? Number(value) / 1000 : null);
        timeline.nativeOnly = true;
        if (raw === "1") {
          const target = nativeBySequence.get(Number(seq));
          const native = { nativeAngles, nativeCorrected: fields[4] === "1" };
          if (target) {
            setNative(target, native);
            if (target === timeline.currentSnapshot()) refresh = true;
          }
          else {
            pendingNative.set(Number(seq), native);
            if (pendingNative.size > 2048) pendingNative.delete(pendingNative.keys().next().value);
          }
        } else {
          // Historical result-only D0 contains right-positive ZYX, not raw IMU data.
          const legacy = raw !== "2";
          if (legacy) {
            const [f, right, a] = nativeAngles;
            const converted = nativeAngles.every(Number.isFinite) ? bodyAngles(eulerDegreesToQuaternion(right, f, a)) : null;
            nativeAngles.splice(0, 3, converted?.flexion ?? null, converted?.lateral ?? null, converted?.axial ?? null);
          }
          const last = timeline.history.at(-1);
          if (last && Number(time) <= last.timestampUs) continue;
          timeline.add({ sequence: Number(seq), timestampUs: Number(time), receivedAt: Date.now(),
            sourceEpoch, resultOnly: true, legacy, nativeAngles, dataGap: false });
        }
        if (!cameraBusy && state.measureKind === "SERIAL") {
          const target = nativeBySequence.get(Number(seq));
          if (raw !== "1" || !target || Math.abs(nativeAngles[1]) >= 75) driver.noData("三节点实时帧不可用，驾驶提醒暂停");
          else driver.feed(Number(time), nativeAngles, driverReference, !!target?.dataGap);
        }
      }
      // Native results arrive after the corresponding raw batch. Repaint even
      // if this is the final packet and no new timeline.add() follows it.
      if (refresh) { timeline.present(false); curves.schedule(); }
    } else if (state.mode === "measure" && state.measureKind === "SERIAL") {
      if (kind === "posture-status") {
        const [level, message] = payload.split("|");
        nativeStatus = { message, level: Number(level) };
        if (!driver.monitoring) alertStatus(message, Number(level));
      } else if (!driver.monitoring && kind === "posture-events") {
        const events = [];
        for (const row of payload.trimEnd().split("\n")) {
          const [time, key, level, axis, value] = row.split(",");
          const event = { key, level: Number(level), axis: Number(axis), value: Number(value) / 1000 };
          timeline.addAlert(Number(time), sourceEpoch, event);
          events.push(event);
        }
        alertSounds(events);
      }
    }
  });
  const resetMeasurement = () => {
    nativeStatus = null;
    beginSource();
    Object.assign(state, { neutral: {}, rows: [], frameCount: 0, lostCount: 0, lastFrameAt: null });
    timeline.reset(); curves.invalidate();
    elements.frameCount.textContent = elements.lostCount.textContent = "0";
    elements.timestamp.textContent = elements.syncSpan.textContent = "—";
    markDesktopStale("等待三节点原始姿态");
  };
  attachMeasurement({
    start(kind) {
      demo.stop();
      driver.endDemo();
      resetMeasurement();
      state.measureKind = kind;
      const label = kind === "SERIAL" ? "D0 样机采集中" : "BIN 回放";
      setConnection("measure", label);
      alertStatus(kind === "SERIAL" ? "等待有效实时三节点并归零" : "回放不触发姿态提醒");
      if (kind === "REPLAY") driver.reset("回放不会触发驾驶提醒。");
    },
    end() {
      cameraGuide?.invalidate("正式测量已停止，请重新连接后确定中立位");
      state.measureKind = null;
      setConnection("idle", "测量已停止");
      markDesktopStale("测量已停止");
    },
    onBytes(count) { state.bytes += count; elements.byteCount.textContent = formatBytes(state.bytes); },
    onFrame: processFrame,
    onBoundary: resetMeasurement,
    onIssue(message) { elements.latestLine.textContent = message; },
  }).catch((error) => showToast(error.message));
}

elements.connect.addEventListener("click", async () => {
  if (state.mode === "measure") { desktopHost.postMessage("measurement-stop"); return; }
  if (state.mode === "demo") stopDemo();
  elements.connect.disabled = true;
  try {
    if (state.mode === "serial") await serial.disconnect();
    else await serial.connect(Number(elements.baudRate.value));
  } catch (error) {
    setConnection("error", "连接失败"); showToast(error.message);
  } finally {
    elements.connect.disabled = false;
  }
});

function isCurrentSnapshot(snapshot) {
  return snapshot?.sourceEpoch === sourceEpoch && snapshot.sequence === state.lastSequence &&
    NODE_IDS.every((node) => state.nodeSequences[node] === snapshot.sequence && state.latest[node]?.q && state.latest[node].valid !== false);
}

function applyNeutral(selected, { alreadyCaptured = false, forReview = false } = {}) {
  if (!forReview && !selected.resultOnly && NODE_IDS.some(n => selected.samples[n].systemError || selected.samples[n].calibration === 0))
    throw new Error("节点未校准或报错，请检查 C0、C4、C7");
  if (selected.resultOnly) throw new Error("这份记录只包含角度结果");
  const pairs = captureSegmentReference(selected, displayRegistration(selected), segmentMounting(selected));
  if (!pairs) throw new Error("请检查三个节点的姿态数据和时间戳是否有效");
  const nodes = Object.fromEntries(NODE_IDS.map((node) => [node, { ...selected.samples[node].q }]));
  const segments = { snapshot: selected, pairs, live: !forReview };
  if (forReview) {
    reviewNeutral = { nodes, segments };
    curves.invalidate(); renderSnapshot(selected, true); timeline.draw();
    return;
  }
  state.neutral = nodes; segmentReference = segments;
  if (!alreadyCaptured && (registration || selected.simulated))
    comparison.useNeutral(selected, displayRegistration(selected), segmentMounting(selected));
  driver.reset("IMU 零位已更新，请停车后设置前方参考。");
  resetAlerts("中立位已设置，等待新帧");
  curves.invalidate(); renderSnapshot(selected, true); timeline.draw();
}

function cameraImu() {
  const snapshot = timeline.currentSnapshot();
  const liveInput = state.mode === "serial" || (state.mode === "measure" && state.measureKind === "SERIAL");
  const missing = NODE_IDS.filter((node) => !state.latest[node]?.q || state.latest[node].valid === false ||
    state.nodeSequences[node] !== state.lastSequence);
  return { snapshot, at: state.lastFrameAt,
    live: timeline.live && liveInput && isCurrentSnapshot(snapshot),
    reason: !liveInput ? "位置合适；请连接真实串口，文件回放不能设置人体中立位" :
      !timeline.live ? "位置合适；请点击返回实时，再自动采集中立位" :
      missing.length ? `位置合适；等待 ${missing.join("、")} 的有效实时 IMU 姿态` :
      "位置合适；等待当前串口的完整三节点 IMU 帧" };
}

cameraGuide = new CameraNeutralGuide({
  getImu: cameraImu,
  beforeStart() {
    if (placementConfirmed.checked) return "";
    placementConfirmed.focus();
    return "请先按步骤找到 C7，贴稳传感器并勾选确认。";
  },
  onBusy(busy) {
    cameraBusy = busy; elements.neutral.disabled = busy; resetAlerts();
    if (busy) driver.reset("摄像头正在归零，驾驶提醒已暂停。");
  },
  async capture(snapshot, signal) {
    if (state.mode === "measure") await requestCameraZero(signal);
    // Let serial reads queued during inference finish before taking the actual
    // reference. Browser neutral uses a stable trailing window; D0 owns its reference.
    const deadline = performance.now() + 2000;
    let imu;
    do {
      await new Promise((resolve) => window.setTimeout(resolve, 20));
      if (signal.aborted) throw new Error("校准已取消");
      imu = cameraImu();
      if (imu.live && imu.snapshot.sourceEpoch === snapshot.sourceEpoch && performance.now() - imu.at <= 500) break;
    } while (performance.now() < deadline);
    if (signal.aborted) throw new Error("校准已取消");
    if (!imu.live || performance.now() - imu.at > 500 || imu.snapshot.sourceEpoch !== snapshot.sourceEpoch)
      throw new Error("实时 IMU 数据已中断或切换");
    applyNeutral(state.mode === "measure" ? imu.snapshot : cameraNeutral(timeline.history));
    showToast("摄像头中立位已设定，三轴角度已归零");
  },
});
placementConfirmed.addEventListener("change", () => {
  if (!placementConfirmed.checked) {
    cameraGuide.invalidate("贴装确认已取消。请重新复核 C7，再开始摄像头校准。");
    driver.reset("C7 贴装确认已取消，请停车后重新贴装和归零。");
  } else if (!cameraGuide.active)
    cameraGuide.status.textContent = "已确认 C7 贴装。连接三个 IMU 后可开始摄像头校准。";
});

elements.neutral.addEventListener("click", () => {
  const selected = timeline.currentSnapshot();
  const activeLiveInput = physicalOrDemo() || state.mode === "measure";
  const fileReplay = state.mode === "measure" && state.measureKind === "REPLAY";
  if (!selected || selected.sourceEpoch !== sourceEpoch || (timeline.live &&
      (!activeLiveInput || !isCurrentSnapshot(selected) || (!fileReplay && performance.now() - state.lastFrameAt > 500)))) {
    showToast("归零未执行，请等待当前帧的三个节点都有效");
    return;
  }
  if (timeline.live && (state.mode === "serial" && registration || state.mode === "demo" && selected.phase)) {
    comparison.requestNeutral();
    segmentReference = null; resetAlerts(); driver.reset();
    setComparison({ status: "保持中立位静止 1 秒" }, selected.phase);
    showToast("保持中立位静止 1 秒");
    return;
  }
  try { applyNeutral(selected, { forReview: !timeline.live }); }
  catch (error) { showToast(`归零未执行，${error.message}`); return; }
  cameraGuide.invalidate("已使用手动中立位；可重新进行摄像头校准");
  showToast("显示中的三节点姿态已设为中立位，曲线已同步更新");
});

async function setRegistration(file = null) {
  try {
    if (file?.size > 32_768) throw new Error("配准 JSON 超过 32 KB");
    registration = file ? parseRegistration(JSON.parse(await file.text())) : null;
    cameraGuide?.invalidate();
    state.neutral = {}; segmentReference = null;
    comparison.reset(); reviewNeutral = null;
    setComparison({ status: "配准已变更，请重新归零" });
    driver.reset("安装配准变化，请停车后重新归零和设置前方参考。");
    resetAlerts("请重新设置中立位");
    curves.invalidate();
    const selected = timeline.currentSnapshot();
    if (selected && (!timeline.live || isCurrentSnapshot(selected))) renderSnapshot(selected, true);
    else { blankRelativeAngles(); renderSegments(null); }
    timeline.draw();
    showToast(file ? "已加载配准；分段角度需重新归零" : "已清除配准");
  } catch (error) { showToast(`配准无效：${error.message}`); }
}
$("#segmentProfile").addEventListener("change", (event) => {
  const file = event.target.files[0];
  if (file) void setRegistration(file);
  event.target.value = "";
});
$("#segmentProfileReset").addEventListener("click", () => { void setRegistration(); });

elements.export.addEventListener("click", () => {
  if (!state.rows.length) { showToast("当前没有可导出的采集数据"); return; }
  const header = "received_at,sequence,node,timestamp_us,qw,qx,qy,qz,flexion_deg,lateral_deg,axial_deg,calibration,flags,c0c7_flexion_deg,c0c7_left_bending_deg,c0c7_left_rotation_deg,angle_version,quality_flags\n";
  const csv = header + state.rows.map(row => {
    const { signed, flags } = row.overall;
    return [...row, signed?.flexion, signed?.lateral, signed?.axial, ANGLE_VERSION, flags.join(";")].join(",");
  }).join("\n");
  if (desktopHost) { desktopHost.postMessage("csv\n" + csv); return; }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = `spinal_imu_${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
  link.click(); URL.revokeObjectURL(link.href);
});

window.setInterval(() => {
  driver.expire(performance.now());
  if (physicalOrDemo() && lastCompleteAt !== null && performance.now() - lastCompleteAt > 500) {
    lastCompleteAt = null; comparison.breakContinuity();
    setComparison({ status: "等待三节点新帧" });
  }
  if (physicalOrDemo() && alertAt !== null && performance.now() - alertAt > ALERT_SETTINGS.maxGapMs)
    resetAlerts("实时数据中断，提醒暂停");
}, 100);

window.setInterval(() => {
  const now = performance.now();
  if (state.mode === "measure" && state.measureKind === "SERIAL" && state.lastFrameAt !== null && now - state.lastFrameAt > 500)
    markDesktopStale("等待新帧");
  if (state.mode === "serial" && timeline.live && now - state.lastFrameAt > 500) renderSegments(null);
  const seconds = (now - state.rateWindowAt) / 1000;
  elements.sampleRate.textContent = (state.framesThisWindow / seconds).toFixed(1);
  state.framesThisWindow = 0; state.rateWindowAt = now;
}, 1000);

if (!desktopHost && !SerialSource.supported()) elements.connect.title = "需要桌面版 Chrome 或 Edge 的 Web Serial 支持";
let requestId = 0;
document.querySelectorAll("[data-device-command]").forEach((button) => button.addEventListener("click", async () => {
  if (state.mode !== "serial") { showToast("设备命令需要连接真实串口"); return; }
  const id = ++requestId;
  try {
    button.disabled = true;
    $("#commandResult").textContent = `请求 ${id} 已发送，等待设备应答`;
    pendingCommands.set(id, window.setTimeout(() => {
      pendingCommands.delete(id);
      $("#commandResult").textContent = `请求 ${id} 应答超时，请检查串口、固件和设备状态`;
    }, 3000));
    await serial.sendCommand(Number(button.dataset.deviceCommand), id,
      button.dataset.deviceCommand === "5" ? Number($("#devicePeriod").value) : 0);
  } catch (error) {
    window.clearTimeout(pendingCommands.get(id)); pendingCommands.delete(id);
    $("#commandResult").textContent = `请求 ${id} 发送失败：${error.message}`; showToast(error.message);
  }
  finally { button.disabled = false; }
}));
if (new URLSearchParams(location.search).get("demo") === "1") {
  $("#demoMode").value = "driving";
  startDemo();
}
