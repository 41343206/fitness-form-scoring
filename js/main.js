import { PoseLandmarker, FilesetResolver } from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
import { pickSide, sideJoints, worldJoints, viewAngle, weight3D, blendMeasures, Smoother, HoldTimer, placement } from './pose-math.js';
import { RepCounter, HoldTracker } from './rep-counter.js';
import { EXERCISES, repThresholds } from './exercises.js';
import { scoreRep, summarize, repSequence } from './scoring.js';

const WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
const MIN_VISIBILITY = 0.5;
const MAX_VIEW_ANGLE = 60; // 拍攝角度偏離正側面超過這個值才提醒側身（不擋計次）
const READY_HOLD_MS = 1000; // 在框內擺好預備姿勢要維持多久才開始計次
const INVALID_CANCEL_MS = 500; // 離開框或姿勢不對超過這麼久，丟掉進行中的這一下
const INVALID_PAUSE_MS = 3000; // 超過這麼久就暫停，要重新進框擺好姿勢才繼續
const GUIDE_MIN_GAP_MS = 2500; // 語音引導最短間隔，避免一直講
const GUIDE_REPEAT_MS = 8000; // 同一句引導多久重複一次
const TEMPLATE_REPS = 3; // 錄製標準動作要做幾下
const HOLD_FEEDBACK_MS = 1000; // 棒式姿勢跑掉超過這麼久才語音提醒
const HOLD_FEEDBACK_GAP_MS = 4000; // 棒式提醒的最短間隔
const HOLD_ANNOUNCE_S = 10; // 棒式每幾秒報一次時間

const $ = (id) => document.getElementById(id);
const video = $('video');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
// 鏡頭畫面自己畫在 canvas 上，保證和骨架用同一個座標，不受各瀏覽器 <video> 縮放方式影響
const frame = $('frame');
const frameCtx = frame.getContext('2d');

let landmarkerPromise = null;
let landmarker = null;
let exerciseId = null;
let counter = null;
const hold = new HoldTracker(); // 棒式計時
let holdBadSince = null;
let holdLastFeedback = 0;
let holdNextAnnounce = HOLD_ANNOUNCE_S;
const smoother = new Smoother(0.5);
const readyTimer = new HoldTimer(READY_HOLD_MS);
const invalidCancelTimer = new HoldTimer(INVALID_CANCEL_MS);
const invalidPauseTimer = new HoldTimer(INVALID_PAUSE_MS);
let facingMode = 'environment';
let stream = null;
let rafId = null;
let lastVideoTime = -1;
let fpsFrames = 0;
let fpsSince = performance.now();
let fromFile = false;
let wakeLock = null;

// phase：idle（鏡頭還沒開）→ ready（等使用者進框擺好姿勢）→ active（計次中）
//        active 離框太久 → ready；按「結束」→ done；按「再一組」→ ready
let phase = 'idle';
let lockedSide = null;
let lastGuide = { text: '', at: 0 };
let results = []; // 這一組每一下的評分
let templates = []; // DTW 比對用的標準動作
let recording = null; // 錄製標準動作時的暫存：{ reps: [] }

// ---------- 頁面切換 ----------

function route() {
  const id = location.hash.slice(1);
  if (EXERCISES[id]) showWorkout(id);
  else showSelect();
}

function showSelect() {
  stopAll();
  exerciseId = null;
  $('page-workout').hidden = true;
  $('page-select').hidden = false;
}

function showWorkout(id) {
  const ex = EXERCISES[id];
  if (exerciseId !== id) {
    stopAll();
    exerciseId = id;
  }
  $('workout-title').textContent = ex.name;
  $('key-label').textContent = ex.keyLabel;
  // 棒式：大數字是「姿勢正確的秒數」，另一欄是正確比例；不用錄標準動作
  const isHold = ex.mode === 'hold';
  $('count-unit').textContent = isHold ? '秒' : '下';
  $('last-label').textContent = isHold ? '正確比例' : '上一下';
  $('record').hidden = isHold;
  $('tips').innerHTML = ex.tips.map((t) => `<li>${t}</li>`).join('');
  templates = loadTemplates(id);
  updateRecordButton();
  resetCounter();
  $('page-select').hidden = true;
  $('page-workout').hidden = false;
}

