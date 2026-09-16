// 実測枠の記録（recordSlots）、そこからの循環順の読み取り（deriveCycle）、
// 1日分の組み立て（buildDaySchedule）のテスト。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { RotationSlot } from './apexApi.ts';
import {
  buildDaySchedule,
  confirmedAdjacencies,
  deriveCycle,
  jstDateKey,
  jstDayStart,
  recordSlots,
  resolveCycle,
  DAY_MS,
  KNOWN_ROTATION,
} from './rotation.ts';

// 2026-09-16 00:00 JST。
const DAY_START = jstDayStart(Date.UTC(2026, 8, 16, 3, 0));
const SLOT_MS = 270 * 60_000; // 4.5時間

// 日の始まりからの経過分で枠を作る（負数なら前日にはみ出す枠）。
function slot(map: string, offsetMins: number, lengthMs = SLOT_MS): RotationSlot {
  const startMs = DAY_START + offsetMins * 60_000;
  return { map, startMs, endMs: startMs + lengthMs };
}

// マップ名を並べて、隙間なく連続する枠列を作る。
function run(maps: string[], firstOffsetMins = 0): RotationSlot[] {
  return maps.map((map, i) => slot(map, firstOffsetMins + i * (SLOT_MS / 60_000)));
}

// 「HH:MM マップ名」の一覧。時刻の比較を読みやすくするため。
function lines(slots: RotationSlot[]): string[] {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Tokyo',
  });
  return slots.map((s) => `${fmt.format(new Date(s.startMs))} ${s.map}`);
}

describe('jstDayStart / jstDateKey', () => {
  test('JST の 00:00 に丸める', () => {
    assert.equal(DAY_START, Date.UTC(2026, 8, 15, 15, 0));
    assert.equal(jstDayStart(DAY_START), DAY_START);
    assert.equal(jstDayStart(DAY_START + DAY_MS - 1), DAY_START);
    assert.equal(jstDayStart(DAY_START + DAY_MS), DAY_START + DAY_MS);
  });

  test('JST の日付キーを返す', () => {
    assert.equal(jstDateKey(DAY_START), '2026-09-16');
    assert.equal(jstDateKey(DAY_START + DAY_MS - 1), '2026-09-16');
    assert.equal(jstDateKey(DAY_START - 1), '2026-09-15');
  });
});

describe('recordSlots', () => {
  const now = DAY_START + 12 * 60 * 60_000;

  test('観測した枠を記録へ足し、開始時刻の順に並べる', () => {
    const recorded = recordSlots([slot('B', 270)], [slot('A', 0)], now);
    assert.deepEqual(lines(recorded), ['00:00 A', '04:30 B']);
  });

  test('同じ開始時刻は後から観測したほうで上書きする', () => {
    // API が返す値が訂正された場合に追随できること。
    const recorded = recordSlots([slot('古い', 0)], [slot('新しい', 0)], now);
    assert.deepEqual(lines(recorded), ['00:00 新しい']);
  });

  test('同じ枠を何度観測しても増えない', () => {
    let recorded: RotationSlot[] = [];
    for (let i = 0; i < 5; i += 1) recorded = recordSlots(recorded, [slot('A', 0), slot('B', 270)], now);
    assert.equal(recorded.length, 2);
  });

  test('古すぎる枠は落とす（キャッシュを膨らませない）', () => {
    const old = slot('古い', -10 * 24 * 60);
    const recorded = recordSlots([old], [slot('新しい', 0)], now);
    assert.deepEqual(lines(recorded), ['00:00 新しい']);
  });
});

