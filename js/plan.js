// 訓練菜單（試用）：依目標與時間，從四個動作排出今天的菜單；做完依分數調整下次的量。
// 這個檔案只有純函式，不碰畫面，方便測試（tests/plan.test.mjs）。

export const GOALS = {
  beginner: {
    label: '入門',
    desc: '次數少、休息久，先把動作做對',
    reps: { squat: 8, lunge: 8, pushup: 6 },
    holdSec: 20,
    rest: 60,
  },
  muscle: {
    label: '增肌',
    desc: '次數多、組數多，練到有點累',
    reps: { squat: 12, lunge: 12, pushup: 10 },
    holdSec: 40,
    rest: 75,
  },
  maintain: {
    label: '維持',
    desc: '中等強度，休息短一點',
    reps: { squat: 10, lunge: 10, pushup: 8 },
    holdSec: 30,
    rest: 45,
  },
};

export const MINUTES = [10, 20, 30];

// 先做手機直放的（深蹲、弓箭步），再做橫放的（伏地挺身、棒式），中途只要轉一次手機
export const ORDER = ['squat', 'lunge', 'pushup', 'plank'];

const SEC_PER_REP = { squat: 3, lunge: 4, pushup: 3 };
const SETUP_SEC = 15; // 每組進框、擺好預備姿勢的時間
const SWITCH_SEC = 30; // 換動作（可能要轉手機）的時間
const MAX_SETS = 5;

// 調整等級：每升一級，計次動作 +2 下、棒式 +10 秒
export const LEVEL_RANGE = [-3, 5];
const REP_STEP = 2;
const HOLD_STEP = 10;
const MIN_REPS = 4;
const MIN_HOLD = 10;

export const isHold = (id) => id === 'plank';

export function targetFor(id, goal, level = 0) {
  const g = GOALS[goal];
  if (isHold(id)) return Math.max(MIN_HOLD, g.holdSec + HOLD_STEP * level);
  return Math.max(MIN_REPS, g.reps[id] + REP_STEP * level);
}

function setSeconds(id, target) {
  return SETUP_SEC + (isHold(id) ? target : target * SEC_PER_REP[id]);
}

// 估算一份菜單要多久（秒）：每組時間 + 組間休息 + 換動作時間
export function estimateSeconds(blocks, rest) {
  let total = 0;
  let sets = 0;
  for (const b of blocks) {
    if (!b.sets) continue;
    total += b.sets * setSeconds(b.id, b.target) + SWITCH_SEC;
    sets += b.sets;
  }
  return total + Math.max(0, sets - 1) * rest;
}

// 排菜單：每個動作先一組，時間還夠就輪流加組，直到下一組會超過時間
// 回傳 { goal, minutes, rest, blocks: [{ id, sets, target }], seconds }
export function buildPlan(goal, minutes, levels = {}) {
  const g = GOALS[goal];
  const blocks = ORDER.map((id) => ({ id, sets: 1, target: targetFor(id, goal, levels[id] ?? 0) }));
  const limit = minutes * 60;
  let added = true;
  while (added) {
    added = false;
    for (const b of blocks) {
      if (b.sets >= MAX_SETS) continue;
      b.sets += 1;
      if (estimateSeconds(blocks, g.rest) <= limit) {
        added = true;
      } else {
        b.sets -= 1;
      }
    }
  }
  return { goal, minutes, rest: g.rest, blocks, seconds: estimateSeconds(blocks, g.rest) };
}

// 把菜單攤平成一組一組的步驟，依序帶著做
export function planSteps(plan) {
  const steps = [];
  for (const b of plan.blocks) {
    for (let s = 1; s <= b.sets; s++) steps.push({ id: b.id, set: s, sets: b.sets, target: b.target, rest: plan.rest });
  }
  return steps;
}

// 一組做得如何：done 是完成的次數（棒式是姿勢正確的秒數）
export function setCompletion(rec) {
  if (!rec.target) return 0;
  return Math.min(1, rec.done / rec.target);
}

// 今天的總結：完成度、平均分數、最常出錯的地方（前 3 名）
// records: [{ id, target, done, scores: [..], percent (棒式), issues: { 文字: 次數或秒數 } }]
export function sessionSummary(records, plannedSteps) {
  const planned = plannedSteps ?? records.length;
  const completion = planned ? Math.round((100 * records.reduce((s, r) => s + setCompletion(r), 0)) / planned) : 0;
  const scores = records.flatMap((r) => r.scores ?? []);
  const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const tally = {};
  for (const r of records) {
    for (const [text, n] of Object.entries(r.issues ?? {})) {
      const key = `${r.id}|${text}`;
      tally[key] = (tally[key] ?? 0) + n;
    }
  }
  const issues = Object.entries(tally)
    .map(([key, n]) => {
      const [id, text] = key.split('|');
      return { id, text, n, unit: isHold(id) ? '秒' : '下' };
    })
    .filter((i) => i.n > 0)
    .sort((a, b) => b.n - a.n)
    .slice(0, 3);
  return { completion, avg, issues, sets: records.length, planned };
}

// 依今天的表現決定下次的等級：做滿而且大多標準就加量；明顯做不完或標準的不到一半就減量
export function adjustLevels(records, levels = {}) {
  const byId = {};
  for (const r of records) (byId[r.id] ??= []).push(r);
  const next = { ...levels };
  const changes = [];
  for (const [id, recs] of Object.entries(byId)) {
    const completion = recs.reduce((s, r) => s + setCompletion(r), 0) / recs.length;
    // 動作品質：計次動作看「標準」的比例，棒式看姿勢正確的時間比例（都是 0–100）
    let quality;
    if (isHold(id)) {
      const ps = recs.map((r) => r.percent).filter(Number.isFinite);
      quality = ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
    } else {
      const n = recs.reduce((s, r) => s + (r.scores?.length ?? 0), 0);
      const std = recs.reduce((s, r) => s + (r.standard ?? 0), 0);
      quality = n ? (100 * std) / n : null;
    }
    let delta = 0;
    if (completion >= 1 && quality !== null && quality >= 80) delta = 1;
    else if (completion < 0.7 || (quality !== null && quality < 50)) delta = -1;
    const before = levels[id] ?? 0;
    const after = Math.min(LEVEL_RANGE[1], Math.max(LEVEL_RANGE[0], before + delta));
    next[id] = after;
    if (after !== before) changes.push({ id, delta: after - before, step: isHold(id) ? HOLD_STEP : REP_STEP, unit: isHold(id) ? '秒' : '下' });
    else changes.push({ id, delta: 0, step: 0, unit: isHold(id) ? '秒' : '下' });
  }
  return { levels: next, changes };
}
