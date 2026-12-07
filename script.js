import { FilesetResolver, HandLandmarker } from "https://fastly.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs";

/* ===== 元素引用 ===== */
const $ = (id) => document.getElementById(id);
const video = $("video"), overlay = $("overlay"), drawCanvas = $("drawCanvas");
const gridCanvas = $("gridCanvas"), canvasStack = $("canvasStack"), drawWrap = $("drawWrap");
const startBtn = $("startBtn"), statusDot = $("statusDot"), statusText = $("statusText");
const toastEl = $("toast"), gestureHelp = $("gestureHelp"), pauseHint = $("pauseHint");

/* ===== 状态 ===== */
let landmarker = null, cameraStream = null, running = false, rafId = 0;
let lastVideoTime = -1, results = null;
let mode = "idle", paused = false;          // idle | drawing | exporting | fisthold | paused
let penColor = "#1C1C1E", strokeW = 4, smoothK = 0.7;
let tool = "brush", dragging = false, startPt = null, snapCanvas = null;
let opacity = 1, fillShapes = false;
let undoStack = [], redoStack = [];
let prevTip = null, lastMode = "", palmStart = 0, fistStart = 0;
let gestureCount = 0, stableGesture = "";
let preset = "pen";                          // pen | pencil | marker | highlighter | spray
let symmetry = "off";                        // off | v | h | both
let showGrid = true, showThirds = false;
let bgColor = "#FFFFFF";

const MAX_UNDO = 24;
const PRESETS = {
  pen:         { name: "钢笔", widthK: 1,    alphaK: 1 },
  pencil:      { name: "铅笔", widthK: 0.8,  alphaK: 0.70 },
  marker:      { name: "马克", widthK: 1.5,  alphaK: 0.88 },
  highlighter: { name: "荧光", widthK: 2.4,  alphaK: 0.30 },
  spray:       { name: "喷枪", widthK: 1,    alphaK: 0.55 }
};

/* ===== 画布初始化（画布本身透明，底色由 CSS 承载） ===== */
const dctx = drawCanvas.getContext("2d");
const gctx = gridCanvas.getContext("2d");
let drawW = 900, drawH = 600;

function initDrawCanvas(w, h) {
  drawW = w; drawH = h;
  drawCanvas.width = w; drawCanvas.height = h;
  gridCanvas.width = w; gridCanvas.height = h;
  drawCanvas.style.aspectRatio = w + "/" + h;
  dctx.lineCap = "round"; dctx.lineJoin = "round";
  dctx.clearRect(0, 0, w, h);
  undoStack = []; redoStack = [];
  prevTip = null;
  applyCanvasBackground();
  drawGuides();
}
initDrawCanvas(900, 600);

/* ===== 底色与参考线 ===== */
function applyCanvasBackground() {
  if (bgColor === "transparent") {
    canvasStack.classList.add("checker");
    canvasStack.style.backgroundColor = "";
  } else {
    canvasStack.classList.remove("checker");
    canvasStack.style.backgroundColor = bgColor;
  }
}

function drawGuides() {
  gctx.clearRect(0, 0, drawW, drawH);
  if (!showGrid && !showThirds) return;
  const dark = bgColor === "#111113";
  gctx.save();
  if (showGrid) {
    const step = Math.max(24, Math.round(drawW / 24));
    gctx.strokeStyle = dark ? "rgba(255,255,255,.14)" : "rgba(28,28,30,.09)";
    gctx.lineWidth = 1;
    gctx.beginPath();
    for (let x = step; x < drawW; x += step) { gctx.moveTo(x + .5, 0); gctx.lineTo(x + .5, drawH); }
    for (let y = step; y < drawH; y += step) { gctx.moveTo(0, y + .5); gctx.lineTo(drawW, y + .5); }
    gctx.stroke();
  }
  if (showThirds) {
    gctx.strokeStyle = dark ? "rgba(160,119,233,.60)" : "rgba(160,119,233,.52)";
    gctx.lineWidth = 1.2;
    gctx.setLineDash([7, 7]);
    gctx.beginPath();
    for (const k of [1 / 3, 2 / 3]) {
      gctx.moveTo(drawW * k, 0); gctx.lineTo(drawW * k, drawH);
      gctx.moveTo(0, drawH * k); gctx.lineTo(drawW, drawH * k);
    }
    gctx.stroke();
    gctx.setLineDash([]);
    gctx.strokeStyle = dark ? "rgba(160,119,233,.85)" : "rgba(160,119,233,.75)";
    gctx.beginPath();
    gctx.moveTo(drawW / 2, drawH / 2 - 9); gctx.lineTo(drawW / 2, drawH / 2 + 9);
    gctx.moveTo(drawW / 2 - 9, drawH / 2); gctx.lineTo(drawW / 2 + 9, drawH / 2);
    gctx.stroke();
  }
  gctx.restore();
}