// ---------- 模型與鏡頭 ----------

function loadModel() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
      const options = {
        baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
        runningMode: 'VIDEO',
        numPoses: 1,
      };
      try {
        landmarker = await PoseLandmarker.createFromOptions(fileset, options);
      } catch (err) {
        // 部分手機不支援 GPU，改用 CPU
        console.warn('GPU 初始化失敗，改用 CPU', err);
        options.baseOptions.delegate = 'CPU';
        landmarker = await PoseLandmarker.createFromOptions(fileset, options);
      }
      return landmarker;
    })();
    landmarkerPromise.catch(() => {
      landmarkerPromise = null;
    });
  }
  return landmarkerPromise;
}

async function startCamera() {
  stopStream();
  stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  video.srcObject = stream;
  video.classList.toggle('mirror', facingMode === 'user');
  frame.classList.toggle('mirror', facingMode === 'user');
  canvas.classList.toggle('mirror', facingMode === 'user');
  await video.play();
}

function stopStream() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
}

// 做動作時人離手機有段距離，螢幕不能自己暗掉
async function keepScreenOn() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    }
  } catch (err) {
    console.warn('無法保持螢幕常亮', err);
  }
}

function releaseScreen() {
  if (wakeLock) wakeLock.release();
  wakeLock = null;
}

async function openSource(source) {
  const status = $('status');
  try {
    $('open-camera').disabled = true;
    status.textContent = landmarker ? '' : '載入模型中…';
    await loadModel();
    status.textContent = '開啟中…';
    if (source === 'camera') {
      fromFile = false;
      await startCamera();
    } else {
      fromFile = true;
      stopStream();
      video.srcObject = null;
      video.src = URL.createObjectURL(source);
      video.classList.remove('mirror');
      frame.classList.remove('mirror');
      canvas.classList.remove('mirror');
      await video.play();
    }
    status.textContent = '';
    $('camera-panel').hidden = true;
    $('go').disabled = false;
    $('record').disabled = false;
    keepScreenOn();
    startSet();
    checkOrientation();
    if (rafId === null) rafId = requestAnimationFrame(loop);
  } catch (err) {
    console.error(err);
    status.textContent = err.name === 'NotAllowedError' ? '沒有鏡頭權限，請在瀏覽器設定中允許。' : `啟動失敗：${err.message}`;
  } finally {
    $('open-camera').disabled = false;
  }
}

function stopAll() {
  phase = 'idle';
  stopStream();
  releaseScreen();
  if (rafId !== null) cancelAnimationFrame(rafId);
  rafId = null;
  video.pause();
  video.removeAttribute('src');
  video.srcObject = null;
  lastVideoTime = -1;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  frameCtx.clearRect(0, 0, frame.width, frame.height);
  setFrameState('');
  showHint('');
  showCenter('');
  hideSummary();
  $('camera-panel').hidden = false;
  $('go').disabled = true;
  $('record').disabled = true;
  stopRecording();
  $('status').textContent = '';
  if ('speechSynthesis' in window) speechSynthesis.cancel();
}

// 伏地挺身的框是橫的，手機直放時框會很小
function checkOrientation() {
  const ex = EXERCISES[exerciseId];
  const portrait = video.videoHeight > video.videoWidth;
  if (ex.orientation === 'landscape' && portrait) {
    flashCenter('建議把手機橫放', 2500, true);
    speak('建議把手機橫放');
  }
}

// ---------- 一組的開始與結束 ----------

