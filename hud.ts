/**
 * Session HUD, host side: writes the state file the overlay polls (~50 ms).
 *
 * - every running action is a run; the HUD stays up while any run goes on, so a
 *   quick action ending in parallel does not hide a long one (of this thread or
 *   of another thread on the same Mac);
 * - writes go one after another: parallel actions cannot lose an update;
 * - `release`, `end` and `stopped` are about one session and never hide another's action.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type Point = { x: number; y: number };
export type Caption = { title: string; step: string; session: string; label?: string; theme?: string };
type Run = { caption: Caption; until: number };

export class Hud {
  private seq = Date.now();
  private tail: Promise<void> = Promise.resolve();
  private runId = 0;
  private readonly runs = new Map<number, Run>();
  private readonly progress = new Map<string, { n: number; startedAt: number }>();
  private readonly dir: string;
  private readonly ensure: () => Promise<void>;
  /** `ensure` starts the overlay process when it is not running. */
  constructor(dir: string, ensure: () => Promise<void>) { this.dir = dir; this.ensure = ensure; }

  private put(state: Record<string, unknown>): Promise<number> {
    const seq = ++this.seq;
    const file = join(this.dir, 'overlay-state.json');
    const done = this.tail.then(async () => {
      await mkdir(this.dir, { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ seq, ...state }));
      await rename(`${file}.tmp`, file);
    });
    this.tail = done.catch(() => undefined);
    return done.then(() => seq);
  }

  private async show(caption: Caption, busyMs: number, move: Point | null = null): Promise<number> {
    const pr = this.progress.get(caption.session);
    const seq = await this.put({ ...caption, label: caption.label ?? 'BB', theme: caption.theme ?? 'dark', n: pr?.n ?? 0, startedAt: pr?.startedAt ?? Date.now(), busy: busyMs > 0, busyMs, move: move ? { ...move, ms: 300 } : null });
    await this.ensure();
    return seq;
  }

  /** The most recent run still going, optionally only of other sessions. */
  private latest(session: string, othersOnly: boolean): Run | null {
    const all = [...this.runs.values()].reverse();
    return (othersOnly ? undefined : all.find(r => r.caption.session === session)) ?? all.find(r => r.caption.session !== session) ?? null;
  }

  /**
   * An action starts and may run for `busyMs`. With `move`, `ready` waits until
   * the overlay has glided the real pointer there, so the click lands after it.
   */
  begin(caption: Caption, busyMs: number, move: Point | null = null): { id: number; ready: Promise<void> } {
    const id = ++this.runId;
    this.runs.set(id, { caption, until: Date.now() + busyMs });
    const pr = this.progress.get(caption.session) ?? { n: 0, startedAt: Date.now() };
    pr.n++;
    this.progress.set(caption.session, pr);
    const ready = this.show(caption, busyMs, move).then(async seq => {
      const until = Date.now() + 2500;
      while (move && Date.now() < until) {
        try { if ((JSON.parse(await readFile(join(this.dir, 'move-ack.json'), 'utf8')) as { seq?: number }).seq === seq) return; } catch { /* not yet */ }
        await new Promise(r => setTimeout(r, 40));
      }
    });
    return { id, ready };
  }

  /** The action ended: the idle countdown starts, unless another action still runs. `cut`: «Стоп» ended it and writes its own message. */
  async finish(id: number, cut = false): Promise<void> {
    const run = this.runs.get(id);
    this.runs.delete(id);
    if (!run) return;
    const { caption } = run;
    const next = this.latest(caption.session, cut);
    if (next) await this.show(next.caption, Math.max(1, next.until - Date.now()));
    else if (!cut && this.progress.has(caption.session)) await this.show(caption, 0);
  }

  /** The agent let the Mac go: «Компьютер свободен» now. Ignored while the session still acts. */
  async release(session: string): Promise<void> {
    if (!this.progress.has(session) || [...this.runs.values()].some(r => r.caption.session === session)) return;
    await this.put({ end: true, released: true, session });
  }

  /** «Стоп» or a revocation: the HUD says so and hides. */
  async stopped(session: string, revoked = false): Promise<void> {
    this.progress.delete(session);
    await this.put({ end: true, stopped: true, revoked, session });
  }

  /** The turn is over: «Готово». */
  async end(session: string): Promise<void> {
    if (!this.progress.delete(session)) return;
    await this.put({ end: true, session });
  }
}