/* ===== 撤销 / 重做 ===== */
function snapshotCanvas() {
  const c = document.createElement("canvas");
  c.width = drawW; c.height = drawH;
  c.getContext("2d").drawImage(drawCanvas, 0, 0);
  return c;
}
function pushUndo() {
  undoStack.push(snapshotCanvas());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
}
function restoreFrom(c) {
  dctx.save();
  dctx.setTransform(1, 0, 0, 1, 0, 0);
  dctx.clearRect(0, 0, drawW, drawH);
  dctx.drawImage(c, 0, 0);
  dctx.restore();
  prevTip = null;
}
function undo() {
  if (!undoStack.length) { showToast("没有可撤销的操作"); return; }
  redoStack.push(snapshotCanvas());
  if (redoStack.length > MAX_UNDO) redoStack.shift();
  restoreFrom(undoStack.pop());
  showToast("已撤销 Undo");
}
function redo() {
  if (!redoStack.length) { showToast("没有可重做的操作"); return; }
  undoStack.push(snapshotCanvas());
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  restoreFrom(redoStack.pop());
  showToast("已重做 Redo");
}

/* ===== 手势判定（MediaPipe 21 关键点） ===== */
function fingersState(lm) {
  const w = lm[0];
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const ext4 = [
    dist(lm[8], w) > dist(lm[6], w) * 1.08,    // 食指
    dist(lm[12], w) > dist(lm[10], w) * 1.08,  // 中指
    dist(lm[16], w) > dist(lm[14], w) * 1.08,  // 无名指
    dist(lm[20], w) > dist(lm[18], w) * 1.08   // 小指
  ];
  const thumbOut = dist(lm[4], lm[2]) > dist(lm[0], lm[2]) * 0.5;
  return { ext4, thumbOut, four: ext4.filter(Boolean).length };
}

function decideGesture(lm) {
  const fs = fingersState(lm);
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const palmW = dist(lm[0], lm[9]) || 0.0001;

  // 1) 摊开导出：五指全伸、拇指张开、指尖分散
  if (fs.four === 4 && fs.thumbOut) {
    const spread = [
      Math.hypot(lm[8].x - lm[12].x, lm[8].y - lm[12].y),
      Math.hypot(lm[12].x - lm[16].x, lm[12].y - lm[16].y),
      Math.hypot(lm[16].x - lm[20].x, lm[16].y - lm[20].y)
    ].filter(d => d < 0.06).length;
    if (spread === 0) return "export";
  }
  // 2) 握拳：四指全弯 + 拇指收拢
  if (fs.four === 0 && !fs.thumbOut) return "fist";
  // 3) 双指（食指 + 中指，其余收起）= 暂停 / 恢复
  if (fs.ext4[0] && fs.ext4[1] && !fs.ext4[2] && !fs.ext4[3]) return "pause";
  // 4) 拇指食指捏合（其余收起）= 轮换工具
  if (dist(lm[4], lm[8]) < palmW * 0.55 && !fs.ext4[2] && !fs.ext4[3]) return "pinch";
  // 5) 食指伸直 = 绘制
  if (fs.ext4[0]) return "draw";
  return "idle";
}

/* ===== 指尖坐标 → 画布坐标 ===== */
function tipToCanvas(lm) {
  const sx = drawW / video.videoWidth, sy = drawH / video.videoHeight;
  return { x: lm[8].x * video.videoWidth * sx, y: lm[8].y * video.videoHeight * sy };
}

/* ===== 镜像绘制包装 ===== */
function withMirror(fn) {
  const modes = [[1, 1, 0, 0]];
  if (symmetry === "v" || symmetry === "both") modes.push([-1, 1, drawW, 0]);
  if (symmetry === "h" || symmetry === "both") modes.push([1, -1, 0, drawH]);
  if (symmetry === "both") modes.push([-1, -1, drawW, drawH]);
  for (const m of modes) {
    dctx.save();
    dctx.setTransform(m[0], 0, 0, m[1], m[2], m[3]);
    fn();
    dctx.restore();
  }
}

