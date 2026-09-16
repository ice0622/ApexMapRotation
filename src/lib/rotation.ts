// 1日分のローテーションを組み立てるモジュール。
//
// API が1回で返すのは「今の枠」と「次の枠」の2つだけで、時刻を指定して過去や先の枠を
// 取る方法は用意されていない（公式ドキュメント上、パラメータは auth と version のみ）。
// だから1日分（4.5時間枠なら6〜7枠）を出すには、実行のたびに返ってきた枠を貯めるしかない。
//
// このモジュールの中心はその区別である:
//   実測枠 … API が絶対時刻つきで返した枠。事実。上書きも外挿もしない
//   循環順 … 実測枠の並びから読み取った解釈。実測が無い枠を埋めるためだけに使う
//
// 以前は循環順のほうを記録していたが、解釈を保存すると「どこまでが事実だったか」が
// 失われる。2026-09-16 に、記録から復元した循環順が実測を上書きして、その日 API が
// 一度も返していないマップを1日分の表に出す事故が起きた。
// いまは実測枠だけを記録し、循環順は毎回そこから導出する。

import type { RankedRotation, RotationSlot } from './apexApi.ts';

// ---------------------------------------------------------------------------
// 既知のローテーション（人が書き換える設定）
// ---------------------------------------------------------------------------
//
// シーズンで顔ぶれが変わったらここを直す。直した時点から1日分が出せるようになり、
// 実測が一周ぶん貯まるのを待たなくてよい。
//
// 使う前に必ず実測と検算する（verifyCycle）。矛盾したら使わない。
// 「設定してあるから正しいはず」で実測を上書きしたのが 2026-09-16 の事故だった。
// だから古いまま放置しても誤った投稿にはならない。そのぶん1日分を出せない期間が
// 伸びるだけで、実測が貯まれば deriveCycle 側が勝手に追いつく。
//
// 現在の値は 2026-09-16 の実測から確定したもの:
//   World's Edge -> Olympus（03:40 の観測）
//   Olympus -> Broken Moon（06:53 の観測）
//   Broken Moon -> World's Edge（11:56 の観測）
export const KNOWN_ROTATION = ["World's Edge", 'Olympus', 'Broken Moon'];

export const DAY_MS = 24 * 60 * 60 * 1000;

// Asia/Tokyo はサマータイムが無いので固定オフセットで正確に計算できる。
// Intl で日付を分解して組み直すより単純で、丸め誤差も入らない。
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 枠長が壊れた値（極端に短い等）でも無限ループしないための上限。
const MAX_SLOTS_PER_DAY = 48;
// 循環順として認める長さの範囲。1つだけの「並び」は順序の情報を持たない。
export const MIN_CYCLE_LENGTH = 2;
const MAX_CYCLE_LENGTH = 16;

// 実測枠を残しておく期間と本数。循環順を読み取るには連続した数枠あれば足りるが、
// 実行が間引かれて穴が空くので余裕を持たせる。キャッシュが膨らまない程度に抑える。
const MEASURED_RETENTION_MS = 4 * DAY_MS;
const MAX_MEASURED_SLOTS = 48;

// 指定時刻を含む JST の日の 00:00 を UNIX ミリ秒で返す。
export function jstDayStart(atMs: number): number {
  return Math.floor((atMs + JST_OFFSET_MS) / DAY_MS) * DAY_MS - JST_OFFSET_MS;
}

// JST の日付キー "YYYY-MM-DD"。
export function jstDateKey(atMs: number): string {
  return new Date(atMs + JST_OFFSET_MS).toISOString().slice(0, 10);
}

// 循環順の index。外挿は前後どちらにも伸びるので、負数でも正しく回るよう剰余を補正する。
function cycleAt(cycle: string[], index: number): string {
  const n = cycle.length;
  return cycle[((index % n) + n) % n];
}

// ---------------------------------------------------------------------------
// 実測枠の記録
// ---------------------------------------------------------------------------

// API が返した枠を記録へ取り込む。
// 同じ開始時刻の枠は後から観測したほうで上書きする（API 側が訂正しても追随できる）。
export function recordSlots(
  recorded: readonly RotationSlot[],
  observed: readonly RotationSlot[],
  nowMs: number,
): RotationSlot[] {
  const byStart = new Map<number, RotationSlot>();
  for (const slot of [...recorded, ...observed]) byStart.set(slot.startMs, slot);
  return [...byStart.values()]
    .filter((slot) => slot.endMs > nowMs - MEASURED_RETENTION_MS)
    .sort((a, b) => a.startMs - b.startMs)
    .slice(-MAX_MEASURED_SLOTS);
}

