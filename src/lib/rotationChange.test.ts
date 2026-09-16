// ローテーションが日中に入れ替わった日の回帰テスト。
//
// 2026-09-16（ランクシーズン切り替え）に実際に起きたことを、Actions のログに
// 残っている観測列そのままで再生する。壊れた投稿は Storm Point を含む1日分だったが、
// その Storm Point はこの日 API が一度も返していない。記録から復元した循環順が
// 実測を上書きして出てきたものだった。
//
// ログの出典:
//   9/15 23:05 JST  runs/34979335616   E-District (21:30) / World's Edge (02:00)
//   9/16 03:40 JST  runs/35008889559   World's Edge (02:00) / Olympus (06:30)
//   9/16 06:53 JST  runs/35028104939   Olympus (06:30) / Broken Moon (11:00)
//   9/16 11:56 JST  runs/35049904267   Broken Moon (11:00) / World's Edge (15:30)  ← 壊れた回

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { RankedRotation, RotationSlot } from './apexApi.ts';
import { emptyMemory, parseMemory } from './memory.ts';
import type { Memory } from './memory.ts';
import { buildScheduleMessage } from './messages.ts';
import { buildDaySchedule, jstDayStart, recordSlots, resolveCycle } from './rotation.ts';

const DAY_START = jstDayStart(Date.UTC(2026, 8, 16, 3, 0)); // 2026-09-16 00:00 JST
const SLOT_MS = 270 * 60_000; // ログの実測値（4.5時間）

// この日の枠の格子。API の start / end はこの通りに返っていた。
const AT: Record<string, number> = {
  '21:30': -150, '02:00': 120, '06:30': 390, '11:00': 660, '15:30': 930, '20:00': 1200,
};

function slot(map: string, at: string): RotationSlot {
  const startMs = DAY_START + AT[at] * 60_000;
  return { map, startMs, endMs: startMs + SLOT_MS };
}

const HEADER = '今日のランクマップ 9/16(水)';
const PARTIAL = '※確認中のため、ここまで';

// postSchedule のうち、記録・導出・文面の組み立てだけを取り出したもの。
// 記録はキャッシュと同じく JSON を経由させる（今回の不具合はこの往復で起きた）。
function runOnce(
  memory: Memory,
  rotation: RankedRotation,
  nowMs: number,
  configured: string[] = [],
): { memory: Memory; message: string; cycle: string[] | null } {
  const measured = recordSlots(
    memory.measured,
    rotation.next === null ? [rotation.current] : [rotation.current, rotation.next],
    nowMs,
  );
  const cycle = resolveCycle(measured, configured)?.cycle ?? null;
  const schedule = buildDaySchedule({ rotation, recorded: measured, cycle, dayStartMs: DAY_START });
  const message = buildScheduleMessage(schedule.slots, DAY_START, schedule.partial);
  const next: Memory = { measured, lastMessage: message, nextCheckMs: rotation.current.endMs };
  return { memory: parseMemory(JSON.parse(JSON.stringify(next))), message, cycle };
}

const at = (hhmm: string) => DAY_START + (AT[hhmm] + 30) * 60_000; // 枠開始の30分後に実行した想定

// 実際に走った4回＋その日の夕方に走るはずの1回。
const TIMELINE: Array<{ label: string; rotation: RankedRotation; nowMs: number }> = [
  { label: '9/15 23:05', rotation: { current: slot('E-District', '21:30'), next: slot("World's Edge", '02:00') }, nowMs: at('21:30') },
  { label: '9/16 03:40', rotation: { current: slot("World's Edge", '02:00'), next: slot('Olympus', '06:30') }, nowMs: at('02:00') },
  { label: '9/16 06:53', rotation: { current: slot('Olympus', '06:30'), next: slot('Broken Moon', '11:00') }, nowMs: at('06:30') },
  { label: '9/16 11:56', rotation: { current: slot('Broken Moon', '11:00'), next: slot("World's Edge", '15:30') }, nowMs: at('11:00') },
  { label: '9/16 夕方', rotation: { current: slot("World's Edge", '15:30'), next: slot('Olympus', '20:00') }, nowMs: at('15:30') },
];

function replay(
  upTo: number,
  configured: string[] = [],
): { memory: Memory; message: string; cycle: string[] | null } {
  let state = { memory: emptyMemory(), message: '', cycle: null as string[] | null };
  for (const step of TIMELINE.slice(0, upTo)) {
    state = runOnce(state.memory, step.rotation, step.nowMs, configured);
  }
  return state;
}

// 新シーズンの並び。人が KNOWN_ROTATION / RANKED_ROTATION に入れる想定の値。
const NEW_CONFIG = ["World's Edge", 'Olympus', 'Broken Moon'];
// 前シーズンの並び。入れっぱなしで古くなった設定。
const STALE_CONFIG = ["World's Edge", 'Storm Point', 'E-District'];