/* ===== 笔刷与线段绘制 ===== */
function sprayDots(b) {
  const r = Math.max(6, strokeW * 1.9);
  const n = 10 + Math.round(strokeW * 1.2);
  dctx.fillStyle = penColor;
  for (let i = 0; i < n; i++) {
    const ang = Math.random() * Math.PI * 2, rad = Math.random() * r;
    dctx.globalAlpha = opacity * PRESETS.spray.alphaK * (0.25 + Math.random() * 0.55);
    dctx.beginPath();
    dctx.arc(b.x + Math.cos(ang) * rad, b.y + Math.sin(ang) * rad, Math.max(0.7, strokeW * 0.16), 0, Math.PI * 2);
    dctx.fill();
  }
}

function drawStrokeSegment(a, b) {
  const P = PRESETS[preset] || PRESETS.pen;
  withMirror(() => {
    dctx.save();
    if (tool === "eraser") {
      dctx.globalCompositeOperation = "destination-out";
      dctx.globalAlpha = 1;
      dctx.strokeStyle = "rgba(0,0,0,1)";
      dctx.lineWidth = strokeW * 2;
    } else {
      dctx.globalCompositeOperation = "source-over";
      dctx.globalAlpha = opacity * P.alphaK;
      dctx.strokeStyle = penColor;
      dctx.lineWidth = strokeW * P.widthK;
    }
    if (preset === "spray" && tool === "brush") {
      sprayDots(b);
      dctx.restore();
      return;
    }
    dctx.beginPath();
    dctx.moveTo(a.x, a.y);
    dctx.lineTo(b.x, b.y);
    dctx.stroke();
    if (preset === "pencil" && tool === "brush") {
      dctx.globalAlpha = opacity * 0.26;
      dctx.lineWidth = Math.max(0.6, strokeW * 0.45);
      dctx.beginPath();
      dctx.moveTo(a.x, a.y);
      dctx.lineTo(b.x, b.y);
      dctx.stroke();
    }
    dctx.restore();
  });
}

function drawShapeTo(t) {
  const P = PRESETS[preset] || PRESETS.pen;
  dctx.save();
  dctx.setTransform(1, 0, 0, 1, 0, 0);
  dctx.clearRect(0, 0, drawW, drawH);
  dctx.drawImage(snapCanvas, 0, 0);
  dctx.restore();
  withMirror(() => {
    dctx.save();
    dctx.globalAlpha = opacity * P.alphaK;
    dctx.strokeStyle = penColor;
    dctx.fillStyle = penColor;
    dctx.lineWidth = strokeW * P.widthK;
    if (tool === "line") {
      dctx.beginPath(); dctx.moveTo(startPt.x, startPt.y); dctx.lineTo(t.x, t.y); dctx.stroke();
    } else if (tool === "rect") {
      const rx = Math.min(startPt.x, t.x), ry = Math.min(startPt.y, t.y);
      const rw = Math.abs(t.x - startPt.x), rh = Math.abs(t.y - startPt.y);
      if (fillShapes) dctx.fillRect(rx, ry, rw, rh);
      dctx.strokeRect(rx, ry, rw, rh);
    } else {
      const cx = (startPt.x + t.x) / 2, cy = (startPt.y + t.y) / 2;
      const rx = Math.abs(t.x - startPt.x) / 2, ry = Math.abs(t.y - startPt.y) / 2;
      dctx.beginPath(); dctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      if (fillShapes) dctx.fill();
      dctx.stroke();
    }
    dctx.restore();
  });
}