// 記録の末尾から、間が空かずに繋がっている枠だけを取り出す。
// 実行が間引かれて穴が空いた場合、穴より古い枠は循環順の根拠に使えない。
function latestContiguousRun(recorded: readonly RotationSlot[]): RotationSlot[] {
  const run: RotationSlot[] = [];
  for (let i = recorded.length - 1; i >= 0; i -= 1) {
    const slot = recorded[i];
    const newer = run[0];
    if (newer !== undefined && slot.endMs !== newer.startMs) break;
    run.unshift(slot);
  }
  return run;
}

// 設定した並びが、実測した枠を新しいほうから何組ぶん説明できるかを数える。
//
// 説明できない組に当たったら、そこで止めて数え終える。その一致しない組は
// 「設定が古い」か「シーズンの切れ目」のどちらかで、記録だけからは区別できない。
// 区別しようとせず、新しい側が何組そろっているかだけを見る。
//
//   実測 E-District -> WE -> Olympus -> BM -> WE   設定 [WE, Olympus, BM]
//        └ 設定に無い ┘ ← ここで止める    └ 3組そろっている ┘  → 使える
//
//   同じ実測に対して、前シーズンの設定 [WE, Storm Point, E-District] なら
//   いちばん新しい BM -> WE の時点で説明できず 0 組。→ 使わない
export function confirmedAdjacencies(
  cycle: readonly string[],
  recorded: readonly RotationSlot[],
): number {
  if (cycle.length < MIN_CYCLE_LENGTH) return 0;
  const run = latestContiguousRun(recorded);

  let confirmed = 0;
  for (let i = run.length - 1; i >= 1; i -= 1) {
    const from = cycle.indexOf(run[i - 1].map);
    if (from < 0 || cycle[(from + 1) % cycle.length] !== run[i].map) break;
    confirmed += 1;
  }
  return confirmed;
}

// 外挿に使ってよい設定として認めるのに必要な、実測との一致組数。
// 1組（＝今の枠と次の枠のつながり）そろっていれば、その設定は少なくとも
// いま目の前で起きていることを説明できている。
const REQUIRED_CONFIG_MATCHES = 1;

export type CycleSource = 'measured' | 'configured';
export type ResolvedCycle = { cycle: string[]; source: CycleSource; stale: boolean } | null;

// 外挿に使う循環順を決める。使えるものが無ければ null。
//
// 実測から読み取れた並びを最優先する。設定は実測が足りないあいだの繋ぎでしかない。
// 両方あって食い違う場合は実測を採り、stale を立てて設定の更新を促す。
export function resolveCycle(
  recorded: readonly RotationSlot[],
  configured: readonly string[],
): ResolvedCycle {
  const measured = deriveCycle(recorded);
  if (measured !== null) {
    return { cycle: measured, source: 'measured', stale: !sameCycle(measured, configured) };
  }
  if (confirmedAdjacencies(configured, recorded) >= REQUIRED_CONFIG_MATCHES) {
    return { cycle: [...configured], source: 'configured', stale: false };
  }
  return null;
}

// 同じ循環順か（書き出しの開始位置が違っても同じとみなす）。
function sameCycle(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const pivot = b.indexOf(a[0]);
  if (pivot < 0) return false;
  return a.every((map, i) => map === b[(pivot + i) % b.length]);
}

// 周期 n を認めるのに必要な「n枠前と同じマップだった」の確認回数。
//
// 1回では足りない。シーズンが変わった直後の記録は古い枠と新しい枠が地続きで、
// 新しい側の先頭がたまたま n 枠前と同じマップになることがある（マップは前シーズンから
// 引き継がれるものがあるので珍しくない）。それを周期と読むと、丸ごと間違った1日分が出る。
//
// 2回にすると、周期を読めるのが1枠ぶん遅くなる（3マップなら実測5枠＝約22時間必要）。
// ただしその間も実測枠は投稿に出るので、表が2行に縮むわけではない。
// 間違った先読みを出さないほうを取る。
const REQUIRED_CONFIRMATIONS = 2;