const FULL_DAY = [
  HEADER,
  '21:30-02:00 Eディストリクト',
  '02:00-06:30 ワールズエッジ',
  '06:30-11:00 オリンパス',
  '11:00-15:30 ブロークンムーン',
  '15:30-20:00 ワールズエッジ',
  '20:00-00:30 オリンパス',
].join('\n');

describe('2026-09-16 ローテーション入れ替わり', () => {
  test('実測した枠だけが増えていき、間違った枠は一度も出ない', () => {
    // 2回目（03:40）: 実測3枠。当時は6枠出して 11:00-15:30 を外していた。
    assert.equal(replay(2).message, [
      HEADER,
      '21:30-02:00 Eディストリクト',
      '02:00-06:30 ワールズエッジ',
      '06:30-11:00 オリンパス',
      PARTIAL,
    ].join('\n'));

    // 3回目（06:53）: 実測4枠。
    assert.equal(replay(3).message, [
      HEADER,
      '21:30-02:00 Eディストリクト',
      '02:00-06:30 ワールズエッジ',
      '06:30-11:00 オリンパス',
      '11:00-15:30 ブロークンムーン',
      PARTIAL,
    ].join('\n'));

    // 4回目（11:56）: 壊れていた回。実測5枠が出るだけで、Storm Point は現れない。
    assert.equal(replay(4).message, [
      HEADER,
      '21:30-02:00 Eディストリクト',
      '02:00-06:30 ワールズエッジ',
      '06:30-11:00 オリンパス',
      '11:00-15:30 ブロークンムーン',
      '15:30-20:00 ワールズエッジ',
      PARTIAL,
    ].join('\n'));
  });

  test('一周ぶん実測がそろうと循環順が読め、1日分に戻る', () => {
    const { message, cycle } = replay(5);
    assert.deepEqual(cycle, ['Broken Moon', "World's Edge", 'Olympus'], '新シーズンの並び');
    assert.equal(message, [
      HEADER,
      '21:30-02:00 Eディストリクト',   // 前シーズンの枠。実測なので書き換わらない
      '02:00-06:30 ワールズエッジ',
      '06:30-11:00 オリンパス',
      '11:00-15:30 ブロークンムーン',
      '15:30-20:00 ワールズエッジ',
      '20:00-00:30 オリンパス',
      // ※注記なし = 1日ぶん埋まっている
    ].join('\n'));
  });

  test('この日の投稿に Storm Point が現れない', () => {
    // 壊れた投稿の正体。API は一度も返しておらず、保存してあった並びが出所だった。
    for (let upTo = 1; upTo <= TIMELINE.length; upTo += 1) {
      assert.doesNotMatch(replay(upTo).message, /ストームポイント/, `${TIMELINE[upTo - 1].label} の回`);
    }
  });

  test('前シーズンの E-District は循環順に混ざらない', () => {
    assert.ok(!replay(5).cycle?.includes('E-District'));
  });

  test('過ぎた枠は、循環順が読めた後も書き換わらない', () => {
    // 循環順 [Broken Moon, World's Edge, Olympus] だけで 21:30 の枠を外挿すると
    // ブロークンムーンになる。実測の Eディストリクトが優先されること。
    const { memory, cycle } = replay(5);
    const withoutRecord = buildDaySchedule({
      rotation: TIMELINE[4].rotation,
      recorded: [],
      cycle,
      dayStartMs: DAY_START,
    });
    assert.equal(withoutRecord.slots[0].map, 'Broken Moon', '記録が無ければ外挿でこうなる');
    assert.equal(memory.measured[0].map, 'E-District', '記録が残っていれば実測が勝つ');
  });
});

describe('2026-09-16 既知の並びを設定してある場合', () => {
  test('2回目（03:40）の時点で、1日分がすべて正しく出る', () => {
    // 実測3枠 + 設定からの外挿3枠。実測が一周ぶん貯まるのを待たなくてよい。
    assert.equal(replay(2, NEW_CONFIG).message, FULL_DAY);
  });

  test('壊れていた回（11:56）も1日分が正しく出る', () => {
    assert.equal(replay(4, NEW_CONFIG).message, FULL_DAY);
  });

  test('古い設定は使われない（実測と矛盾するため）', () => {
    // これが 2026-09-16 の事故の中身。設定が古いときは外挿せず実測だけを出す。
    for (let upTo = 2; upTo <= TIMELINE.length; upTo += 1) {
      const { message } = replay(upTo, STALE_CONFIG);
      assert.doesNotMatch(message, /ストームポイント/, `${TIMELINE[upTo - 1].label} の回`);
      assert.equal(message, replay(upTo).message, '設定が無いときと同じ出力になる');
    }
  });

  test('設定が古くても、実測が貯まれば実測側で1日分に戻る', () => {
    const { message, cycle } = replay(5, STALE_CONFIG);
    assert.deepEqual(cycle, ['Broken Moon', "World's Edge", 'Olympus']);
    assert.equal(message, FULL_DAY);
  });
});