function resetCounter() {
  const ex = EXERCISES[exerciseId];
  counter = new RepCounter({ downAngle: ex.downAngle ?? 0, upAngle: ex.upAngle ?? 180 });
  hold.reset();
  holdBadSince = null;
  holdLastFeedback = 0;
  holdNextAnnounce = HOLD_ANNOUNCE_S;
  smoother.reset();
  $('count').textContent = '0';
  $('last-score').textContent = '–';
  delete $('last-score').dataset.standard;
  results = [];
  $('key-angle').textContent = '–';
  $('extra').innerHTML = '';
}

function startSet() {
  resetCounter();
  phase = 'ready';
  lockedSide = null;
  readyTimer.reset();
  invalidCancelTimer.reset();
  invalidPauseTimer.reset();
  lastGuide = { text: '', at: 0 };
  showCenter('');
  hideSummary();
  setGoButton('結束');
}

function finishSet() {
  phase = 'done';
  lockedSide = null;
  showHint('');
  setFrameState('');
  stopRecording();
  readyTimer.reset();
  showCenter('');
  if (EXERCISES[exerciseId].mode === 'hold') {
    const total = Math.round(hold.totalMs / 1000), good = Math.round(hold.goodMs / 1000);
    showSummary([`維持 ${total} 秒`, `姿勢正確 ${good} 秒（${hold.percent()}%）`], []);
    speak(`維持 ${total} 秒，姿勢正確 ${good} 秒`);
  } else {
    const sum = summarize(results);
    const lines = [`完成 ${counter.count} 下`];
    if (sum.count) lines.push(`標準 ${sum.standard} 下 · 不標準 ${sum.nonStandard} 下`);
    if (sum.avg !== null) lines.push(`平均 ${sum.avg} 分`);
    if (sum.issues.length) lines.push(`扣分原因：${sum.issues.map((i) => `${i.label} ${i.times} 次`).join('、')}`);
    if (sum.topIssue) lines.push(`建議：${sum.topIssue.feedback}`);
    showSummary(lines, results);
    // 人離手機有段距離，用語音唸出重點
    let say = `完成 ${counter.count} 下`;
    if (sum.count) say += `，標準 ${sum.standard} 下，平均 ${sum.avg} 分`;
    if (sum.topIssue) say += `，建議${sum.topIssue.feedback}`;
    speak(say);
  }
  setGoButton('再一組');
}

// 有沒有做了東西：自動結束只在做過至少一下（棒式至少 1 秒）之後才觸發
function hasProgress() {
  return EXERCISES[exerciseId].mode === 'hold' ? hold.goodMs >= 1000 : counter.count > 0;
}

// 結果頁：上面是總結，下面列出每一下的分數與扣分項目
function showSummary(lines, reps) {
  const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  const head = `<div class="sum-head">${lines.map((l, i) => `<div class="${i === 0 ? 'sum-big' : ''}">${esc(l)}</div>`).join('')}</div>`;
  const rows = reps.map((r) => {
    const lost = r.parts
      .map((p) => ({ label: p.label, pts: Math.round(p.weight * (1 - p.fraction)) }))
      .filter((p) => p.pts > 0) // 扣不到 1 分的不列，避免出現「深度 −0」
      .map((p) => `${p.label} −${p.pts}`);
    if (r.dtwScore !== null) lost.push(`動作流暢度 ${r.dtwScore} 分`);
    return `<li class="${r.standard ? 'ok' : 'ng'}"><span class="sum-idx">第 ${r.index} 下</span><b>${r.score} 分</b><span class="sum-tag">${r.standard ? '標準' : '不標準'}</span><span class="sum-detail">${esc(lost.join(' · ') || '沒有扣分')}</span></li>`;
  }).join('');
  // 上方的「分數怎麼看？」按鈕：點了展開說明（只有計次的動作有每一下的分數）
  const help = rows
    ? `<button type="button" class="sum-help-btn" aria-expanded="false">分數怎麼看？</button>` +
      `<div class="sum-help" hidden>` +
      `<p><b>分數</b>：依各關節角度（深度、身體姿勢、下降速度）是否達到標準範圍評分，未達標的項目會列出扣分。</p>` +
      `<p><b>動作流暢度</b>：將本次動作的角度變化曲線與標準動作比對，反映節奏與穩定度；動作過快、停頓或起伏不均時會降低。</p>` +
      `<p><b>標準</b>：總分以角度評分為主、流暢度為輔，總分達標且沒有明顯不足的項目，才判定為標準。</p>` +
      `</div>`
    : '';
  const el = $('summary');
  el.innerHTML = help + head + (rows ? `<ol class="sum-reps">${rows}</ol>` : '');
  const btn = el.querySelector('.sum-help-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      const box = el.querySelector('.sum-help');
      box.hidden = !box.hidden;
      btn.setAttribute('aria-expanded', String(!box.hidden));
      btn.textContent = box.hidden ? '分數怎麼看？' : '收起說明';
    });
  }
  el.scrollTop = 0;
  el.hidden = false;
}