/* ===== 模式执行（稳定帧防抖） ===== */
function applyMode(g, lm) {
  if (g === stableGesture) gestureCount++;
  else {
    stableGesture = g; gestureCount = 1;
    lastMode = ""; mode = "idle"; prevTip = null; fistStart = 0;
  }
  const need = g === "draw" ? 3 : g === "export" ? 6 : g === "fist" ? 8 : g === "pause" ? 4 : g === "pinch" ? 5 : 1;
  if (gestureCount < need) return;

  if (g !== lastMode) {
    /* ---- 新动作 ---- */
    if (g === "export") {
      if (lastMode === "exportdone") { lastMode = "export"; return; }
      lastMode = "export"; mode = "exporting"; palmStart = performance.now();
      setStatus("danger", "保持摊开 1 秒导出… Hold palm");
      showToast("摊开手掌并保持 1 秒导出");
      return;
    }
    if (g === "fist") {
      if (lastMode === "fistdone") { lastMode = "fist"; return; }
      lastMode = "fist"; mode = "fisthold"; fistStart = performance.now();
      setStatus("danger", "握拳清空中… Fist to clear");
      showToast("保持握拳 0.6 秒清空（可撤销）");
      return;
    }
    if (g === "pause") {
      lastMode = "pause";
      paused = !paused;
      mode = paused ? "paused" : "idle";
      setStatus(paused ? "danger" : "idle", paused ? "已暂停 Paused" : "继续绘制 Resume");
      pauseHint.textContent = paused ? "再伸两指恢复绘制" : "双指可暂停 / 恢复";
      showToast(paused ? "已暂停手势绘制" : "已恢复手势绘制");
      return;
    }
    if (g === "pinch") {
      lastMode = "pinch"; prevTip = null;
      cycleTool();
      return;
    }
    if (g === "draw") {
      if (paused) { lastMode = "drawpaused"; mode = "idle"; return; }
      if (tool === "text") {
        lastMode = "text"; mode = "idle";
        const tp = tipToCanvas(lm);
        const txt = window.prompt("输入要添加到画布的文字 / Text to add:", "");
        if (txt && txt.trim()) {
          dctx.save();
          dctx.globalAlpha = opacity;
          dctx.fillStyle = penColor;
          dctx.font = "600 26px -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
          dctx.textAlign = "left"; dctx.textBaseline = "top";
          dctx.fillText(txt.trim(), tp.x, tp.y);
          dctx.restore();
          pushUndo();
          showToast("已添加文字 Text added");
        }
        setStatus("idle", "等待手势 Waiting");
        return;
      }
      lastMode = "draw";
      prevTip = tipToCanvas(lm);
      mode = "drawing";
      setStatus("drawing", "绘画中 Drawing");
      dragging = false; startPt = null; snapCanvas = null;
      return;
    }
    /* idle：手势结束 */
    if (lastMode === "draw") pushUndo();
    if (dragging) { dragging = false; snapCanvas = null; startPt = null; }
    lastMode = g; mode = "idle"; prevTip = null;
    setStatus("idle", paused ? "已暂停 Paused" : "等待手势 Waiting");
    return;
  }

  /* ---- 持续动作 ---- */
  if (g === "export" && mode === "exporting") {
    if (performance.now() - palmStart >= 1000) {
      exportPNG();
      lastMode = "exportdone"; mode = "idle";
      setStatus("idle", "已导出 Exported");
    }
    return;
  }
  if (g === "fist" && mode === "fisthold") {
    if (performance.now() - fistStart >= 600) {
      clearCanvas();
      lastMode = "fistdone"; mode = "idle";
      setStatus("idle", "画布已清空 Cleared");
    }
    return;
  }
  if (g === "draw") {
    if (paused || tool === "text") return;
    const t = tipToCanvas(lm);
    if (tool === "line" || tool === "rect" || tool === "ellipse") {
      if (!dragging) {
        dragging = true; startPt = t;
        snapCanvas = document.createElement("canvas");
        snapCanvas.width = drawW; snapCanvas.height = drawH;
        snapCanvas.getContext("2d").drawImage(drawCanvas, 0, 0);
        return;
      }
      drawShapeTo(t);
      return;
    }
    if (prevTip) {
      const jump = Math.hypot(t.x - prevTip.x, t.y - prevTip.y);
      if (jump > Math.max(drawW, drawH) * 0.25) prevTip = null;
      else {
        const nx = prevTip.x + (t.x - prevTip.x) * smoothK;
        const ny = prevTip.y + (t.y - prevTip.y) * smoothK;
        drawStrokeSegment(prevTip, { x: nx, y: ny });
        prevTip = { x: nx, y: ny };
      }
    }
    if (!prevTip) prevTip = t;
  }
}

/* ===== 状态 UI ===== */
function setStatus(state, text) {
  statusDot.className = "dot" + (state === "drawing" ? " drawing" : state === "danger" ? " warning" : "");
  statusText.textContent = text;
}
let toastTimer = 0;
function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2000);
}

