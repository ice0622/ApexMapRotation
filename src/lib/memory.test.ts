// 記録の復元テスト。
//
// 判定は1つに尽きる: 覚えていなかったことを、覚えていたことに格上げしていないか。
// 2026-09-16 の誤投稿はここで「判別中」を「記録なし」と読み、コードの初期値へ
// 差し替えたのが発端だった。いまは解釈を保存しないので、復元するのは実測枠だけになる。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, rm } from 'node:fs/promises';

import { emptyMemory, MEMORY_PATH, parseMemory, writeMemory, readMemory } from './memory.ts';
import type { Memory } from './memory.ts';

// JSON へ書いて読み直す。キャッシュ経由の往復と同じ経路を通す。
function roundTrip(memory: Memory): Memory {
  return parseMemory(JSON.parse(JSON.stringify(memory)));
}

const slot = (map: string, startMs: number) => ({ map, startMs, endMs: startMs + 270 * 60_000 });

describe('parseMemory', () => {
  test('実測枠をそのまま読み戻せる', () => {
    const saved: Memory = {
      measured: [slot('Olympus', 1_758_000_000_000), slot('Broken Moon', 1_758_016_200_000)],
      lastMessage: '今日のランクマップ',
      nextCheckMs: 1_758_032_400_000,
    };
    assert.deepEqual(roundTrip(saved), saved);
  });

  test('記録が空でも空のまま戻る（初期値で埋めない）', () => {
    assert.deepEqual(roundTrip(emptyMemory()), emptyMemory());
  });

  test('実測枠は開始時刻の順に並べ直す', () => {
    const restored = parseMemory({
      measured: [slot('B', 2_000_000_000_000), slot('A', 1_000_000_000_000)],
    });
    assert.deepEqual(restored.measured.map((s) => s.map), ['A', 'B']);
  });

  test('旧フォーマット（cycle / cycleState）は無視して空から始める', () => {
    // 実装を入れ替えた直後、キャッシュには旧形式が残っている。
    // 読めない記録を「読めた」ことにして古いマップ名を復活させてはいけない。
    for (const legacy of [
      { cycle: ["World's Edge", 'Storm Point', 'E-District'], observed: {}, provisional: false },
      { cycleState: { kind: 'known', cycle: ["World's Edge", 'Storm Point'], provisional: false } },
    ]) {
      const restored = parseMemory({ ...legacy, lastMessage: '前回の文面', nextCheckMs: 123 });
      assert.deepEqual(restored.measured, [], JSON.stringify(legacy));
      // 並び以外は読めるので捨てない（同じ文面の再投稿を防ぐため）。
      assert.equal(restored.lastMessage, '前回の文面');
      assert.equal(restored.nextCheckMs, 123);
    }
  });

  test('形の合わない枠だけを落とし、残りは使う', () => {
    const restored = parseMemory({
      measured: [
        slot('正しい', 1_000_000_000_000),
        { map: '', startMs: 1, endMs: 2 },
        { map: '終了が開始より前', startMs: 100, endMs: 50 },
        { map: '時刻が数値でない', startMs: '100', endMs: 200 },
        { map: '時刻が欠けている' },
        null,
        'not-an-object',
      ],
    });
    assert.deepEqual(restored.measured.map((s) => s.map), ['正しい']);
  });

  test('壊れた値でも例外を投げず、何も覚えていない状態で始める', () => {
    for (const raw of [null, undefined, 42, 'text', {}, { measured: 'not-an-array' }]) {
      assert.deepEqual(parseMemory(raw), emptyMemory(), `入力: ${JSON.stringify(raw)}`);
    }
  });

  test('nextCheckMs が数値でなければ 0（＝すぐ確認する）に倒す', () => {
    for (const value of ['123', null, NaN, Infinity, undefined]) {
      assert.equal(parseMemory({ nextCheckMs: value }).nextCheckMs, 0);
    }
  });
});

describe('readMemory / writeMemory', () => {
  // 開発者のローカルキャッシュを壊さないよう、生のファイルごと退避して戻す。
  async function withSavedCache(body: () => Promise<void>): Promise<void> {
    const before = await readFile(MEMORY_PATH, 'utf8').catch(() => null);
    try {
      await body();
    } finally {
      if (before === null) await rm(MEMORY_PATH, { force: true });
      else await writeFile(MEMORY_PATH, before, 'utf8');
    }
  }

  test('書いた記録をそのまま読み戻せる', async () => {
    const saved: Memory = {
      measured: [slot('Olympus', 1_758_000_000_000)],
      lastMessage: 'テスト',
      nextCheckMs: 1_700_000_000_000,
    };
    await withSavedCache(async () => {
      await writeMemory(saved);
      assert.deepEqual(await readMemory(), saved);
    });
  });

  test('記録が無ければ何も覚えていない状態で始める', async () => {
    await withSavedCache(async () => {
      await rm(MEMORY_PATH, { force: true });
      assert.deepEqual(await readMemory(), emptyMemory());
    });
  });
});
