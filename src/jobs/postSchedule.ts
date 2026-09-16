// Apex Legends ランクマップの「1日のスケジュール」を Discord へ投稿するジョブ。
//
// API は「今の枠」と「次の枠」しか返さない（時刻指定のクエリは無い）ので、実行のたびに
// 返ってきた枠を Actions のキャッシュへ貯め、1日分をそこから組み立てる。
// 実測した枠はそのまま使い、まだ実測していない枠だけを循環順から外挿する。
//
// 外挿に使う循環順は3段構え:
//   1. 実測が一周ぶん貯まっていれば、そこから読み取ったもの（いちばん確か）
//   2. 足りなければ、設定してある既知の並び（KNOWN_ROTATION / RANKED_ROTATION）。
//      ただし実測と矛盾しないことを検算してから使う
//   3. どちらも使えなければ外挿しない。実測できている枠だけを出す
//
// 投稿するかどうかは「組み立てた文面が前回と違うか」だけで決める。
//   同じ日・同じ内容 → 文面が同一 → 投稿しない
//   実測枠が増えた / 循環順が読めた / 日付が変わった → 文面が変わる → 投稿する
//
// cron は毎時だが、覚えている枠の終了時刻を過ぎるまでは API を叩かない。
// 結果、API 呼び出しは「枠が変わるたび＋日付が変わるとき」の1日6〜7回で済む。
//
// TypeScript のまま Node 24 で直接実行する（ネイティブ type stripping、ビルド不要）。
// 実行時の依存パッケージはゼロ。機密（APIキー・Webhook URL）は絶対にログへ出力しない。

import { appendFile } from 'node:fs/promises';

import { fetchRankedRotation } from '../lib/apexApi.ts';
import type { RankedRotation } from '../lib/apexApi.ts';
import { sendDiscordNotification } from '../lib/discord.ts';
import { readMemory, writeMemory } from '../lib/memory.ts';
import { getMockRotation } from '../lib/mockRotation.ts';
import {
  buildDaySchedule,
  jstDayStart,
  recordSlots,
  resolveCycle,
  DAY_MS,
  KNOWN_ROTATION,
} from '../lib/rotation.ts';
import { buildScheduleMessage, twitterWeight, TWITTER_LIMIT } from '../lib/messages.ts';

// API の値が壊れていても毎回叩きに行かないための下限。
const MIN_RECHECK_MS = 5 * 60_000;

type Config = {
  apiKey: string;
  webhook: string;
  knownRotation: string[];
  useMock: boolean;
  force: boolean;
  dryRun: boolean;
};

// 既知の並び。RANKED_ROTATION（リポジトリ変数）で上書きできる。
// シーズンが変わったとき、コードを直して deploy しなくても Settings から直せる。
//   RANKED_ROTATION="World's Edge,Olympus,Broken Moon"
function loadKnownRotation(): string[] {
  const override = (process.env.RANKED_ROTATION ?? '').trim();
  if (override === '') return [...KNOWN_ROTATION];
  return override.split(',').map((map) => map.trim()).filter((map) => map.length > 0);
}

function loadConfig(): Config {
  const apiKey = (process.env.APEX_API_KEY ?? '').trim();
  return {
    apiKey,
    webhook: (process.env.DISCORD_WEBHOOK_URL ?? '').trim(),
    knownRotation: loadKnownRotation(),
    // API キーが未設定なら、明示指定が無くても自動でモックにフォールバックする。
    useMock: process.env.USE_MOCK === 'true' || apiKey === '',
    force: process.env.FORCE === 'true',
    dryRun: process.env.DRY_RUN === 'true',
  };
}

// キャッシュを保存すべきかをワークフローへ伝える。
async function signalChanged(): Promise<void> {
  const out = process.env.GITHUB_OUTPUT;
  if (out) await appendFile(out, 'changed=true\n');
}