function hideSummary() {
  $('summary').hidden = true;
}

function setGoButton(label) {
  const btn = $('go');
  btn.textContent = label;
  btn.classList.toggle('stop', label === '結束');
}

// ---------- 每一幀 ----------

function loop() {
  rafId = requestAnimationFrame(loop);
  if (video.readyState < 2 || video.currentTime === lastVideoTime) return;
  lastVideoTime = video.currentTime;
  const vw = video.videoWidth, vh = video.videoHeight;
  if (canvas.width !== vw || canvas.height !== vh) {
    canvas.width = frame.width = vw;
    canvas.height = frame.height = vh;
  }
  frameCtx.drawImage(video, 0, 0, vw, vh);
  if (!landmarker) return;
  const now = performance.now();
  const result = landmarker.detectForVideo(video, now);
  handleResult(result, now);
  updateFps(now);
  if (fromFile && video.ended && (phase === 'ready' || phase === 'active')) finishSet();
}

function handleResult(result, now) {
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  const ex = EXERCISES[exerciseId];
  const box = ex.box(w, h);
  const lms = result.landmarks?.[0];
  const world = result.worldLandmarks?.[0];

  // 計次中鎖定一側，避免左右判斷跳來跳去造成角度突變
  const side = lms ? lockedSide ?? pickSide(lms) : null;
  let m = null, joints = null, place = null;
  if (lms) {
    // 正側面用 2D 像素座標算角度最準；手機沒對準側面時，2D 會變形，逐漸改用 3D 世界座標
    joints = sideJoints(lms, side, w, h);
    const view = world ? viewAngle(world) : null;
    const w3 = weight3D(view);
    m = blendMeasures(ex.measure(joints), world && ex.measure(worldJoints(world, lms, side)), w3);
    m.view = view;
    // 斜拍時多用 3D，3D 會把伸直的腿量得比較彎，所以計次門檻跟著放寬（平滑避免門檻跳動）
    const th = repThresholds(ex, smoother.update('w3', w3));
    m.upAt = th.up;
    if (counter) {
      counter.downAngle = th.down;
      counter.upAngle = th.up;
    }
    place = placement(joints, box, { axis: ex.axis, fillRange: ex.fillRange, joints: ex.boxJoints });
    $('side').textContent =
      (side === 'left' ? '偵測：左側身體' : '偵測：右側身體') + (m.view === null ? '' : ` · 拍攝角度 ${Math.round(m.view)}°`);
  }
  const visible = m && m.visibility >= MIN_VISIBILITY;
  const inBox = visible && place.status === 'ok';

  if (visible) {
    m.key = smoother.update('key', m.key);
    for (const k of Object.keys(m.extra)) m.extra[k] = smoother.update(k, m.extra[k]);
    showAngles(m);
  }

  if (phase === 'done') {
    // 看完結果再走回框內擺好預備姿勢，就自動開始下一組
    const posed = !fromFile && inBox && ex.ready(m);
    drawBox(box, posed ? 'good' : 'idle');
    if (lms) drawSkeleton(lms, side);
    if (readyTimer.update(posed, now)) startSet();
    return;
  }

  if (phase === 'ready') {
    const posed = inBox && ex.ready(m);
    const state = posed ? 'good' : inBox ? 'wait' : 'bad';
    drawBox(box, state);
    if (lms) drawSkeleton(lms, side);
    if (!inBox) drawArrow(box, place);
    setFrameState(state);
    guide(placementText(visible, place) ?? viewText(m) ?? ex.readyHint, now);

    if (readyTimer.update(posed, now)) {
      phase = 'active';
      lockedSide = side;
      counter.start();
      hold.start(now);
      invalidCancelTimer.reset();
      invalidPauseTimer.reset();
      showHint('');
      flashCenter('開始');
      speak('開始');
      lastGuide = { text: '開始', at: now };
    }
    return;
  }

  // phase === 'active'：人要在框內、姿勢合理才計次
  const ok = inBox && ex.valid(m);
  drawBox(box, ok ? 'active' : 'bad');
  if (lms) drawSkeleton(lms, side);
  if (!inBox) drawArrow(box, place);
  setFrameState(ok ? 'active' : 'bad');

  if (!ok) hold.skip(now); // 不在定位的時間不算進棒式
  if (invalidPauseTimer.update(!ok, now)) {
    counter.cancel();
    // 做完離開框（走去拿手機）超過 3 秒：自動結束並唸出總結，不用走回去按「結束」
    if (hasProgress()) {
      finishSet();
      return;
    }
    // 還沒做任何一下就離開：暫停，要重新進框擺好姿勢才繼續
    phase = 'ready';
    lockedSide = null;
    readyTimer.reset();
    speak('暫停');
    lastGuide = { text: '暫停', at: now };
    return;
  }
  if (invalidCancelTimer.update(!ok, now)) {
    counter.cancel();
    showHint(placementText(visible, place) ?? '姿勢跑掉了，這下不算');
    return;
  }
  if (!ok) return;
  showHint('');

  if (ex.mode === 'hold') {
    handleHold(ex, m, now);
    window.__app = { hold, phase, key: m.key, side, place };
    return;
  }

  const rep = counter.update(m.key, now, m.extra);
  if (rep) onRep(rep, now);
  window.__app = { counter, phase, key: m.key, extra: m.extra, side, place };
}

