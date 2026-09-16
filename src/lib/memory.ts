// ジョブが実行をまたいで覚えておくこと。
//
// リポジトリにはコミットせず Actions のキャッシュに置く。毎日変わる値なので
// コミットすると履歴が膨らむ一方、失っても数日の観測で貯め直せるためである。
//
// 覚えるのは3つ:
//   measured     … API が実測した枠。絶対時刻つきの事実で、これが唯一の一次データ
//   lastMessage  … 最後に投稿した文面。これと違う文面ができたときだけ投稿する
//   nextCheckMs  … この時刻を過ぎるまでは何も変わりようがないので API を叩かない
//
// 循環順（マップの並び）は覚えない。measured から毎回導出する。
// 解釈を保存すると「どこまでが事実だったか」が失われ、復元のときに事実と区別できなくなる。
// 2026-09-16 の誤投稿はまさにそれで、保存してあった並びが実測を上書きした。
// 導出しかしないなら、記録が古くても間違った並びが復活する経路が無い。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

import type { RotationSlot } from './apexApi.ts';

export const MEMORY_PATH = fileURLToPath(new URL('../../.cache/memory.json', import.meta.url));

export type Memory = {
  measured: RotationSlot[];
  lastMessage: string;
  nextCheckMs: number;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// 記録された枠を復元する。形が合わないものは黙って落とす。
// 中途半端に直すより落としたほうがよい。枠は毎回の実行で貯め直せるが、
// 壊れた枠を1つ通すと、それを含んだ1日分が投稿へ出てしまう。
function parseSlots(raw: unknown): RotationSlot[] {
  if (!Array.isArray(raw)) return [];
  const slots: RotationSlot[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const { map, startMs, endMs } = item as Record<string, unknown>;
    if (typeof map !== 'string' || map.length === 0) continue;
    if (!isFiniteNumber(startMs) || !isFiniteNumber(endMs) || endMs <= startMs) continue;
    slots.push({ map, startMs, endMs });
  }
  return slots.sort((a, b) => a.startMs - b.startMs);
}

// 何も覚えていない状態。
export function emptyMemory(): Memory {
  return { measured: [], lastMessage: '', nextCheckMs: 0 };
}

// JSON から復元する。ファイル読み込みと切り離してあるのは、復元の判断（どこまでを
// 「覚えていた」と認めるか）がこのモジュールで唯一まちがえると実害が出る部分で、
// そこだけをテストで固定したいからである。
export function parseMemory(raw: unknown): Memory {
  if (raw === null || typeof raw !== 'object') return emptyMemory();
  const parsed = raw as Record<string, unknown>;
  return {
    measured: parseSlots(parsed.measured),
    lastMessage: typeof parsed.lastMessage === 'string' ? parsed.lastMessage : '',
    nextCheckMs: isFiniteNumber(parsed.nextCheckMs) ? parsed.nextCheckMs : 0,
  };
}

// 記録が無い・壊れている場合は何も覚えていない状態で始める。
// ここでクラッシュさせると投稿ごと落ちるので、必ず動く形に倒す。
export async function readMemory(): Promise<Memory> {
  try {
    return parseMemory(JSON.parse(await readFile(MEMORY_PATH, 'utf8')));
  } catch {
    return emptyMemory();
  }
}

export async function writeMemory(memory: Memory): Promise<void> {
  await mkdir(dirname(MEMORY_PATH), { recursive: true });
  await writeFile(MEMORY_PATH, `${JSON.stringify(memory, null, 2)}\n`, 'utf8');
}