describe('deriveCycle', () => {
  test('一周ぶん＋確認2枠がそろって初めて周期を認める', () => {
    // 3枠だけでは、3マップの循環なのか、たまたま3つ並んだだけなのか区別できない。
    assert.equal(deriveCycle(run(['A', 'B', 'C'])), null);
    // 1周前と同じマップが1回そろっただけでは、まだ偶然と区別できない。
    assert.equal(deriveCycle(run(['A', 'B', 'C', 'A'])), null);
    // 2回続けば周期3と認める。
    assert.deepEqual(deriveCycle(run(['A', 'B', 'C', 'A', 'B'])), ['C', 'A', 'B']);
  });

  test('周期は短いほうを採る', () => {
    assert.deepEqual(deriveCycle(run(['A', 'B', 'A', 'B', 'A'])), ['B', 'A']);
  });

  test('シーズンが変わった直後は、新しい側だけを読む', () => {
    // 2026-09-16 の実測列。先頭の E-District は前シーズンの最後の枠。
    const measured = [
      'E-District', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge", 'Olympus',
    ];
    assert.deepEqual(
      deriveCycle(run(measured, -150)),
      ['Broken Moon', "World's Edge", 'Olympus'],
      '前シーズンの E-District は循環順に入らない',
    );
    // 20:00 の Olympus を実測する前（当日11:56の時点）はまだ確認が1回ぶんしかない。
    assert.equal(deriveCycle(run(measured.slice(0, 5), -150)), null);
  });

  test('切り替わった直後で新しい並びが一周していなければ読み取らない', () => {
    // 旧 [SP, E-District, WE] から新 [WE, Olympus, BM] へ変わった途中。
    const measured = run(['Storm Point', 'E-District', "World's Edge", 'Olympus', 'Broken Moon']);
    assert.equal(deriveCycle(measured), null, '古い枠と地続きでも誤った周期を作らない');
  });

  test('記録に隙間があれば、そこより古い枠は根拠に使わない', () => {
    // 実行が間引かれて 1枠ぶん抜けた記録。隙間より前は根拠にできない。
    const gapped = [...run(['A', 'B', 'C', 'A'], 0), ...run(['B'], 5 * 270)];
    assert.equal(deriveCycle(gapped), null);
    // 隙間より後ろだけで一周＋確認がそろえば読める。
    const filled = [...run(['X'], -270), ...run(['A', 'B', 'C', 'A', 'B'], 270)];
    assert.deepEqual(deriveCycle(filled), ['C', 'A', 'B']);
  });

  test('1周に同じマップが2回出る並びは読み取らない（前提が崩れている）', () => {
    // [A, B, A, C] のような循環は今の Apex には無い。誤った周期2を返さないこと。
    assert.equal(deriveCycle(run(['A', 'B', 'A', 'C', 'A'])), null);
  });

  test('シーズン境界をまたいだ偶然の一致を周期と読まない', () => {
    // 旧 [X, Y, Z] から新 [Y, P, Q] へ変わった直後。Y が2枠前と一致するが偶然。
    assert.equal(deriveCycle(run(['X', 'Y', 'Z', 'Y'])), null);
    assert.equal(deriveCycle(run(['X', 'Y', 'Z', 'Y', 'P'])), null);
    // 新しい並びが一周＋確認ぶんそろえば読める。
    assert.deepEqual(deriveCycle(run(['X', 'Y', 'Z', 'Y', 'P', 'Q', 'Y', 'P'])), ['Q', 'Y', 'P']);
  });

  test('記録が空・1枠だけなら null', () => {
    assert.equal(deriveCycle([]), null);
    assert.equal(deriveCycle(run(['A'])), null);
  });
});