/* ===== 绘制关键点叠加层 ===== */
function drawOverlay(lm) {
  const r = overlay.getBoundingClientRect();
  if (overlay.width !== Math.round(r.width * devicePixelRatio)) {
    overlay.width = Math.round(r.width * devicePixelRatio);
    overlay.height = Math.round(r.height * devicePixelRatio);
  }
  const octx = overlay.getContext("2d");
  octx.clearRect(0, 0, overlay.width, overlay.height);
  if (!lm) return;
  octx.save();
  octx.scale(overlay.width / video.videoWidth, overlay.height / video.videoHeight);
  const CONNECT = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];
  octx.strokeStyle = "rgba(255,255,255,.28)"; octx.lineWidth = 1.2;
  octx.beginPath();
  for (const [a, b] of CONNECT) {
    octx.moveTo(lm[a].x * video.videoWidth, lm[a].y * video.videoHeight);
    octx.lineTo(lm[b].x * video.videoWidth, lm[b].y * video.videoHeight);
  }
  octx.stroke();
  octx.fillStyle = "rgba(255,255,255,.65)";
  for (const p of lm) {
    octx.beginPath();
    octx.arc(p.x * video.videoWidth, p.y * video.videoHeight, 2.4, 0, Math.PI * 2);
    octx.fill();
  }
  octx.restore();
}

/* ===== 主循环 ===== */
async function loop() {
  if (!running) return;
  if (video.readyState >= 2 && lastVideoTime !== video.currentTime) {
    lastVideoTime = video.currentTime;
    try { results = landmarker.detectForVideo(video, performance.now()); } catch (e) {}
  }
  const lm = results && results.landmarks && results.landmarks[0];
  drawOverlay(lm);
  if (lm) applyMode(decideGesture(lm), lm);
  rafId = requestAnimationFrame(loop);
}

/* ===== 启动 / 停止 ===== */
let starting = false;
function releaseCamera() {
  if (cameraStream) { try { cameraStream.getTracks().forEach(t => t.stop()); } catch (e) {} cameraStream = null; }
  if (video.srcObject) { try { video.srcObject.getTracks().forEach(t => t.stop()); } catch (e) {} video.srcObject = null; }
}
async function start() {
  if (starting || running) return;
  starting = true;
  try { await startCamera(); } finally { starting = false; }
}
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("此浏览器不支持摄像头调用：请用系统浏览器（Safari / Chrome）打开，不要在微信内打开");
    setStatus("danger", "浏览器不支持摄像头 Camera unsupported");
    return;
  }
  try {
    if (!window.isSecureContext) throw new Error("insecure");
    releaseCamera();
    const constraints = { video: { facingMode: "user", width: { ideal: 960 }, height: { ideal: 540 } } };
    const delays = [0, 900, 2200, 3600];
    let lastErr = null;
    for (let i = 0; i < delays.length; i++) {
      if (i) {
        setStatus("idle", "摄像头忙，自动重试 " + i + "/" + (delays.length - 1) + " Camera busy, retrying…");
        await new Promise(r => setTimeout(r, delays[i]));
      }
      try {
        cameraStream = await navigator.mediaDevices.getUserMedia(constraints);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const n = (err && err.name) || "";
        if (n !== "NotReadableError" && n !== "TrackStartError") break;
      }
    }
    if (!cameraStream) throw lastErr || new Error("camera");
  } catch (err) {
    const name = (err && err.name) || "";
    let msg;
    if (/MicroMessenger/i.test(navigator.userAgent)) msg = "微信内无法调用摄像头：请点右上角「···」选择“在浏览器打开”后再试";
    else if (err && err.message === "insecure") msg = "当前不是安全连接：请用 https:// 打开（手机访问 https://hand-drawing.pages.dev/）";
    else if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") msg = "摄像头权限被拒绝：请在浏览器或系统设置里允许本站使用摄像头，再点「开始绘画」重试";
    else if (name === "NotFoundError" || name === "DevicesNotFoundError") msg = "没有检测到摄像头设备";
    else if (name === "NotReadableError" || name === "TrackStartError") msg = "摄像头被占用且重试失败：请关掉其他正在用摄像头的软件（会议、相机），以及本页其他打开的标签，再点「开始绘画」重试";
    else if (name === "OverconstrainedError") msg = "摄像头不支持该分辨率，请再点一次「开始绘画」重试";
    else msg = "摄像头启动失败：" + (name || (err && err.message) || "未知错误");
    showToast(msg);
    setStatus("danger", "摄像头不可用 Camera unavailable");
    startBtn.textContent = "开始绘画 Start Drawing"; startBtn.classList.add("off");
    return;
  }
  video.srcObject = cameraStream;
  await video.play().catch(() => {});
  setStatus("idle", "加载模型 Model loading…");
  try {
    let vision;
    try {
      vision = await FilesetResolver.forVisionTasks("assets/wasm");
    } catch (e) {
      vision = await FilesetResolver.forVisionTasks("https://fastly.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm");
    }
    const MODEL_REMOTE = "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";
    landmarker = null;
    for (const src of ["assets/hand_landmarker.task", MODEL_REMOTE]) {
      for (const delegate of ["GPU", "CPU"]) {
        if (landmarker) break;
        try {
          landmarker = await HandLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: src, delegate: delegate },
            runningMode: "VIDEO", numHands: 1
          });
        } catch (e) {}
      }
      if (landmarker) break;
    }
    if (!landmarker) throw new Error("model");
  } catch (e) {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    video.srcObject = null;
    showToast("手势识别模型加载失败：请检查网络后点「开始绘画」重试");
    setStatus("danger", "模型加载失败 Model failed");
    startBtn.textContent = "开始绘画 Start Drawing"; startBtn.classList.add("off");
    return;
  }
  running = true; lastVideoTime = -1; paused = false;
  startBtn.textContent = "停止绘画 Stop"; startBtn.classList.remove("off");
  setStatus("idle", "就绪 · 抬手开始 Ready");
  loop();
}
function stop() {
  running = false; cancelAnimationFrame(rafId);
  paused = false;
  releaseCamera();
  overlay.getContext("2d").clearRect(0, 0, overlay.width, overlay.height);
  startBtn.textContent = "开始绘画 Start Drawing"; startBtn.classList.add("off");
  setStatus("idle", "已停止 Stopped");
  pauseHint.textContent = "双指可暂停 / 恢复";
}
/* 页面隐藏、卸载或被浏览器回收时立刻交还摄像头，避免刷新后自己占自己 */
["pagehide", "beforeunload", "freeze"].forEach(ev => window.addEventListener(ev, () => {
  running = false;
  try { cancelAnimationFrame(rafId); } catch (e) {}
  if (landmarker) { try { landmarker.close(); } catch (e) {} landmarker = null; }
  releaseCamera();
}));
window.addEventListener("pageshow", (e) => {
  if (!e.persisted || running) return;
  const live = cameraStream && cameraStream.getVideoTracks().some(t => t.readyState === "live");
  if (!live) {
    startBtn.textContent = "开始绘画 Start Drawing"; startBtn.classList.add("off");
    setStatus("idle", "就绪 · 点「开始绘画」继续 Tap Start");
  }
});

