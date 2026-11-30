import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface PsRow {
  pid: number;
  ppid: number;
  /** resident set size（KB。`man ps`: 1024 byte 単位）。列が無い出力では 0 */
  rssKb: number;
  /** ps の %cpu（`man ps`: 直近約 1 分の減衰平均。1 コアで 100）。列が無い出力では 0 */
  cpu: number;
}

/** `ps -axo pid=,ppid=,rss=,%cpu=`（rss・%cpu は省略可）の出力を解析する。解釈できない行は捨てる。 */
export function parsePsOutput(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(\d+)(?:\s+(\d+(?:\.\d+)?))?)?\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: m[3] === undefined ? 0 : Number(m[3]), cpu: m[4] === undefined ? 0 : Number(m[4]) });
  }
  return rows;
}

/** 指定した pid 群の RSS 合計（KB）。 */
export function sumRssKb(pids: ReadonlySet<number>, rows: PsRow[]): number {
  let total = 0;
  for (const r of rows) if (pids.has(r.pid)) total += r.rssKb;
  return total;
}

/** 指定した pid 群の %cpu 合計（1 コアを 100 とした値の和）。 */
export function sumCpu(pids: ReadonlySet<number>, rows: PsRow[]): number {
  let total = 0;
  for (const r of rows) if (pids.has(r.pid)) total += r.cpu;
  return total;
}

/** root 自身を含む子孫 pid の集合。root が 0 以下（まだ分からない）なら空（pid 0 の子は launchd 配下の全プロセスになってしまう）。 */
export function descendantPids(root: number, rows: PsRow[]): Set<number> {
  if (!(root > 0)) return new Set<number>();
  const children = new Map<number, number[]>();
  for (const r of rows) {
    const list = children.get(r.ppid) ?? [];
    list.push(r.pid);
    children.set(r.ppid, list);
  }
  const result = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const cur = queue.shift() as number;
    for (const child of children.get(cur) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

export async function readProcessTable(): Promise<PsRow[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss=,%cpu="], { maxBuffer: 8 * 1024 * 1024 });
  return parsePsOutput(stdout);
}

export interface PsAgeRow {
  pid: number;
  ppid: number;
  /** プロセスが動き始めてからの時間（ms） */
  ageMs: number;
  comm: string;
}

/** ps の etime（`[[dd-]hh:]mm:ss`。秒だけの `05` も読む）を ms に。解釈できなければ null */
export function parseEtime(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(?:(\d+):)?(\d+):)?(\d+)$/.exec(text.trim());
  if (!m) return null;
  const sec = Number(m[4]);
  const min = m[3] === undefined ? 0 : Number(m[3]);
  const hour = m[2] === undefined ? 0 : Number(m[2]);
  const day = m[1] === undefined ? 0 : Number(m[1]);
  return (((day * 24 + hour) * 60 + min) * 60 + sec) * 1000;
}

/** `ps -axo pid=,ppid=,etime=,comm=` の出力を解析する。解釈できない行は捨てる（comm は空でもよい。defunct 用） */
export function parsePsAges(text: string): PsAgeRow[] {
  const rows: PsAgeRow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*?))?\s*$/.exec(line);
    if (!m) continue;
    const ageMs = parseEtime(m[3]);
    if (ageMs === null) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), ageMs, comm: m[4] ?? "" });
  }
  return rows;
}

export async function readProcessAges(): Promise<PsAgeRow[]> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,etime=,comm="], { maxBuffer: 8 * 1024 * 1024 });
  return parsePsAges(stdout);
}