async function main(): Promise<number> {
  const cfg = loadConfig();
  console.log(`${cfg.useMock ? 'MOCK データ' : 'live API'} で実行${cfg.dryRun ? '（DRY_RUN）' : ''}`);

  const nowMs = Date.now();
  const dayStartMs = jstDayStart(nowMs);
  const memory = await readMemory();

  // 枠も日付も変わっていなければ、出す内容は前回と同じにしかならない。API を叩かない。
  if (nowMs < memory.nextCheckMs && !cfg.force) {
    const waitMins = Math.ceil((memory.nextCheckMs - nowMs) / 60_000);
    console.log(`枠も日付も変わっていません（あと約${waitMins}分）。API は叩きません。`);
    return 0;
  }

  let rotation: RankedRotation;
  try {
    rotation = cfg.useMock ? getMockRotation(dayStartMs) : await fetchRankedRotation(cfg.apiKey);
  } catch (err) {
    // 次の時間の実行で取り直せばよいので、ここでは失敗扱いにしない。
    console.error(`ローテーション取得に失敗（スキップ）: ${(err as Error).message}`);
    return 0;
  }

  // 今回返ってきた枠を記録へ取り込み、その並びから循環順を読み直す。
  // 顔ぶれが変わっていれば、新しい枠が一周ぶん貯まった時点で自動的に切り替わる。
  const measured = recordSlots(
    memory.measured,
    rotation.next === null ? [rotation.current] : [rotation.current, rotation.next],
    nowMs,
  );
  const resolved = resolveCycle(measured, cfg.knownRotation);
  if (resolved?.stale === true) {
    console.warn(
      `警告: 設定の並び [${cfg.knownRotation.join(' -> ')}] が実測と食い違っています。` +
        `実測の [${resolved.cycle.join(' -> ')}] を使います。KNOWN_ROTATION を更新してください。`,
    );
  }

  const cycle = resolved?.cycle ?? null;
  const schedule = buildDaySchedule({ rotation, recorded: measured, cycle, dayStartMs });
  for (const warning of schedule.warnings) console.warn(`警告: ${warning}`);

  const message = buildScheduleMessage(schedule.slots, dayStartMs, schedule.partial);

  // 次に確認すべき時刻。枠の終わりか日付が変わる時刻の早いほう。
  const nextCheckMs = Math.max(
    Math.min(rotation.current.endMs, dayStartMs + DAY_MS),
    nowMs + MIN_RECHECK_MS,
  );
  const nextMemory = {
    measured,
    lastMessage: memory.lastMessage,
    nextCheckMs,
  };

  console.log(
    `枠数=${schedule.slots.length}（実測${schedule.measuredCount} / 外挿${schedule.slots.length - schedule.measuredCount}） / ` +
      `枠長=${schedule.slotMinutes}分 / 記録=${measured.length}枠 / ` +
      `観測=${rotation.current.map} -> ${rotation.next?.map ?? '(next なし)'} / ` +
      `並び=${resolved === null ? '判別中' : `[${resolved.cycle.join(' -> ')}]（${resolved.source === 'measured' ? '実測から導出' : '設定・実測と一致'}）`}`,
  );

  // 出す内容が前回と同じなら投稿しない。この1行で「同じ日は1回だけ」も
  // 「顔ぶれが変わったら出し直す」も「判別中から判明したら出し直す」もまかなえる。
  if (message === memory.lastMessage && !cfg.force) {
    console.log('前回と同じ内容なので投稿しません。');
    if (!cfg.dryRun) {
      await writeMemory(nextMemory);
      await signalChanged();
    }
    return 0;
  }

  console.log(`---\n${message}\n---`);
  console.log(`X換算=${twitterWeight(message)}/${TWITTER_LIMIT}`);

  if (cfg.dryRun) {
    console.log('DRY_RUN のため送信せず、記録も更新しません。');
    return 0;
  }
  if (!cfg.webhook) {
    console.error('DISCORD_WEBHOOK_URL が未設定です。');
    return 1;
  }

  try {
    await sendDiscordNotification(cfg.webhook, message);
  } catch (err) {
    // lastMessage を進めない → 次の時間の実行で再送される（自己修復）。
    console.error(`Discord 送信に失敗（次回リトライ）: ${(err as Error).message}`);
    return 1;
  }

  await writeMemory({ ...nextMemory, lastMessage: message });
  await signalChanged();
  console.log(`投稿しました（${schedule.slots.length}枠${schedule.partial ? '・分かっている分のみ' : ''}）。`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('想定外のエラー:', (err as Error)?.message ?? err);
    process.exit(1);
  });