/* ===== 清空画布 ===== */
function clearCanvas() {
  pushUndo();
  dctx.save();
  dctx.setTransform(1, 0, 0, 1, 0, 0);
  dctx.clearRect(0, 0, drawW, drawH);
  dctx.restore();
  prevTip = null; mode = "idle";
  setStatus("idle", "画布已清空 Cleared");
  showToast("画布已清空，可撤销");
}
startBtn.addEventListener("click", () => { running ? stop() : start(); });
$("clearBtn").addEventListener("click", clearCanvas);
$("undoBtn").addEventListener("click", undo);
$("redoBtn").addEventListener("click", redo);

/* ===== 合成与导出 / 草稿 ===== */
function composeCanvas() {
  const out = document.createElement("canvas");
  out.width = drawW; out.height = drawH;
  const ctx = out.getContext("2d");
  if (bgColor !== "transparent") { ctx.fillStyle = bgColor; ctx.fillRect(0, 0, drawW, drawH); }
  ctx.drawImage(drawCanvas, 0, 0);
  return out;
}
function exportPNG() {
  const a = document.createElement("a");
  a.download = "hand-drawing-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".png";
  a.href = composeCanvas().toDataURL("image/png");
  a.click();
  showToast("已导出画布图片 Exported");
}

const DRAFT_KEY = "hand-drawing:draft";
function saveDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      w: drawW, h: drawH, bg: bgColor, ts: Date.now(),
      sym: symmetry, preset: preset, grid: showGrid, thirds: showThirds,
      data: drawCanvas.toDataURL("image/png")
    }));
    showToast("草稿已保存到本机浏览器");
  } catch (err) {
    showToast("保存失败：画布过大或浏览器存储已满");
  }
}
function loadDraft() {
  let raw = null;
  try { raw = localStorage.getItem(DRAFT_KEY); } catch (e) { return false; }
  if (!raw) return false;
  let d;
  try { d = JSON.parse(raw); } catch (e) { return false; }
  if (!d || !d.data || !d.w || !d.h) return false;
  drawW = d.w; drawH = d.h;
  drawCanvas.width = d.w; drawCanvas.height = d.h;
  gridCanvas.width = d.w; gridCanvas.height = d.h;
  drawCanvas.style.aspectRatio = d.w + "/" + d.h;
  bgColor = d.bg || "#FFFFFF";
  symmetry = ["off", "v", "h", "both"].indexOf(d.sym) >= 0 ? d.sym : "off";
  preset = PRESETS[d.preset] ? d.preset : "pen";
  showGrid = d.grid !== false;
  showThirds = !!d.thirds;
  const img = new Image();
  img.onload = () => {
    dctx.save();
    dctx.setTransform(1, 0, 0, 1, 0, 0);
    dctx.clearRect(0, 0, drawW, drawH);
    dctx.drawImage(img, 0, 0);
    dctx.restore();
    undoStack = []; redoStack = []; prevTip = null;
    applyCanvasBackground(); drawGuides(); syncUiState();
    showToast("已恢复上次草稿（保存于 " + new Date(d.ts).toLocaleString("zh-CN") + "）");
  };
  img.src = d.data;
  return true;
}