// 棒式：累計姿勢正確的秒數；姿勢跑掉一陣子才提醒，每 10 秒報一次時間
function handleHold(ex, m, now) {
  const good = ex.holdGood(m);
  hold.update(good, now);
  const secs = Math.floor(hold.goodMs / 1000);
  $('count').textContent = String(secs);
  $('last-score').textContent = `${hold.percent()}%`;
  if (good) {
    holdBadSince = null;
  } else {
    if (holdBadSince === null) holdBadSince = now;
    const text = ex.holdFeedback(m);
    showHint(text);
    if (now - holdBadSince >= HOLD_FEEDBACK_MS && now - holdLastFeedback >= HOLD_FEEDBACK_GAP_MS) {
      speak(text);
      holdLastFeedback = now;
    }
  }
  if (secs >= holdNextAnnounce) {
    speak(`${secs} 秒`);
    holdNextAnnounce += HOLD_ANNOUNCE_S;
  }
}

// 角度用 3D 算，偏一點沒關係；偏太多時另一側被擋住，關節點會不準，才提醒
function viewText(m) {
  if (m?.view > MAX_VIEW_ANGLE) return '請再側身一點，讓側面對著鏡頭';
  return null;
}

function placementText(visible, place) {
  if (!visible) return '請站進框框裡，讓全身入鏡';
  switch (place.status) {
    case 'tooClose': return '請往後退一點';
    case 'tooFar': return '請靠近鏡頭一點';
    case 'off': return '請移到框框中間';
    default: return null;
  }
}