describe('buildDaySchedule', () => {
  // 02:00 の枠が current、06:30 の枠が next。
  const rotation = { current: slot("World's Edge", 120), next: slot('Olympus', 390) };
  const cycle = ["World's Edge", 'Olympus', 'Broken Moon'];

  test('実測した枠はそのまま使い、足りない枠だけ循環順で埋める', () => {
    const recorded = [slot('E-District', -150), rotation.current, rotation.next];
    const schedule = buildDaySchedule({ rotation, recorded, cycle, dayStartMs: DAY_START });

    assert.equal(schedule.partial, false);
    assert.equal(schedule.measuredCount, 3);
    assert.deepEqual(lines(schedule.slots), [
      '21:30 E-District',    // 実測（前シーズンの枠。循環順では上書きしない）
      "02:00 World's Edge",  // 実測
      '06:30 Olympus',       // 実測
      '11:00 Broken Moon',   // 外挿
      "15:30 World's Edge",  // 外挿
      '20:00 Olympus',       // 外挿
    ]);
  });

  test('実測は循環順より優先する（過ぎた枠が書き換わらない）', () => {
    // 循環順だけで組むと 21:30 は Broken Moon になるが、実測は E-District。
    const withMeasured = buildDaySchedule({
      rotation,
      recorded: [slot('E-District', -150), rotation.current, rotation.next],
      cycle,
      dayStartMs: DAY_START,
    });
    const withoutMeasured = buildDaySchedule({
      rotation,
      recorded: [rotation.current, rotation.next],
      cycle,
      dayStartMs: DAY_START,
    });
    assert.equal(lines(withMeasured.slots)[0], '21:30 E-District');
    assert.equal(lines(withoutMeasured.slots)[0], '21:30 Broken Moon');
  });

  test('循環順が読めていなければ、実測した枠だけを出す', () => {
    const schedule = buildDaySchedule({
      rotation,
      recorded: [rotation.current, rotation.next],
      cycle: null,
      dayStartMs: DAY_START,
    });
    assert.equal(schedule.partial, true);
    assert.equal(schedule.measuredCount, 2);
    assert.deepEqual(lines(schedule.slots), ["02:00 World's Edge", '06:30 Olympus']);
  });

  test('循環順が読めていなくても、貯まっている実測は全部出す', () => {
    // 2026-09-16 11:56 の状況。当日6枠のうち5枠が実測済み。
    const recorded = run(
      ['E-District', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge"],
      -150,
    );
    const schedule = buildDaySchedule({
      rotation: { current: slot('Broken Moon', 660), next: slot("World's Edge", 930) },
      recorded,
      cycle: null,
      dayStartMs: DAY_START,
    });
    assert.equal(schedule.partial, true, '20:00 の枠だけ埋められない');
    assert.deepEqual(lines(schedule.slots), [
      '21:30 E-District',
      "02:00 World's Edge",
      '06:30 Olympus',
      '11:00 Broken Moon',
      "15:30 World's Edge",
    ]);
  });

  test('今のマップが循環順に無ければ外挿しない', () => {
    const schedule = buildDaySchedule({
      rotation,
      recorded: [rotation.current, rotation.next],
      cycle: ['Broken Moon', 'Storm Point', 'E-District'],
      dayStartMs: DAY_START,
    });
    assert.equal(schedule.partial, true);
    assert.deepEqual(lines(schedule.slots), ["02:00 World's Edge", '06:30 Olympus']);
  });

  test('循環順の書き出し順が違っても同じ結果になる', () => {
    const recorded = [rotation.current, rotation.next];
    const a = buildDaySchedule({ rotation, recorded, cycle, dayStartMs: DAY_START });
    const b = buildDaySchedule({
      rotation, recorded, cycle: ['Broken Moon', ...cycle.slice(0, 2)], dayStartMs: DAY_START,
    });
    assert.deepEqual(lines(a.slots), lines(b.slots));
  });

  test('next が無くても current だけで組み立てる', () => {
    const schedule = buildDaySchedule({
      rotation: { current: rotation.current, next: null },
      recorded: [rotation.current],
      cycle,
      dayStartMs: DAY_START,
    });
    assert.equal(schedule.partial, false);
    assert.equal(schedule.measuredCount, 1);
    assert.deepEqual(lines(schedule.slots), [
      '21:30 Broken Moon',
      "02:00 World's Edge",
      '06:30 Olympus',
      '11:00 Broken Moon',
      "15:30 World's Edge",
      '20:00 Olympus',
    ]);
  });

  test('current と next で枠長が違えば警告を残す（外挿は current 基準）', () => {
    const schedule = buildDaySchedule({
      rotation: { current: rotation.current, next: slot('Olympus', 390, 120 * 60_000) },
      recorded: [rotation.current],
      cycle,
      dayStartMs: DAY_START,
    });
    assert.equal(schedule.warnings.length, 1);
    assert.match(schedule.warnings[0], /現在=270分 \/ 次=120分/);
    assert.equal(schedule.slotMinutes, 270);
  });

  test('当日にかからない枠は出さない', () => {
    const schedule = buildDaySchedule({
      rotation: { current: slot('A', 120), next: slot('B', 390) },
      // 3日前の記録が残っていても当日の表には出ない。
      recorded: [slot('古い', -3 * 24 * 60), slot('A', 120), slot('B', 390)],
      cycle: ['A', 'B'],
      dayStartMs: DAY_START,
    });
    for (const s of schedule.slots) {
      assert.ok(s.endMs > DAY_START && s.startMs < DAY_START + DAY_MS, `はみ出し: ${s.map}`);
    }
  });
});

describe('confirmedAdjacencies', () => {
  // 2026-09-16 の実測列。先頭の E-District は前シーズンの最後の枠。
  const measured = run(['E-District', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge"], -150);

  test('新しいほうから、設定が説明できる組数を数える', () => {
    // 新シーズンの並び。E-District に当たるまでの3組を説明できる。
    assert.equal(confirmedAdjacencies(["World's Edge", 'Olympus', 'Broken Moon'], measured), 3);
  });

  test('前シーズンの設定は、いちばん新しい組すら説明できない', () => {
    // 2026-09-16 に実測を上書きして誤投稿の原因になった並び。
    assert.equal(confirmedAdjacencies(["World's Edge", 'Storm Point', 'E-District'], measured), 0);
  });

  test('順序だけ違う設定も説明できない', () => {
    assert.equal(confirmedAdjacencies(["World's Edge", 'Broken Moon', 'Olympus'], measured), 0);
  });

  test('実測が current / next の2枠だけでも1組は数えられる', () => {
    const justTwo = run(['Broken Moon', "World's Edge"], 660);
    assert.equal(confirmedAdjacencies(["World's Edge", 'Olympus', 'Broken Moon'], justTwo), 1);
  });

  test('実測が無ければ0', () => {
    assert.equal(confirmedAdjacencies(["World's Edge", 'Olympus', 'Broken Moon'], []), 0);
  });
});

describe('resolveCycle', () => {
  const CONFIG = ["World's Edge", 'Olympus', 'Broken Moon'];

  test('実測から読み取れていれば、それを使う', () => {
    const measured = run(['Broken Moon', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge"]);
    const resolved = resolveCycle(measured, CONFIG);
    assert.equal(resolved?.source, 'measured');
    assert.deepEqual(resolved?.cycle, ['Olympus', 'Broken Moon', "World's Edge"]);
    assert.equal(resolved?.stale, false, '設定と同じ循環なので更新不要');
  });

  test('実測が足りなければ、検算を通った設定を使う', () => {
    const measured = run(['Broken Moon', "World's Edge"], 660);
    const resolved = resolveCycle(measured, CONFIG);
    assert.equal(resolved?.source, 'configured');
    assert.deepEqual(resolved?.cycle, CONFIG);
  });

  test('実測と矛盾する設定は使わない', () => {
    // 2026-09-16 11:56 の状況に、前シーズンの設定を与える。
    const measured = run(['E-District', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge"], -150);
    assert.equal(resolveCycle(measured, ["World's Edge", 'Storm Point', 'E-District']), null);
  });

  test('実測が1枠だけなら設定を使わない（つながりを確認できない）', () => {
    assert.equal(resolveCycle(run(['Broken Moon'], 660), CONFIG), null);
  });

  test('設定が空でも落ちない', () => {
    assert.equal(resolveCycle(run(['Broken Moon', "World's Edge"], 660), []), null);
  });

  test('実測と設定が食い違ったら、実測を採って stale を立てる', () => {
    const measured = run(['A', 'B', 'C', 'A', 'B']);
    const resolved = resolveCycle(measured, CONFIG);
    assert.equal(resolved?.source, 'measured');
    assert.equal(resolved?.stale, true, '設定の更新を促す');
  });

  test('循環の書き出し開始位置が違うだけなら stale にしない', () => {
    const measured = run(['Broken Moon', "World's Edge", 'Olympus', 'Broken Moon', "World's Edge"]);
    assert.equal(resolveCycle(measured, CONFIG)?.stale, false);
  });
});

describe('KNOWN_ROTATION', () => {
  test('循環として成り立つ長さで、重複が無い', () => {
    assert.ok(KNOWN_ROTATION.length >= 2);
    assert.equal(new Set(KNOWN_ROTATION).size, KNOWN_ROTATION.length);
  });

  test('2026-09-16 の実測をすべて説明できる', () => {
    // 03:40 / 06:53 / 11:56 の観測から確定した並び。
    const measured = run(["World's Edge", 'Olympus', 'Broken Moon', "World's Edge"], 120);
    assert.equal(confirmedAdjacencies(KNOWN_ROTATION, measured), 3);
  });
});