/* ===== 工具切换 ===== */
const TOOL_NAME = { brush: "画笔 Brush", eraser: "橡皮 Eraser", line: "直线 Line", rect: "矩形 Rectangle", ellipse: "圆形 Ellipse", text: "文字 Text" };
const TOOL_CYCLE = ["brush", "eraser", "line", "rect", "ellipse"];

function setTool(name, opts) {
  const quiet = opts && opts.quiet;
  tool = name;
  dragging = false; snapCanvas = null; prevTip = null;
  document.querySelectorAll(".tools button").forEach(x => x.classList.toggle("on", x.dataset.tool === name));
  if (!quiet) showToast("工具：" + (TOOL_NAME[name] || name));
}
function cycleTool() {
  const i = TOOL_CYCLE.indexOf(tool);
  setTool(TOOL_CYCLE[(i + 1) % TOOL_CYCLE.length] || "brush");
}

document.querySelector(".tools").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  setTool(b.dataset.tool);
});

/* ===== 笔刷预设 ===== */
$("presetSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#presetSeg button").forEach(x => x.classList.remove("on"));
  b.classList.add("on");
  preset = b.dataset.preset;
  $("presetName").textContent = (PRESETS[preset] || PRESETS.pen).name;
  showToast("笔刷：" + (PRESETS[preset] || PRESETS.pen).name);
});

/* ===== 颜色 / 粗细 / 灵敏度 / 尺寸 / 透明度 / 填充 ===== */
$("swatches").addEventListener("click", e => {
  const sw = e.target.closest(".swatch"); if (!sw) return;
  document.querySelectorAll(".swatch").forEach(s => s.classList.remove("on"));
  sw.classList.add("on"); penColor = sw.dataset.color; $("penName").textContent = sw.dataset.name;
});
$("strokeRange").addEventListener("input", e => { strokeW = +e.target.value; $("strokeVal").textContent = strokeW + " px"; });
$("sensRange").addEventListener("input", e => {
  const v = +e.target.value; smoothK = 0.45 + v * 0.11;
  $("sensVal").textContent = ["低", "较低", "中", "较高", "高"][v - 1];
});
$("sizeSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b || b.classList.contains("on")) return;
  document.querySelectorAll("#sizeSeg button").forEach(x => x.classList.remove("on"));
  b.classList.add("on");
  const wh = b.dataset.size.split(",").map(Number);
  initDrawCanvas(wh[0], wh[1]);
  showToast("画布尺寸已切换为 " + wh[0] + "×" + wh[1]);
});
$("opacityRange").addEventListener("input", e => { opacity = +e.target.value / 100; $("opacityVal").textContent = e.target.value + "%"; });
$("fillSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#fillSeg button").forEach(x => x.classList.remove("on"));
  b.classList.add("on"); fillShapes = b.dataset.fill === "1";
});