// 畫面文字＋語音引導；語音有間隔限制，避免一直講
function guide(text, now) {
  showHint(text);
  const changed = text !== lastGuide.text;
  const gap = now - lastGuide.at;
  if ((changed && gap >= GUIDE_MIN_GAP_MS) || gap >= GUIDE_REPEAT_MS) {
    speak(text);
    lastGuide = { text, at: now };
  }
}

function onRep(rep, now) {
  const ex = EXERCISES[exerciseId];
  $('count').textContent = String(rep.index);
  lastGuide = { text: '', at: now };

  if (recording) {
    // 錄製標準動作：只收規則部分完全沒問題的那幾下，存成 DTW 模板
    const check = scoreRep(ex, rep, []);
    if (!check.standard) {
      speak(`這下不標準，不列入，${check.feedback?.feedback ?? '再做一次'}`);
      return;
    }
    recording.reps.push(repSequence(ex, rep));
    if (recording.reps.length >= TEMPLATE_REPS) {
      templates = recording.reps;
      saveTemplates(exerciseId, templates);
      stopRecording();
      updateRecordButton();
      speak('標準動作已儲存');
    } else {
      showRecording();
      speak(`收到 ${recording.reps.length} 下`);
    }
    return;
  }

  const result = scoreRep(ex, rep, templates);
  results.push({ ...result, index: rep.index });
  $('last-score').textContent = `${result.score} 分`;
  $('last-score').dataset.standard = result.standard ? 'yes' : 'no';
  speak(result.feedback ? `${rep.index}，${result.feedback.feedback}` : String(rep.index));
  window.__results = results;
}

// ---------- 標準動作（DTW 模板） ----------

// 自己錄的存在瀏覽器裡（localStorage），會取代內建的模板
function loadTemplates(id) {
  try {
    const saved = JSON.parse(localStorage.getItem(`template:${id}`));
    if (Array.isArray(saved) && saved.length) return saved;
  } catch {
    // 讀不到就用預設
  }
  // 沒錄過就用內建的資料集標準動作；沒有內建的用理想曲線；棒式（計時）不用模板
  const ex = EXERCISES[id];
  if (ex.builtinTemplates?.length) return ex.builtinTemplates;
  return ex.defaultTemplate ? [ex.defaultTemplate()] : [];
}

function saveTemplates(id, t) {
  try {
    localStorage.setItem(`template:${id}`, JSON.stringify(t));
  } catch (err) {
    console.warn('無法儲存標準動作', err);
  }
}

function hasCustomTemplate(id) {
  try {
    return !!localStorage.getItem(`template:${id}`);
  } catch {
    return false;
  }
}

function updateRecordButton() {
  $('record').textContent = recording ? '取消錄製' : hasCustomTemplate(exerciseId) ? '重錄標準' : '錄標準動作';
}

function startRecording() {
  recording = { reps: [] };
  showRecording();
  updateRecordButton();
  speak(`請做 ${TEMPLATE_REPS} 下標準動作`);
}

function stopRecording() {
  recording = null;
  $('rec').hidden = true;
  if (exerciseId) updateRecordButton();
}

function showRecording() {
  $('rec').hidden = false;
  $('rec').textContent = `● 錄製標準動作 ${recording.reps.length}/${TEMPLATE_REPS}`;
}

// ---------- 畫面 ----------

const STATE_COLORS = {
  bad: '#ff5a5f',
  wait: '#ffb020',
  good: '#3ddc84',
  active: '#3ddc84',
  idle: 'rgba(255,255,255,0.5)',
};

// 整個畫面外圈變色，離手機遠也看得到
function setFrameState(state) {
  $('stage').dataset.state = state;
}

