/**
 * Stop and revoke: what is running right now, and which threads lost access, on one Mac.
 *
 * «Стоп» (HUD button, BB thread stop, `bb mac-computer-use stop`) only cuts the
 * action in flight short and ends the current turn; it writes nothing here, so
 * the thread and BB keep their access for the next turn.
 *
 * Revoking access (`bb mac-computer-use revoke`) writes two lists, both read by every check:
 * - this plugin's own `stopped-sessions.json` (driver session labels, `bb-<threadId>`);
 * - the shared `~/Library/Application Support/bb-agent-stop/stopped-threads.json`
 *   (BB thread ids), read and written by every BB plugin that acts on this Mac
 *   for an agent (Mac Computer Use, Browser Relay), so one Stop blocks all of them.
 *
 * A revocation lasts until an explicit «Разрешить снова»: there is no expiry.
 * Entries left by 0.5.0, whose Stop revoked access, stay revocations.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export type StopMap = Record<string, number>;

/** Driver session label of a BB thread: the same rule the server uses. */
export const sessionOf = (threadId: string) => `bb-${threadId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
/** BB thread id behind a session label, or null for non-thread sessions (the settings check). */
export const threadOf = (session: string): string | null => /^bb-(thr_[A-Za-z0-9]{4,64})$/.exec(session)?.[1] ?? null;

export async function readMap(file: string): Promise<StopMap> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === 'number')) as StopMap;
  } catch { return {}; }
}

export async function writeMap(file: string, map: StopMap): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(map));
  await rename(tmp, file);
}

/** A HUD click is meant for the action on screen now; a stale one must not interrupt a later turn. */
export const CLICK_MAX_AGE_MS = 2 * 60_000;

export type StopFiles = { sessions: string; shared: string; request: string };

export class StopRegistry {
  private readonly files: StopFiles;
  constructor(files: StopFiles) { this.files = files; }

  /** Sessions revoked here or through the shared list (thread ids become `bb-<id>`). */
  async stopped(): Promise<StopMap> {
    const [own, shared] = await Promise.all([readMap(this.files.sessions), readMap(this.files.shared)]);
    const all: StopMap = { ...own };
    for (const [threadId, at] of Object.entries(shared)) {
      const s = sessionOf(threadId);
      all[s] = Math.min(all[s] ?? at, at);
    }
    return all;
  }

  async isStopped(session: string): Promise<boolean> {
    return (await this.stopped())[session] !== undefined;
  }

  /** A pending «Stop» click on the HUD, if any, without consuming it. A click older than `maxAgeMs` is dropped. */
  async pendingClick(maxAgeMs = CLICK_MAX_AGE_MS, now = Date.now()): Promise<string | null> {
    let req: { session?: unknown; at?: unknown };
    try { req = JSON.parse(await readFile(this.files.request, 'utf8')); } catch { return null; }
    const session = typeof req.session === 'string' && req.session ? req.session : null;
    const at = typeof req.at === 'number' ? req.at : now;
    if (!session || now - at > maxAgeMs) { await this.consumeClick(); return null; }
    return session;
  }

  /** Takes a «Stop» click off the HUD queue. It interrupts only: no list is written. */
  async consumeClick(): Promise<void> {
    await rename(this.files.request, `${this.files.request}.done`).catch(() => undefined);
  }

  /** Revokes the session's access (and the thread's, in the shared list) until `resume`. */
  async stop(session: string, at = Date.now()): Promise<void> {
    const own = await readMap(this.files.sessions);
    if (own[session] === undefined) { own[session] = at; await writeMap(this.files.sessions, own); }
    const threadId = threadOf(session);
    if (threadId) {
      const shared = await readMap(this.files.shared);
      if (shared[threadId] === undefined) { shared[threadId] = at; await writeMap(this.files.shared, shared); }
    }
  }

  async resume(session: string): Promise<void> {
    const own = await readMap(this.files.sessions);
    if (own[session] !== undefined) { delete own[session]; await writeMap(this.files.sessions, own); }
    const threadId = threadOf(session);
    if (threadId) {
      const shared = await readMap(this.files.shared);
      if (shared[threadId] !== undefined) { delete shared[threadId]; await writeMap(this.files.shared, shared); }
    }
  }
}

/** Calls in flight per session: each one can be aborted from outside (Stop, BB thread stop). */
export class Inflight {
  private readonly bySession = new Map<string, Set<AbortController>>();

  /** Registers a call; the returned controller aborts when `parent` aborts. Call `done` when it ends. */
  begin(session: string, parent?: AbortSignal): { ac: AbortController; done: () => void } {
    const ac = new AbortController();
    const onParent = () => ac.abort(parent?.reason ?? 'cancelled');
    if (parent?.aborted) ac.abort(parent.reason ?? 'cancelled');
    else parent?.addEventListener('abort', onParent, { once: true });
    let set = this.bySession.get(session);
    if (!set) { set = new Set(); this.bySession.set(session, set); }
    set.add(ac);
    return {
      ac,
      done: () => {
        parent?.removeEventListener('abort', onParent);
        const s = this.bySession.get(session);
        s?.delete(ac);
        if (s && !s.size) this.bySession.delete(session);
      },
    };
  }

  count(session?: string): number {
    if (session !== undefined) return this.bySession.get(session)?.size ?? 0;
    let n = 0;
    for (const s of this.bySession.values()) n += s.size;
    return n;
  }

  /** Aborts every call of the session; returns how many were running. */
  abort(session: string, reason: string): number {
    const set = this.bySession.get(session);
    if (!set) return 0;
    for (const ac of set) ac.abort(reason);
    return set.size;
  }
}

/** Access revoked (`revoke`, or a 0.5.0 stop): refused until «Разрешить снова». */
export const STOPPED_TEXT = 'STOPPED_BY_USER: доступ этого треда к Mac отозван пользователем до явного «Разрешить снова».';
export const isStoppedText = (text: string) => text.startsWith('STOPPED_BY_USER');
/** «Стоп»: this action was cut short; access stays. */
export const INTERRUPTED_TEXT = 'INTERRUPTED_BY_USER: пользователь нажал «Стоп» — действие прервано, ход остановлен.';
export const isInterruptedText = (text: string) => text.startsWith('INTERRUPTED_BY_USER');

// ---- BB server side: threads stopped on a Mac, and their queued messages ----

/** threadId → when it was stopped and on which Macs (host ids). */
export type StoppedThreads = Record<string, { at: number; hosts: string[] }>;

export function addStop(all: StoppedThreads, threadId: string, hostId: string, at = Date.now()): StoppedThreads {
  const cur = all[threadId];
  return { ...all, [threadId]: { at: cur?.at ?? at, hosts: [...new Set([...(cur?.hosts ?? []), hostId])] } };
}

/** Removes the stop on the given Macs (all when null); the thread is free when no Mac is left. */
export function removeStop(all: StoppedThreads, threadId: string, hostIds: string[] | null): StoppedThreads {
  const cur = all[threadId];
  if (!cur) return all;
  const hosts = hostIds ? cur.hosts.filter(h => !hostIds.includes(h)) : [];
  const next = { ...all };
  if (hosts.length) next[threadId] = { ...cur, hosts }; else delete next[threadId];
  return next;
}

export type DispatchDecision = { action: 'proceed' } | { action: 'wait'; reason: string; sendAt: number };

/**
 * Queue hold for a revoked thread: messages from agents, automations and the
 * system wait until the user allows it again; a message the user typed goes
 * through (the Mac stays refused for it). A plain «Стоп» holds nothing.
 */
export function holdDispatch(all: StoppedThreads, threadId: string, initiator: string, now = Date.now()): DispatchDecision {
  if (!all[threadId] || initiator === 'user') return { action: 'proceed' };
  return { action: 'wait', reason: 'Доступ треда к Mac отозван: очередь ждёт «Разрешить снова» (bb mac-computer-use resume или настройки плагина).', sendAt: now + 10 * 60_000 };
}

// ---- BB server side: «Стоп» barrier until the end of the current turn ----

/**
 * threadId → when «Стоп» hit it. While set, the thread's Mac calls are refused,
 * so an agent that gets the aborted result back cannot carry on in the same
 * turn. Cleared when the turn ends (thread idle) or a new message starts one;
 * `HALT_TTL_MS` is a safety net if neither event comes.
 */
export type Halts = Map<string, number>;
export const HALT_TTL_MS = 10 * 60_000;

export function halted(halts: Halts, threadId: string, now = Date.now()): boolean {
  const at = halts.get(threadId);
  if (at === undefined) return false;
  if (now - at > HALT_TTL_MS) { halts.delete(threadId); return false; }
  return true;
}

/** An agent may not give itself access back. */
export function resumeRefusal(callerThreadId: string | undefined, threadId: string): string | null {
  return callerThreadId && callerThreadId === threadId ? 'Тред не может сам вернуть себе отозванный доступ: это делает пользователь (настройки плагина) или другой тред по его слову.' : null;
}
