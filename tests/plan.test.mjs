import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, MINUTES, buildPlan, planSteps, sessionSummary, adjustLevels, targetFor, LEVEL_RANGE } from '../js/plan.js';

test('buildPlan：每種目標和時間都排得出四個動作，而且不超過時間', () => {
  for (const goal of Object.keys(GOALS)) {
    for (const minutes of MINUTES) {
      const p = buildPlan(goal, minutes);
      assert.deepEqual(p.blocks.map((b) => b.id), ['squat', 'lunge', 'pushup', 'plank']);
      assert.ok(p.blocks.every((b) => b.sets >= 1 && b.sets <= 5));
      assert.ok(p.seconds <= minutes * 60, `${goal} ${minutes} 分鐘排了 ${p.seconds} 秒`);
    }
  }
});

test('buildPlan：時間越長組數越多', () => {
  const sets = (m) => buildPlan('maintain', m).blocks.reduce((n, b) => n + b.sets, 0);
  assert.ok(sets(10) < sets(20) && sets(20) < sets(30));
});

test('buildPlan：增肌每組次數比入門多', () => {
  const a = buildPlan('beginner', 20).blocks.find((b) => b.id === 'squat');
  const b = buildPlan('muscle', 20).blocks.find((b) => b.id === 'squat');
  assert.ok(b.target > a.target);
});

test('targetFor：等級調整與下限', () => {
  assert.equal(targetFor('squat', 'beginner', 1), targetFor('squat', 'beginner', 0) + 2);
  assert.equal(targetFor('plank', 'beginner', 1), targetFor('plank', 'beginner', 0) + 10);
  assert.ok(targetFor('pushup', 'beginner', -10) >= 4);
  assert.ok(targetFor('plank', 'beginner', -10) >= 10);
});

test('planSteps：照動作順序攤平成一組一組', () => {
  const p = buildPlan('beginner', 20);
  const steps = planSteps(p);
  assert.equal(steps.length, p.blocks.reduce((n, b) => n + b.sets, 0));
  assert.equal(steps[0].id, 'squat');
  assert.equal(steps[0].set, 1);
  assert.equal(steps.at(-1).id, 'plank');
  assert.equal(steps.at(-1).set, steps.at(-1).sets);
});

const rec = (id, target, done, scores, issues = {}, percent) => ({ id, target, done, scores, standard: scores.filter((x) => x >= 80).length, issues, percent });

test('sessionSummary：完成度、平均分數、最常出錯', () => {
  const records = [
    rec('squat', 10, 10, [90, 80], { 再蹲低一點: 2 }),
    rec('squat', 10, 5, [70], { 再蹲低一點: 1, 胸口挺起來: 1 }),
    rec('plank', 30, 30, [], { '核心收緊，不要塌腰': 5 }, 90),
  ];
  const s = sessionSummary(records, 4);
  assert.equal(s.completion, Math.round((100 * (1 + 0.5 + 1)) / 4));
  assert.equal(s.avg, 80);
  assert.equal(s.issues[0].text, '核心收緊，不要塌腰');
  assert.equal(s.issues[0].unit, '秒');
  assert.equal(s.issues[1].text, '再蹲低一點');
  assert.equal(s.issues[1].n, 3);
});

test('adjustLevels：做滿且大多標準加量、做不完減量、其他維持', () => {
  const { levels, changes } = adjustLevels(
    [
      rec('squat', 10, 10, [90, 92]),
      rec('pushup', 8, 3, [80]),
      rec('lunge', 10, 10, [75, 90]),
      rec('plank', 30, 30, [], {}, 95),
    ],
    { pushup: 1 },
  );
  assert.equal(levels.squat, 1);
  assert.equal(levels.pushup, 0);
  assert.equal(levels.lunge, 0);
  assert.equal(levels.plank, 1);
  assert.equal(changes.find((c) => c.id === 'lunge').delta, 0);
});

test('adjustLevels：等級有上下限', () => {
  const { levels } = adjustLevels([rec('squat', 10, 10, [99])], { squat: LEVEL_RANGE[1] });
  assert.equal(levels.squat, LEVEL_RANGE[1]);
});