/* ===== 镜像 / 参考线 / 底色 ===== */
$("symSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#symSeg button").forEach(x => x.classList.remove("on"));
  b.classList.add("on");
  symmetry = b.dataset.sym;
  const names = { off: "关闭", v: "左右", h: "上下", both: "双向" };
  $("symName").textContent = names[symmetry];
  prevTip = null;
  showToast("镜像：" + names[symmetry]);
});
function toggleChip(btn, on) {
  (btn || document.getElementById("gridToggle")).classList.toggle("on", on);
  if (btn) btn.setAttribute("aria-pressed", String(on));
}
$("gridToggle").addEventListener("click", () => {
  showGrid = !showGrid;
  toggleChip($("gridToggle"), showGrid);
  drawGuides(); showToast(showGrid ? "网格已开启" : "网格已关闭");
});
$("thirdsToggle").addEventListener("click", () => {
  showThirds = !showThirds;
  toggleChip($("thirdsToggle"), showThirds);
  drawGuides(); showToast(showThirds ? "三分线已开启" : "三分线已关闭");
});
$("bgSeg").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#bgSeg button").forEach(x => x.classList.remove("on"));
  b.classList.add("on");
  bgColor = b.dataset.bg;
  applyCanvasBackground(); drawGuides();
  showToast(bgColor === "transparent" ? "底色：透明" : (bgColor === "#111113" ? "底色：黑 · 建议换浅色笔" : "底色：白"));
});

/* ===== 浮动工具条 ===== */
$("floatBar").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  const act = b.dataset.act;
  if (act === "undo") undo();
  else if (act === "redo") redo();
  else if (act === "clear") clearCanvas();
  else if (act === "export") exportPNG();
  else if (act === "save") saveDraft();
  else if (act === "fullscreen") toggleFullscreen();
});
function toggleFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  if (drawWrap.requestFullscreen) drawWrap.requestFullscreen().catch(() => showToast("当前浏览器不支持全屏"));
  else showToast("当前浏览器不支持全屏");
}

/* ===== 快捷键 ===== */
function togglePause() {
  paused = !paused;
  pauseHint.textContent = paused ? "再伸两指恢复绘制" : "双指可暂停 / 恢复";
  setStatus(paused ? "danger" : "idle", paused ? "已暂停 Paused" : "继续绘制 Resume");
  showToast(paused ? "已暂停手势绘制" : "已恢复手势绘制");
}
window.addEventListener("keydown", e => {
  const t = e.target;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
  const k = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (k === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (k === "y") { e.preventDefault(); redo(); }
    else if (k === "s") { e.preventDefault(); saveDraft(); }
    return;
  }
  if (e.altKey) return;
  if (k === "b") setTool("brush");
  else if (k === "e") setTool("eraser");
  else if (k === "l") setTool("line");
  else if (k === "r") setTool("rect");
  else if (k === "o") setTool("ellipse");
  else if (k === "t") setTool("text");
  else if (k === "g") { showGrid = !showGrid; toggleChip($("gridToggle"), showGrid); drawGuides(); showToast(showGrid ? "网格已开启" : "网格已关闭"); }
  else if (k === "f") toggleFullscreen();
  else if (k === " ") { e.preventDefault(); togglePause(); }
});

/* ===== UI 与状态回填（草稿恢复后同步控件） ===== */
function syncUiState() {
  document.querySelectorAll("#bgSeg button").forEach(x => x.classList.toggle("on", x.dataset.bg === bgColor));
  document.querySelectorAll("#presetSeg button").forEach(x => x.classList.toggle("on", x.dataset.preset === preset));
  document.querySelectorAll("#symSeg button").forEach(x => x.classList.toggle("on", x.dataset.sym === symmetry));
  document.querySelectorAll("#sizeSeg button").forEach(x => {
    const wh = x.dataset.size.split(",").map(Number);
    x.classList.toggle("on", wh[0] === drawW && wh[1] === drawH);
  });
  $("presetName").textContent = (PRESETS[preset] || PRESETS.pen).name;
  $("symName").textContent = { off: "关闭", v: "左右", h: "上下", both: "双向" }[symmetry];
  toggleChip($("gridToggle"), showGrid);
  toggleChip($("thirdsToggle"), showThirds);
}

/* ===== 顶部导航 ===== */
document.querySelectorAll("nav .tabs button").forEach(btn => {
  btn.addEventListener("click", () => {
    const t = btn.dataset.tab;
    if (t === "draw") document.querySelector(".center").scrollIntoView({ behavior: "smooth" });
    else if (t === "gestures") gestureHelp.scrollIntoView({ behavior: "smooth" });
    else document.querySelector("footer").scrollIntoView({ behavior: "smooth" });
  });
});

/* ===== 打开页面：恢复草稿 + 自动启动摄像头 ===== */
window.addEventListener("load", () => {
  loadDraft();
  const isMobile = /Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(navigator.userAgent);
  if (isMobile) {
    setStatus("idle", "点「开始绘画」授权摄像头 Tap Start to allow camera");
    showToast("请点「开始绘画 Start Drawing」授权摄像头（手机浏览器需手动触发）");
    return;
  }
  setTimeout(start, 400);
});