function drawBox(box, state) {
  const lw = Math.max(4, canvas.width / 120);
  ctx.save();
  ctx.strokeStyle = STATE_COLORS[state];
  ctx.lineWidth = lw;
  ctx.setLineDash(state === 'active' ? [] : [lw * 3, lw * 2]);
  ctx.strokeRect(box.x, box.y, box.w, box.h);
  ctx.restore();
}

// 大箭頭：指出要往哪個方向移動（畫面座標）
function drawArrow(box, place) {
  if (!place) return;
  let dx = place.dx, dy = place.dy;
  if (place.status !== 'off' || (dx === 0 && dy === 0)) return;
  const len = Math.hypot(dx, dy);
  dx /= len;
  dy /= len;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const size = Math.min(box.w, box.h) * 0.35;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(Math.atan2(dy, dx));
  ctx.fillStyle = 'rgba(255,90,95,0.85)';
  ctx.beginPath();
  ctx.moveTo(size, 0);
  ctx.lineTo(0, -size * 0.6);
  ctx.lineTo(0, -size * 0.25);
  ctx.lineTo(-size, -size * 0.25);
  ctx.lineTo(-size, size * 0.25);
  ctx.lineTo(0, size * 0.25);
  ctx.lineTo(0, size * 0.6);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function showAngles(m) {
  $('key-angle').textContent = `${Math.round(m.key)}°`;
  $('extra').innerHTML = Object.entries(m.extra)
    .map(([k, v]) => `<div><span>${k}</span><b>${Number.isFinite(v) ? Math.round(v) + '°' : '–'}</b></div>`)
    .join('');
}

function showHint(text) {
  $('hint').textContent = text;
}

function showCenter(text, small = false) {
  const el = $('center');
  el.textContent = text;
  el.classList.toggle('small', small);
  el.hidden = !text;
}

function flashCenter(text, ms = 800, small = false) {
  showCenter(text, small);
  setTimeout(() => {
    if ($('center').textContent === text) showCenter('');
  }, ms);
}

// 語音：
// - iPhone Safari 一定要在「點擊」裡先講過一次，之後從畫面迴圈呼叫才會有聲音（unlockSpeech）
// - 指定中文語音，避免手機預設用英文語音唸中文而沒聲音
// - Chrome 在 cancel() 後立刻 speak() 有時會被吃掉，所以稍微延後
let zhVoice = null;
function pickVoice() {
  const vs = speechSynthesis.getVoices();
  zhVoice =
    vs.find((v) => /zh[-_]TW/i.test(v.lang)) ??
    vs.find((v) => /zh[-_](HK|Hant)/i.test(v.lang)) ??
    vs.find((v) => /^zh/i.test(v.lang)) ??
    null;
}
if ('speechSynthesis' in window) {
  pickVoice();
  speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
}

function utter(text) {
  const u = new SpeechSynthesisUtterance(text);
  u.lang = zhVoice?.lang ?? 'zh-TW';
  if (zhVoice) u.voice = zhVoice;
  return u;
}

let speechUnlocked = false;
function unlockSpeech() {
  if (speechUnlocked || !('speechSynthesis' in window) || !$('voice').checked) return;
  speechUnlocked = true;
  const u = utter('語音已開啟');
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

function speak(text) {
  if (!$('voice').checked || !('speechSynthesis' in window)) return;
  const u = utter(text);
  if (speechSynthesis.speaking || speechSynthesis.pending) {
    speechSynthesis.cancel();
    setTimeout(() => speechSynthesis.speak(u), 60);
  } else {
    speechSynthesis.resume();
    speechSynthesis.speak(u);
  }
}

function updateFps(now) {
  fpsFrames += 1;
  if (now - fpsSince >= 1000) {
    $('fps').textContent = `· ${Math.round((fpsFrames * 1000) / (now - fpsSince))} FPS`;
    fpsFrames = 0;
    fpsSince = now;
  }
}

const BONES = [
  ['Shoulder', 'Elbow'], ['Elbow', 'Wrist'], ['Shoulder', 'Hip'], ['Hip', 'Knee'],
  ['Knee', 'Ankle'], ['Ankle', 'Heel'], ['Heel', 'FootIndex'], ['Ankle', 'FootIndex'], ['Ear', 'Shoulder'],
];
const IDX = {
  Ear: [7, 8], Shoulder: [11, 12], Elbow: [13, 14], Wrist: [15, 16], Hip: [23, 24],
  Knee: [25, 26], Ankle: [27, 28], Heel: [29, 30], FootIndex: [31, 32],
};

function drawSkeleton(lms, activeSide) {
  const w = canvas.width, h = canvas.height;
  const lw = Math.max(2, w / 200);
  for (const side of ['left', 'right']) {
    const i = side === 'left' ? 0 : 1;
    const active = side === activeSide;
    ctx.strokeStyle = active ? '#3ddc84' : 'rgba(255,255,255,0.6)';
    ctx.lineWidth = active ? lw * 1.6 : lw;
    for (const [a, b] of BONES) {
      const p = lms[IDX[a][i]], q = lms[IDX[b][i]];
      ctx.beginPath();
      ctx.moveTo(p.x * w, p.y * h);
      ctx.lineTo(q.x * w, q.y * h);
      ctx.stroke();
    }
    if (active) {
      ctx.fillStyle = '#ffffff';
      for (const name of Object.keys(IDX)) {
        const p = lms[IDX[name][i]];
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, lw * 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

// ---------- 事件 ----------

// 手機橫放時網址列會佔掉很多高度，支援的瀏覽器（Android Chrome）進入全螢幕；iPhone Safari 不支援就略過
function enterFullscreen() {
  const el = document.documentElement;
  if (document.fullscreenElement || !el.requestFullscreen) return;
  el.requestFullscreen({ navigationUI: 'hide' }).catch(() => {});
}
function exitFullscreen() {
  if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
}

document.querySelectorAll('.card').forEach((card) =>
  card.addEventListener('click', () => {
    enterFullscreen();
    unlockSpeech();
    location.hash = card.dataset.exercise;
    // 在點擊事件裡直接開鏡頭，iOS 才會允許
    showWorkout(card.dataset.exercise);
    openSource('camera');
  }),
);
$('back').addEventListener('click', () => {
  exitFullscreen();
  location.hash = '';
});
$('open-camera').addEventListener('click', () => {
  enterFullscreen();
  unlockSpeech();
  openSource('camera');
});
$('file').addEventListener('change', (e) => {
  const f = e.target.files?.[0];
  if (f) openSource(f);
  e.target.value = '';
});
$('go').addEventListener('click', () => {
  if (phase === 'done') {
    startSet();
    if (fromFile) {
      video.currentTime = 0;
      video.play();
    }
  } else if (phase === 'ready' || phase === 'active') {
    finishSet();
  }
});
$('record').addEventListener('click', () => {
  if (recording) {
    stopRecording();
    return;
  }
  if (phase === 'done') startSet();
  startRecording();
});
$('flip').addEventListener('click', async () => {
  facingMode = facingMode === 'environment' ? 'user' : 'environment';
  if (stream) {
    try {
      await startCamera();
    } catch (err) {
      console.error(err);
    }
  }
});
// 切到別的 App 再回來時，螢幕常亮會被取消，要重新要求
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && phase !== 'idle') keepScreenOn();
});
window.addEventListener('hashchange', route);

if (!window.isSecureContext) {
  $('model-status').textContent = '需要 HTTPS 才能開啟鏡頭（本機測試請用 localhost）。';
}
// 在選動作的時候就先載入模型，進到錄影頁比較快
loadModel().catch((err) => {
  console.error(err);
  $('model-status').textContent = `模型載入失敗：${err.message}`;
});
route();
$('voice').addEventListener('change', () => {
  speechUnlocked = false;
  unlockSpeech();
});
