// 文面の組み立てテスト。X(Twitter) の 280 カウントに収める分岐が本命。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import type { RotationSlot } from './apexApi.ts';
import {
  buildScheduleMessage,
  mapLabel,
  twitterWeight,
  TEXT,
  TWITTER_LIMIT,
} from './messages.ts';
import { jstDayStart } from './rotation.ts';

const DAY_START = jstDayStart(Date.UTC(2026, 8, 16, 3, 0)); // 2026-09-16 00:00 JST

function slots(maps: string[], slotMinutes: number): RotationSlot[] {
  const slotMs = slotMinutes * 60_000;
  return maps.map((map, i) => ({
    map,
    startMs: DAY_START + i * slotMs,
    endMs: DAY_START + (i + 1) * slotMs,
  }));
}

describe('mapLabel', () => {
  test('登録済みのマップは日本語で返す', () => {
    assert.equal(mapLabel("World's Edge"), 'ワールズエッジ');
  });

  test('未登録のマップは英語のまま返す（投稿を落とさない）', () => {
    assert.equal(mapLabel('New Map'), 'New Map');
  });
});

describe('twitterWeight', () => {
  test('ラテン文字は1、日本語は2で数える', () => {
    assert.equal(twitterWeight('abc'), 3);
    assert.equal(twitterWeight('あいう'), 6);
    assert.equal(twitterWeight('21:30-02:00'), 11);
  });
});

describe('buildScheduleMessage', () => {
  test('1日分を時間帯レンジで出す', () => {
    const message = buildScheduleMessage(slots(["World's Edge", 'Olympus'], 270), DAY_START, false);
    assert.equal(
      message,
      ['今日のランクマップ 9/16(水)', '00:00-04:30 ワールズエッジ', '04:30-09:00 オリンパス'].join('\n'),
    );
  });

  test('判別中は注記を足す', () => {
    const message = buildScheduleMessage(slots(['Olympus'], 270), DAY_START, true);
    assert.ok(message.endsWith(TEXT.partialNote));
  });

  test('280 を超える長さなら終了時刻を落とした短縮形へ切り替える', () => {
    // 枠長が短いシーズン（150分 = 1日10枠）を想定する。
    const message = buildScheduleMessage(
      slots(Array.from({ length: 10 }, () => 'Broken Moon'), 150),
      DAY_START,
      false,
    );
    assert.match(message, /^00:00 ブロークンムーン$/m, '短縮形では開始時刻だけ');
    assert.match(message, /（01:00まで）$/, '最終行だけ終了時刻を補う');
    assert.ok(twitterWeight(message) <= TWITTER_LIMIT, `X換算=${twitterWeight(message)}`);
  });

  test('短縮形でも 280 に収まらない長さがあることを記録しておく', () => {
    // 既知の限界。短縮形は「レンジをやめる」だけで、行数そのものは減らせない。
    // 90分枠（1日16枠）までいくと、どちらの形でも 280 を超える。
    // 投稿先は Discord なので今は実害が無いが、X へ流す場合はここで落ちる。
    const message = buildScheduleMessage(
      slots(Array.from({ length: 16 }, () => 'Broken Moon'), 90),
      DAY_START,
      false,
    );
    assert.match(message, /^00:00 ブロークンムーン$/m, '短縮形にはなっている');
    assert.ok(twitterWeight(message) > TWITTER_LIMIT, 'それでも収まらない');
  });

  test('枠が無くても見出しだけは出す（例外にしない）', () => {
    assert.equal(buildScheduleMessage([], DAY_START, false), '今日のランクマップ 9/16(水)');
  });
});