// 実測枠の並びから循環順を読み取る。読み取れなければ null。
//
// 判定は「n枠前と同じマップだった」が連続で REQUIRED_CONFIRMATIONS 回続くこと。
// 1周ぶん並んだだけでは、たまたま別々のマップが n 個続いたのか、本当に一周したのかを
// 区別できないので、一周＋確認ぶんの連続した実測が要る。
//
// 周期は短いほうから探し、末尾（最新）を起点に確認する。シーズンが変わった直後は
// 記録全体としては周期的にならず「最後のほうだけが周期的」という形になるので、
// 古い側から探すと読み違える。
//
// 前提: 1周のなかに同じマップは2回出てこない。Apex のランクは3マップ固定なので
// 成り立っているが、崩れた場合は誤った周期を返さないよう重複を弾いて null にする。
export function deriveCycle(recorded: readonly RotationSlot[]): string[] | null {
  const run = latestContiguousRun(recorded).map((slot) => slot.map);
  const maxPeriod = Math.min(MAX_CYCLE_LENGTH, run.length - REQUIRED_CONFIRMATIONS);
  const last = run.length - 1;

  for (let n = MIN_CYCLE_LENGTH; n <= maxPeriod; n += 1) {
    let confirmed = 0;
    while (confirmed < REQUIRED_CONFIRMATIONS && run[last - confirmed] === run[last - confirmed - n]) {
      confirmed += 1;
    }
    if (confirmed < REQUIRED_CONFIRMATIONS) continue;

    const cycle = run.slice(run.length - n);
    if (new Set(cycle).size === n) return cycle;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1日分の組み立て
// ---------------------------------------------------------------------------

export type DaySchedule = {
  slots: RotationSlot[];
  slotMinutes: number;
  // 実測でも外挿でも埋められなかった枠があるか。
  partial: boolean;
  // 実測で埋まった枠の数（残りは循環順からの外挿）。
  measuredCount: number;
  warnings: string[];
};

// current を基準にした当日の格子。1枠でも当日にかぶる枠の開始時刻を古い順に返す。
// 格子は毎日ずれる（4.5時間×6＝27時間）ので決め打ちせず、API の絶対時刻から作る。
function daySlotStarts(currentStartMs: number, slotMs: number, dayStartMs: number): number[] {
  const dayEndMs = dayStartMs + DAY_MS;
  const starts: number[] = [];

  // 後方: current の開始が日の始まりより後なら、その手前を埋める。
  let startMs = currentStartMs;
  while (startMs > dayStartMs && starts.length < MAX_SLOTS_PER_DAY) {
    startMs -= slotMs;
    starts.unshift(startMs);
  }

  // current 以降、日の終わりをまたぐ枠まで。
  startMs = currentStartMs;
  while (startMs < dayEndMs && starts.length < MAX_SLOTS_PER_DAY) {
    starts.push(startMs);
    startMs += slotMs;
  }
  return starts;
}

// JST の1日ぶんの枠を返す。
// 0時をまたぐ枠は切り詰めず、実際の開始・終了時刻を保ったまま含める。
//
// 各枠は「実測があればそれ、無ければ循環順から外挿、循環順も分からなければ出さない」。
// 実測を外挿より優先するので、シーズンが変わった日でも過ぎた枠は書き換わらない。
export function buildDaySchedule(opts: {
  rotation: RankedRotation;
  // 実測枠の記録（current / next を取り込んだ後のもの）。
  recorded: readonly RotationSlot[];
  // null なら外挿しない。間違った1日分を出すより、短くても確実な分だけを出す。
  cycle: string[] | null;
  dayStartMs: number;
}): DaySchedule {
  const { rotation, recorded, cycle, dayStartMs } = opts;
  const { current, next } = rotation;
  const warnings: string[] = [];

  // 枠長は current の実測を使う。next と食い違う場合はマップごとに長さが
  // 違う可能性があるため、外挿は current 基準で続けつつ警告だけ残す。
  const slotMs = current.endMs - current.startMs;
  if (next !== null) {
    const nextSlotMs = next.endMs - next.startMs;
    if (Math.abs(nextSlotMs - slotMs) > 60_000) {
      warnings.push(
        `枠長が一定ではない可能性があります（現在=${Math.round(slotMs / 60_000)}分 / 次=${Math.round(nextSlotMs / 60_000)}分）。外挿には現在の枠長を使います。`,
      );
    }
  }

  const byStart = new Map(recorded.map((slot) => [slot.startMs, slot]));
  const starts = daySlotStarts(current.startMs, slotMs, dayStartMs);
  const currentIdx = starts.indexOf(current.startMs);
  // 外挿は current を基準に前後へ伸ばすので、循環順のどこに current がいるかが要る。
  const pivot = cycle === null ? -1 : cycle.indexOf(current.map);

  const slots: RotationSlot[] = [];
  let measuredCount = 0;
  let missing = false;

  for (const [index, startMs] of starts.entries()) {
    const measured = byStart.get(startMs);
    if (measured !== undefined) {
      slots.push(measured);
      measuredCount += 1;
      continue;
    }
    // 循環順が読めていない、またはその並びが今のマップを含んでいない。埋めない。
    if (cycle === null || pivot < 0) {
      missing = true;
      continue;
    }
    slots.push({
      map: cycleAt(cycle, pivot + (index - currentIdx)),
      startMs,
      endMs: startMs + slotMs,
    });
  }

  return {
    slots,
    slotMinutes: Math.round(slotMs / 60_000),
    partial: missing,
    measuredCount,
    warnings,
  };
}
