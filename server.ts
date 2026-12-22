import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { PluginCliError, cliCommand, defineCli } from '@get-bb/plugin-sdk';
import { addStop, halted, holdDispatch, isInterruptedText, isStoppedText, removeStop, resumeRefusal, sessionOf, threadOf, type Halts, type StoppedThreads } from './stop';
import { z } from 'zod';
import { agentRpcContract, hostContract, hostSignals, rpcContract, type CallResult, type MachineView } from './contract';
import { scriptTargets } from './automation-applet';
import { DRIVER, driverNotice, newerUpstream } from './driver';
import { appAllowed, bindOrphan, caption, collectPids, decide, decideScript, normName, parsePolicy, rebindOrphans, type BindCandidate, type HostTraits, policyFor, policyFileSchema, type MachinePolicy } from './policy';
export type { rpcContract } from './contract';

/** Developer ID team of Cua AI, Inc.: an install with another signer is refused. */
const CUA_TEAM_ID = 'YCK386LBJ7';
/** Driver tools agents may not call through this plugin: privacy, process kill, driver reconfiguration. */
const DEFAULT_DENY = 'kill_app,clipboard_read,set_config,install_extension,check_for_update,replay_trajectory,browser_download,browser_set_input_files';

/** The owner's rule: command line first, GUI only when nothing else works. */
const LADDER = 'Порядок для Mac: 1) командная строка через `bb terminal run --machine <mac>` (shell, open, defaults, CLI приложений) — без osascript к другим приложениям: иначе macOS спросит пользователя про «node»; 2) действия Accessibility без мыши (mac_action по element_token, set_value, invoke_menu) — новых запросов нет; 3) AppleScript только через mac_applescript (помощник «BB Automation», первое обращение к приложению — системный запрос, предупреди пользователя); 4) только если этого недостаточно — экран, мышь и клавиатура через mac_*. Перед GUI коротко объясни пользователю, почему не хватило ступеней 1–3.';
const whyParam = z.string().trim().min(8).max(300).describe('Обязательно: коротко, почему командной строки и скриптовых интерфейсов недостаточно (например: «нет AppleScript-словаря, нужна кнопка в окне»).');

const stepParam = z.string().trim().min(2).max(80).optional().describe('Подпись шага на экране Mac для человека, 2–6 слов: «печатает ответ в TextEdit». Без неё — подпись по умолчанию по инструменту.');

const goalParam = z.string().trim().min(3).max(100).optional().describe('Общая цель работы на Mac для человека у экрана: «проверить работу плагина». Задай один раз в начале — она запоминается для треда; по умолчанию — название треда.');

const releaseParam = z.boolean().default(false).describe('true на последнем действии на Mac перед работой без него (сервер, расчёты, ответ пользователю): после действия плашка на экране сразу сменится на «Компьютер свободен» и уберётся до следующего действия. Без этого она сама гаснет через несколько секунд простоя.');
const machineParam = z.string().min(1).max(200).describe('Целевой Mac: ID машины BB (host_…) или её точное имя из `bb machine list`. Указывай явно.');

type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean };
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    accessPolicy: {
      type: 'string',
      label: 'Доступ по компьютерам (JSON; удобнее менять на экране ниже)',
      experimental_multiline: true,
      experimental_schema: z.string().refine(v => { try { policyFileSchema.parse(JSON.parse(v || '{}')); return true; } catch { return false; } }, 'Неверный JSON политики доступа'),
      default: '{"machines":{}}',
    },
    deniedTools: { type: 'string', label: 'Запрещённые инструменты Cua Driver (через запятую)', default: DEFAULT_DENY },
    overlayTheme: { type: 'select', label: 'Оформление плашки на Mac', options: ['dark', 'light', 'accent'], experimental_optionLabels: { dark: 'Тёмное (по умолчанию)', light: 'Светлое', accent: 'Синее' }, default: 'dark' },
    maxImageWidth: { type: 'number', label: 'Максимальная ширина снимка экрана для агента, px', experimental_schema: z.number().int().min(480).max(4096), default: 1568 },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });

  async function policyOf(hostId: string): Promise<MachinePolicy> {
    let file = parsePolicy((await settings.get()).accessPolicy);
    // A missing entry may be one left from an earlier BB install: try a safe rebind first.
    if (!file.machines[hostId]) file = (await syncPolicy()).file;
    return policyFor(file, hostId);
  }

  const hwCache = new Map<string, string | null>();
  /** Current machines with their stable traits; the hardware hash comes from each connected Mac. */
  async function hostTraits(): Promise<HostTraits[]> {
    const list = await bb.sdk.hosts.list();
    return Promise.all(list.map(async h => {
      if (!hwCache.has(h.id) && h.status === 'connected') {
        const id = await host.call('identity', null, { hostId: h.id }).catch(() => null);
        if (id) hwCache.set(h.id, id.hw);
      }
      return { id: h.id, name: h.name, hw: hwCache.get(h.id) ?? null };
    }));
  }

  /**
   * Records traits on live entries, then moves entries left from an earlier BB
   * install to their computer on an unambiguous hardware match. Every move is
   * journaled; anything uncertain is only offered as a one-click bind.
   */
  async function syncPolicy(): Promise<{ file: ReturnType<typeof parsePolicy>; candidates: BindCandidate[] }> {
    const raw = (await settings.get()).accessPolicy;
    const file = parsePolicy(raw);
    const hosts = await hostTraits();
    for (const h of hosts) {
      const e = file.machines[h.id];
      if (!e) continue;
      const fp = { name: h.name, ...(h.hw ? { hw: h.hw } : e.fingerprint?.hw ? { hw: e.fingerprint.hw } : {}) };
      if (e.fingerprint?.name !== fp.name || e.fingerprint?.hw !== fp.hw) e.fingerprint = fp;
    }
    const r = rebindOrphans(file, hosts);
    const next = JSON.stringify(r.file);
    if (next !== JSON.stringify(parsePolicy(raw))) await settings.experimental_set({ accessPolicy: next });
    for (const x of r.rebound) {
      bb.log.info(`mac-computer-use: access entry ${x.from} → ${x.to}: ${x.reason}`);
      await journal({ machine: hosts.find(h => h.id === x.to)?.name ?? x.to, threadId: '—', tool: 'перепривязка доступа', why: `после переустановки BB: ${x.reason}`, result: `запись ${x.from} → ${x.to}` });
    }
    return { file: r.file, candidates: r.candidates };
  }

  /** Resolves an explicit machine reference to a connected macOS host with the driver. */
  // Machine lookups cost a host round trip each; keep a verified Mac for a minute.
  const macCache = new Map<string, { at: number; value: { id: string; name: string } }>();
  /** Driver version per Mac, seen when the Mac is resolved; a thread hears about a mismatch once per Mac. */
  const driverVersions = new Map<string, string | null>();
  const driverTold = new Set<string>();
  function driverNoticeOnce(hostId: string, threadId: string): string | null {
    const key = `${hostId}:${threadId}`;
    if (driverTold.has(key) || !driverVersions.has(hostId)) return null;
    const notice = driverNotice(driverVersions.get(hostId) ?? null);
    if (notice) driverTold.add(key);
    return notice;
  }

  async function resolveMac(ref: string): Promise<{ id: string; name: string }> {
    const hit = macCache.get(ref);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = await resolveMacUncached(ref);
    macCache.set(ref, { at: Date.now(), value });
    return value;
  }
  async function resolveMacUncached(ref: string): Promise<{ id: string; name: string }> {
    const machines = await bb.sdk.hosts.list();
    const needle = normName(ref);
    let match = machines.filter(h => h.id === ref.trim() || normName(h.name) === needle);
    // A unique partial name ("macbook") is unambiguous enough.
    if (!match.length && needle.length >= 3) match = machines.filter(h => normName(h.name).includes(needle));
    if (match.length !== 1) {
      const list = machines.map(h => `${h.name} (${h.id}, ${h.status})`).join('; ');
      throw new Error(`Машина «${ref}» не найдена однозначно. Доступные: ${list}`);
    }
    const m = match[0]!;
    if (m.status !== 'connected') throw new Error(`Машина ${m.name} (${m.id}) сейчас не подключена (${m.status}).`);
    const info = await host.call('info', null, { hostId: m.id });
    if (info.platform !== 'darwin') throw new Error(`${m.name} — не Mac (${info.platform}).`);
    if (!info.driver) throw new Error(`На ${m.name} не установлен Cua Driver: его ставят в настройках плагина Mac Computer Use.`);
    driverVersions.set(m.id, info.version);
    return { id: m.id, name: m.name };
  }

  function toResult(target: { name: string }, tool: string, r: CallResult): ToolResult {
    const notes = [`[${target.name}] ${tool} → ${r.ok ? 'ok' : `ошибка (код ${r.exitCode})`}`];
    if (r.image) {
      const k = r.image.originalWidth / r.image.width;
      notes.push(`Картинка ${r.image.width}×${r.image.height}` + (k > 1.001
        ? ` (уменьшена из ${r.image.originalWidth}×${r.image.originalHeight}: координаты x,y с картинки умножай на ${k.toFixed(4)})`
        : '; координаты x,y для click/drag — в пикселях этой картинки'));
    }
    if (/"snapshot_id"/.test(r.text))
      notes.push('element_token = <snapshot_id>:<номер в квадратных скобках>, например s00000006:1. Снимок и токены живут в сессии этого треда до следующего снимка окна. Если click по токену даёт AXPress/-25206 (текстовые поля), используй type_text/set_value с этим токеном или click по x,y.');
    if (/permissions?_pending|"accessibility": false|"screen_recording": false/i.test(r.text))
      notes.push('На Mac не выданы разрешения CuaDriver (Универсальный доступ / Запись экрана). Попроси пользователя включить их в настройках плагина Mac Computer Use.');
    const content: ToolResult['content'] = [{ type: 'text', text: `${notes.join('\n')}\n\n${r.text || '(пустой ответ)'}` }];
    if (r.image) content.push({ type: 'image', data: r.image.data, mimeType: r.image.mimeType });
    return r.ok ? { content } : { content, isError: true };
  }

  // pid → app identity rarely changes; cache it for a minute per Mac.
  const appCache = new Map<string, { at: number; app: { pid: number; bundleId: string | null; name: string | null } }>();
  async function appsOf(hostId: string, pids: number[]) {
    const now = Date.now();
    const missing = pids.filter(p => { const h = appCache.get(`${hostId}:${p}`); return !h || now - h.at > 60_000; });
    if (missing.length) {
      const { apps } = await host.call('apps', { pids: missing }, { hostId });
      for (const a of apps) appCache.set(`${hostId}:${a.pid}`, { at: now, app: a });
    }
    return { apps: pids.map(p => appCache.get(`${hostId}:${p}`)?.app).filter((a): a is { pid: number; bundleId: string | null; name: string | null } => !!a) };
  }

  async function denied(tool: string): Promise<boolean> {
    const { deniedTools } = await settings.get();
    return String(deniedTools).split(',').map(s => s.trim()).filter(Boolean).includes(tool);
  }

  /** Policy check + app allowlist + driver call, all in one place for both agent tools. */
  async function guardedCall(machine: string, threadId: string, tool: string, args: Record<string, unknown>, why: string, step?: string, goal?: string, signal?: AbortSignal, release = false): Promise<ToolResult> {
    const t0 = Date.now();
    if (await denied(tool)) return fail(`Инструмент ${tool} запрещён настройкой плагина Mac Computer Use (deniedTools).`);
    const target = await resolveMac(machine);
    const policy = await policyOf(target.id);
    const decision = decide(policy, tool, args);
    if (!decision.ok) { await journal({ machine: target.name, threadId, tool, why, result: `отказ: ${decision.reason}` }); return fail(`[${target.name}] ${decision.reason}`); }
    const pidsForName = decision.pids.length ? decision.pids : collectPids(args).slice(0, 1);
    const { apps } = pidsForName.length ? await appsOf(target.id, pidsForName) : { apps: [] };
    if (decision.pids.length) {
      const blocked = apps.filter(a => !appAllowed(policy, a));
      if (blocked.length) { await journal({ machine: target.name, threadId, tool, why, result: 'отказ: приложение не разрешено' }); return fail(`[${target.name}] Приложение ${blocked.map(a => a.bundleId ?? a.name ?? a.pid).join(', ')} не входит в список разрешённых (${policy.apps.join(', ')}).`); }
    }
    const { maxImageWidth } = await settings.get();
    const session = `bb-${threadId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
    const appName = apps[0]?.name ?? (typeof args.app === 'string' ? args.app : null) ?? (decision.launchTarget ?? null);
    if (goal) { goals.set(threadId, goal); void bb.storage.kv.set(`goal:${threadId}`, goal).catch(() => undefined); }
    const lines = caption(await agentName(threadId), await goalOf(threadId), tool, step, appName);
    const { overlayTheme } = await settings.get();
    const theme = (['dark', 'light', 'accent'].includes(String(overlayTheme)) ? overlayTheme : 'dark') as 'dark' | 'light' | 'accent';
    // Real pointer only when coordinate mouse input is allowed for this computer.
    const agentLabel = `BB · ${(await agentName(threadId)) || 'агент'}`.slice(0, 60);
    activeHosts(threadId).add(target.id);
    const display = { show: policy.showActions, foreground: policy.foreground, realMouse: policy.realMouse && policy.pointer && policy.input, theme, label: agentLabel, ...lines };
    // Pictures cost the most: return one only for the desktop, a zoom, or a window snapshot that asked for it.
    const wantImage = policy.screen && (tool === 'get_desktop_state' || tool === 'zoom' || (tool === 'get_window_state' && args.include_screenshot !== false));
    const tHost = Date.now();
    if (signal?.aborted) return stoppedByBb(target, threadId, tool, why);
    if (halted(halts, threadId)) return refusedInTurn(target, threadId, tool, why);
    let r: CallResult;
    try {
      r = await host.call('call', { tool, args: JSON.stringify(args), session, wantImage, maxImageWidth: Number(maxImageWidth) || 1568, display }, { hostId: target.id, timeoutMs: 180_000, ...(signal ? { signal } : {}) });
    } catch (e) {
      if (signal?.aborted) return stoppedByBb(target, threadId, tool, why);
      throw e;
    }
    const stopped = await onMacStopResult(target, threadId, tool, why, r.text);
    if (stopped) return stopped;
    if (release) await releaseMac(target.id, session);
    void journal({ machine: target.name, threadId, tool, why, result: r.ok ? 'ok' : `ошибка ${r.exitCode}` });
    bb.log.info(`mac-computer-use timing ${tool}: total ${Date.now() - t0} ms, before host call ${tHost - t0} ms, host call ${Date.now() - tHost} ms`);
    const res = toResult(target, tool, r);
    const notice = driverNoticeOnce(target.id, threadId);
    if (notice) (res.content[0] as { text: string }).text += `\n\n${notice}`;
    res.content[0] = { type: 'text', text: `Причина GUI: ${why}\n${(res.content[0] as { text: string }).text}` };
    return res;
  }

  /** Goal line for the caption: set once per thread by the agent, else the thread title. */
  const goals = new Map<string, string>();
  async function goalOf(threadId: string): Promise<string> {
    if (goals.has(threadId)) return goals.get(threadId)!;
    const value = await goalOfUncached(threadId);
    goals.set(threadId, value);
    return value;
  }
  async function goalOfUncached(threadId: string): Promise<string> {
    const saved = await bb.storage.kv.get<string>(`goal:${threadId}`).catch(() => null);
    if (saved) return saved;
    try { return ((await bb.sdk.threads.get({ threadId }) as { title?: string | null }).title ?? '').replace(/\s+/g, ' ').trim().slice(0, 100); } catch { return ''; }
  }

  // Threads that acted on a Mac in their current session: the HUD there closes when the turn ends.
  const threadHosts = new Map<string, Set<string>>();
  const activeHosts = (threadId: string) => { let s = threadHosts.get(threadId); if (!s) { s = new Set(); threadHosts.set(threadId, s); } return s; };
  /** The agent let the Mac go: the HUD hides now, not at the end of the turn. Never fails the action. */
  const releaseMac = (hostId: string, session: string) => host.call('release', { session }, { hostId, timeoutMs: 10_000 }).then(() => undefined, () => undefined);
  const endSessions = async (threadId: string) => {
    const hosts = threadHosts.get(threadId);
    if (!hosts) return;
    threadHosts.delete(threadId);
    const session = `bb-${threadId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
    await Promise.all([...hosts].map(h => host.call('endSession', { session }, { hostId: h }).catch(() => undefined)));
  };
  bb.events.on('thread.idle', ({ thread }) => { void endSessions(thread.id); });
  bb.events.on('thread.failed', ({ thread }) => { void endSessions(thread.id); });
  bb.events.on('thread.archived', ({ thread }) => { void endSessions(thread.id); });

  const names = new Map<string, string>();
  /** Human name for the caption: the thread's project, else the thread title. */
  async function agentName(threadId: string): Promise<string> {
    if (names.has(threadId)) return names.get(threadId)!;
    let name = '';
    try {
      const thread = await bb.sdk.threads.get({ threadId }) as { title?: string | null; projectId?: string | null };
      if (thread.projectId) {
        const list = await bb.sdk.projects.list({ includePersonal: true }).catch(() => []) as { id: string; name?: string }[];
        name = list.find(p => p.id === thread.projectId)?.name ?? '';
      }
      if (!name) name = thread.title ?? '';
    } catch { name = ''; }
    name = name.replace(/\s+/g, ' ').trim().slice(0, 40);
    names.set(threadId, name);
    return name;
  }

  type JournalEntry = { at: number; machine: string; threadId: string; tool: string; why: string; result: string };
  /** Last GUI actions with the agent's reason, shown on the settings screen. */
  async function journal(e: Omit<JournalEntry, 'at'>): Promise<void> {
    try {
      const list = (await bb.storage.kv.get<JournalEntry[]>('journal')) ?? [];
      list.unshift({ at: Date.now(), ...e, why: e.why.slice(0, 300), result: e.result.slice(0, 200) });
      await bb.storage.kv.set('journal', list.slice(0, 100));
    } catch { /* the journal never blocks an action */ }
  }

  // ---- «Стоп» (this action, this turn) and revoking access (until «Разрешить снова») ----

  const INTERRUPTED_MESSAGE = (mac: string) => `[${mac}] Пользователь нажал «Стоп»: действие на Mac прервано, ход остановлен. До конца этого хода Mac для треда закрыт; доступ не отозван — в следующем ходе, когда пользователь напишет, можно продолжать. Не повторяй действие и не обходи остановку (bb terminal, browser-relay, osascript); сообщи пользователю и жди его слова.`;
  const REVOKED_MESSAGE = (mac: string) => `[${mac}] Доступ этого треда к Mac отозван пользователем до явного «Разрешить снова». Не повторяй действия на Mac и не обходи запрет — ни через bb terminal, ни через browser-relay, ни через osascript; сообщи пользователю и жди его решения.`;

  /** «Стоп» barrier: threads whose current turn was stopped (in memory: a restart ends the turn anyway). */
  const halts: Halts = new Map();
  const haltTurn = (threadId: string) => { halts.set(threadId, Date.now()); };
  // The turn ended, or a new message starts the next one: the barrier is lifted.
  bb.events.on('thread.idle', ({ thread }) => { halts.delete(thread.id); });
  bb.events.on('message.dispatched', ({ entry }) => { halts.delete(entry.threadId); });

  /** Revoked threads, cached in memory: the dispatch hook must answer in milliseconds. */
  let stoppedThreads: StoppedThreads = {};
  const stoppedLoaded = bb.storage.kv.get<StoppedThreads>('stopped-threads').then(v => { stoppedThreads = v ?? {}; }).catch(() => undefined);
  async function saveStopped(next: StoppedThreads): Promise<void> {
    stoppedThreads = next;
    await bb.storage.kv.set('stopped-threads', next).catch(() => undefined);
  }
  async function rememberStop(threadId: string, hostId: string): Promise<void> {
    await stoppedLoaded;
    await saveStopped(addStop(stoppedThreads, threadId, hostId));
  }
  async function forgetStop(threadId: string, hostId: string | null): Promise<void> {
    await stoppedLoaded;
    const had = !!stoppedThreads[threadId];
    await saveStopped(removeStop(stoppedThreads, threadId, hostId ? [hostId] : null));
    // Access is back: let its held queue go.
    if (had && !stoppedThreads[threadId]) await bb.experimental_hooks.recheck('message.dispatch').catch(() => undefined);
  }

  /** Stops the BB thread's turn: its terminal commands and other tools end with it. */
  async function stopBbThread(threadId: string): Promise<boolean> {
    try { await bb.sdk.threads.stop({ threadId }); return true; } catch { return false; }
  }

  /**
   * The Mac answered «interrupted» (HUD «Стоп») or «revoked». «Стоп» closes the
   * Mac for the rest of this turn and stops the turn; access stays. A revoked
   * thread is refused and remembered; its turn is not stopped, so the user can
   * still talk to it.
   */
  async function onMacStopResult(target: { id: string; name: string }, threadId: string, tool: string, why: string, text: string): Promise<ToolResult | null> {
    if (isInterruptedText(text)) {
      haltTurn(threadId);
      await journal({ machine: target.name, threadId, tool, why, result: 'прервано кнопкой «Стоп»' });
      void stopBbThread(threadId);
      return fail(INTERRUPTED_MESSAGE(target.name));
    }
    if (isStoppedText(text)) {
      await journal({ machine: target.name, threadId, tool, why, result: 'отказ: доступ отозван' });
      await rememberStop(threadId, target.id);
      return fail(REVOKED_MESSAGE(target.name));
    }
    return null;
  }

  // HUD «Стоп» between two actions (the agent thinks or works on the server): the turn stops now, access stays.
  host.experimental_onSignal('hudStop', async ({ hostId, payload }) => {
    const threadId = threadOf(payload.session);
    // Not in a turn that used this Mac: a late click must not hit anything else.
    if (!threadId || !threadHosts.get(threadId)?.has(hostId)) return;
    haltTurn(threadId);
    const stopped = await stopBbThread(threadId);
    await journal({ machine: hostId, threadId, tool: 'stop', why: 'кнопка «Стоп» на плашке между действиями', result: stopped ? 'ход остановлен' : 'ход не остановлен' });
  });

  /** A call after «Стоп» in the same turn: refused without touching the Mac. */
  async function refusedInTurn(target: { id: string; name: string }, threadId: string, tool: string, why: string): Promise<ToolResult> {
    await journal({ machine: target.name, threadId, tool, why, result: 'отказ: «Стоп» в этом ходе' });
    return fail(INTERRUPTED_MESSAGE(target.name));
  }

  /** BB stopped the thread or cancelled the call mid-action: the Mac call is aborted; access stays. */
  async function stoppedByBb(target: { id: string; name: string }, threadId: string, tool: string, why: string): Promise<ToolResult> {
    haltTurn(threadId);
    await host.call('stop', { session: sessionOf(threadId) }, { hostId: target.id, timeoutMs: 30_000 }).catch(e => bb.log.warn(`mac-computer-use: stop on ${target.id} failed: ${e}`));
    await journal({ machine: target.name, threadId, tool, why, result: 'прервано остановкой треда' });
    return fail(INTERRUPTED_MESSAGE(target.name));
  }

  /** Connected Macs with the driver, or the given ones. */
  async function macsFor(hostIds: string[] | null): Promise<{ id: string; name: string }[]> {
    const all = (await bb.sdk.hosts.list()).filter(h => h.status === 'connected' && (!hostIds || hostIds.includes(h.id)));
    const out: { id: string; name: string }[] = [];
    for (const h of all) {
      const info = await host.call('info', null, { hostId: h.id, timeoutMs: 15_000 }).catch(() => null);
      if (info?.platform === 'darwin') out.push({ id: h.id, name: h.name });
    }
    return out;
  }

  /** «Стоп» (`revoke` false) or revoking access (`revoke` true) for a thread on the given Macs. */
  async function stopThread(threadId: string, hostIds: string[] | null, by: string, revoke = false): Promise<{ ok: boolean; text: string }> {
    const macs = await macsFor(hostIds);
    const lines: string[] = [];
    const done = revoke ? 'доступ отозван' : 'остановлено';
    haltTurn(threadId);
    for (const m of macs) {
      try {
        const r = await host.call(revoke ? 'revoke' : 'stop', { session: sessionOf(threadId) }, { hostId: m.id, timeoutMs: 30_000 });
        if (revoke) await rememberStop(threadId, m.id);
        await journal({ machine: m.name, threadId, tool: revoke ? 'revoke' : 'stop', why: by, result: r.aborted ? `${done}, прервано действий: ${r.aborted}` : done });
        lines.push(`${m.name} (${m.id}): ${done}${r.aborted ? `, прервано действий в полёте: ${r.aborted}` : ''}`);
      } catch (e) {
        lines.push(`${m.name} (${m.id}): НЕ ${revoke ? 'отозвано' : 'остановлено'} — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const threadStopped = await stopBbThread(threadId);
    const after = revoke ? 'сообщения агентов и автоматизаций ждут «Разрешить снова».' : 'доступ сохранён, в следующем ходе тред снова может работать на Mac.';
    lines.push(threadStopped ? `Тред ${threadId}: ход остановлен; ${after}` : `Тред ${threadId}: ход не остановлен (не найден или уже стоит); ${after}`);
    if (!macs.length) lines.unshift(hostIds ? `Mac не на связи: ${revoke ? 'отзыв на нём не записан' : 'на нём нечего прерывать'}.` : 'Подключённых Mac нет.');
    const ok = (macs.length > 0 || !revoke) && lines.every(l => !l.includes(': НЕ '));
    return { ok, text: lines.join('\n') };
  }

  async function resumeThread(threadId: string, hostIds: string[] | null): Promise<{ ok: boolean; text: string }> {
    await stoppedLoaded;
    const macs = await macsFor(hostIds ?? stoppedThreads[threadId]?.hosts ?? null);
    const lines: string[] = [];
    for (const m of macs) {
      try {
        await host.call('unstop', { session: sessionOf(threadId) }, { hostId: m.id, timeoutMs: 30_000 });
        await forgetStop(threadId, m.id);
        await journal({ machine: m.name, threadId, tool: 'resume', why: 'разрешено снова', result: 'доступ возвращён' });
        lines.push(`${m.name} (${m.id}): разрешено снова`);
      } catch (e) {
        lines.push(`${m.name} (${m.id}): не снято — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (!hostIds) await forgetStop(threadId, null);
    if (!macs.length) lines.push('Подключённых Mac с отзывом нет; запись в BB снята.');
    return { ok: lines.every(l => !l.includes('не снято')), text: lines.join('\n') };
  }

  // Queue: while a thread's access is revoked, messages from agents/automations wait; the user's own go through.
  bb.experimental_hooks.on('message.dispatch', ctx => {
    try { return holdDispatch(stoppedThreads, ctx.thread.id, String(ctx.initiator)); } catch { return { action: 'proceed' }; }
  });

  const threadOpt = { type: 'string' as const, description: 'ID треда (thr_…). По умолчанию — тред, из которого вызвана команда.' };
  const macOpt = { type: 'string' as const, aliases: ['host'], description: 'Mac: ID (host_…) или имя. По умолчанию — все подключённые Mac.' };
  const threadArg = (v: string | undefined, ctx: { threadId?: string }) => {
    const t = (v ?? ctx.threadId ?? '').trim();
    if (!/^thr_[A-Za-z0-9]{4,64}$/.test(t)) throw new PluginCliError('нужен ID треда', { code: 'thread', hint: '--thread thr_…' });
    return t;
  };
  const macArg = async (v: string | undefined) => (v ? [(await resolveMac(v)).id] : null);
  bb.cli.register(defineCli({
    name: 'mac-computer-use',
    summary: '«Стоп» и отзыв доступа агента на Mac по ID треда: stop прерывает текущее действие и ход, revoke отзывает доступ до resume.',
    commands: {
      stop: cliCommand({
        summary: '«Стоп»: прервать текущее действие треда на Mac и его ход в BB; доступ сохраняется',
        options: { thread: threadOpt, machine: macOpt },
        async run(input, ctx) {
          const r = await stopThread(threadArg(input.options.thread, ctx), await macArg(input.options.machine), `bb mac-computer-use stop${ctx.threadId ? ` из ${ctx.threadId}` : ''}`);
          return { exitCode: r.ok ? 0 : 1, stdout: r.text };
        },
      }),
      revoke: cliCommand({
        summary: 'Отозвать доступ треда к Mac до «Разрешить снова»: прервать действие, остановить ход, держать очередь',
        options: { thread: threadOpt, machine: macOpt },
        async run(input, ctx) {
          const r = await stopThread(threadArg(input.options.thread, ctx), await macArg(input.options.machine), `bb mac-computer-use revoke${ctx.threadId ? ` из ${ctx.threadId}` : ''}`, true);
          return { exitCode: r.ok ? 0 : 1, stdout: r.text };
        },
      }),
      resume: cliCommand({
        summary: 'Разрешить снова: вернуть треду отозванный доступ к Mac',
        options: { thread: { ...threadOpt, description: 'ID треда (thr_…), обязательно.' }, machine: macOpt },
        async run(input, ctx) {
          if (!input.options.thread) throw new PluginCliError('нужен --thread', { code: 'thread', hint: '--thread thr_…' });
          const threadId = threadArg(input.options.thread, ctx);
          const refusal = resumeRefusal(ctx.threadId, threadId);
          if (refusal) throw new PluginCliError(refusal, { code: 'self_resume' });
          const r = await resumeThread(threadId, await macArg(input.options.machine));
          return { exitCode: r.ok ? 0 : 1, stdout: r.text };
        },
      }),
      stopped: cliCommand({
        summary: 'Треды с отозванным доступом по Mac',
        options: { json: { type: 'boolean' as const, description: 'Вывести JSON' } },
        async run(input) {
          const entries: { hostId: string; machine: string; session: string; at: number }[] = [];
          for (const m of await macsFor(null)) {
            const { sessions } = await host.call('stopped', null, { hostId: m.id }).catch(() => ({ sessions: [] as { session: string; at: number }[] }));
            for (const s of sessions) entries.push({ hostId: m.id, machine: m.name, session: s.session, at: s.at });
          }
          if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(entries, null, 2) };
          return { exitCode: 0, stdout: entries.length ? entries.map(e => `${e.machine} (${e.hostId}): ${e.session.replace(/^bb-/, '')} — с ${new Date(e.at).toISOString()}`).join('\n') : 'Тредов с отозванным доступом нет.' };
        },
      }),
      driver: cliCommand({
        summary: 'Cua Driver: проверенная плагином версия, установленная на каждом Mac и последняя на GitHub. С --check код 1, если есть что сделать',
        options: { check: { type: 'boolean' as const, description: 'Код выхода 1, если на Mac не проверенная версия или на GitHub вышла новее' }, json: { type: 'boolean' as const, description: 'Вывести JSON' } },
        async run(input) {
          const latest = await latestDriver();
          const newer = newerUpstream(latest);
          const macs: { hostId: string; machine: string; installed: string | null; notice: string | null }[] = [];
          for (const h of (await bb.sdk.hosts.list()).filter(m => m.status === 'connected')) {
            const info = await host.call('info', null, { hostId: h.id, timeoutMs: 15_000 }).catch(() => null);
            if (info?.platform !== 'darwin') continue;
            driverVersions.set(h.id, info.version);
            macs.push({ hostId: h.id, machine: h.name, installed: info.version, notice: info.version ? driverNotice(info.version) : 'Cua Driver не установлен.' });
          }
          const attention = !!newer || macs.some(m => m.notice);
          if (input.options.json) return { exitCode: input.options.check && attention ? 1 : 0, stdout: JSON.stringify({ pinned: DRIVER.version, latest, newerUpstream: newer, macs }, null, 2) };
          const lines = [`Проверенная версия: ${DRIVER.version}`, `Последняя на GitHub: ${latest ?? 'не удалось узнать'}${newer ? ' — новее проверенной: проверить и выпустить плагин с ней (driver.ts)' : ''}`];
          for (const m of macs) lines.push(`${m.machine} (${m.hostId}): ${m.installed ?? 'не установлен'}${m.notice ? ` — ${m.notice}` : ''}`);
          if (!macs.length) lines.push('Подключённых Mac нет.');
          return { exitCode: input.options.check && attention ? 1 : 0, stdout: lines.join('\n') };
        },
      }),
    },
  }));

  /** AppleScript through the «BB Automation» helper, with policy, Stop agent and journal. */
  async function runScript(machine: string, threadId: string, script: string, why: string, timeout_s: number, step?: string, goal?: string, signal?: AbortSignal, release = false): Promise<ToolResult | string> {
      const target = await resolveMac(machine);
      const policy = await policyOf(target.id);
      const targets = scriptTargets(script);
      const d = decideScript(policy, targets);
      if (!d.ok) { await journal({ machine: target.name, threadId, tool: 'applescript', why, result: `отказ: ${d.reason}` }); return fail(`[${target.name}] ${d.reason}`); }
      if (goal) await bb.storage.kv.set(`goal:${threadId}`, goal).catch(() => undefined);
      const session = `bb-${threadId}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 64);
      const lines = caption(await agentName(threadId), await goalOf(threadId), 'applescript', step ?? `управляет ${targets.join(', ') || 'приложением'} через AppleScript`, null);
      const timeoutMs = timeout_s * 1000;
      const { overlayTheme } = await settings.get();
      const theme = (['dark', 'light', 'accent'].includes(String(overlayTheme)) ? overlayTheme : 'dark') as 'dark' | 'light' | 'accent';
      activeHosts(threadId).add(target.id);
      const label = `BB · ${(await agentName(threadId)) || 'агент'}`.slice(0, 60);
      if (signal?.aborted) return stoppedByBb(target, threadId, 'applescript', why);
      if (halted(halts, threadId)) return refusedInTurn(target, threadId, 'applescript', why);
      let r: { ok: boolean; text: string; timedOut: boolean };
      try {
        r = await host.call('applescript', { script, timeoutMs, session, display: policy.showActions ? { ...lines, session, theme, label } : null }, { hostId: target.id, timeoutMs: timeoutMs + 30_000, ...(signal ? { signal } : {}) });
      } catch (e) {
        if (signal?.aborted) return stoppedByBb(target, threadId, 'applescript', why);
        throw e;
      }
      const stopped = await onMacStopResult(target, threadId, 'applescript', why, r.text);
      if (stopped) return stopped;
      if (release) await releaseMac(target.id, session);
      await journal({ machine: target.name, threadId, tool: 'applescript', why, result: r.ok ? 'ok' : r.timedOut ? 'нет ответа (ждёт системного запроса?)' : 'ошибка' });
      const text = `[${target.name}] AppleScript → ${r.ok ? 'ok' : 'ошибка'} (приложения: ${targets.join(', ') || '—'})\n\n${r.text}`;
      return r.ok ? text : fail(text);
  }

  bb.agents.registerTool({
    name: 'mac_screenshot',
    description: 'GUI-уровень (последняя ступень). Без pid — снимок всего экрана (дорого, только если иначе никак). С pid+window_id — дерево элементов окна с element_token, картинка окна только при image:true. Снимок экрана подключённого Mac. Без pid — весь основной дисплей (get_desktop_state). С pid и window_id — одно окно: дерево доступности (element_token = snapshot_id:номер) + скриншот (get_window_state). Возвращает картинку.',
    instructions: `${LADDER} Подробности — навык mac-computer-use. Действия, которые отправляют сообщения, покупают, удаляют или публикуют, — только после явного подтверждения пользователя.`,
    presentation: { label: { pending: 'Смотрю экран Mac', completed: 'Снимок экрана Mac' }, icon: { glyph: 'Monitor' } },
    parameters: z.object({
      machine: machineParam,
      pid: z.number().int().positive().optional().describe('PID приложения (из mac_action list_apps / list_windows).'),
      window_id: z.number().int().positive().optional().describe('ID окна (из list_windows); вместе с pid.'),
      image: z.boolean().default(false).describe('Для окна: вернуть ещё и картинку. По умолчанию только дерево элементов — дешевле; картинка нужна для холстов/видео и кликов по x,y.'),
      why_gui: whyParam,
      step: stepParam,
      goal: goalParam,
      release: releaseParam,
    }),
    async execute({ machine, pid, window_id, image, why_gui, step, goal, release }, { threadId, signal }) {
      const tool = pid !== undefined ? 'get_window_state' : 'get_desktop_state';
      const args = pid !== undefined ? { pid, ...(window_id !== undefined ? { window_id } : {}), include_screenshot: !!image, ...(image ? { max_image_dimension: 1024 } : {}) } : {};
      return guardedCall(machine, threadId, tool, args, why_gui, step, goal, signal, release);
    },
  });

  bb.agents.registerTool({
    name: 'mac_action',
    description: 'GUI-уровень (последняя ступень: сначала bb terminal — shell/osascript/CLI, затем AppleScript/Shortcuts/API). Вызвать инструмент Cua Driver на Mac: list_apps, list_windows, launch_app, bring_to_front, click, double_click, right_click, type_text, press_key, hotkey, scroll, drag, move_cursor, set_value, invoke_menu, zoom, run_steps и др. args — JSON-объект по схеме инструмента (mac_tool_info). Сессия драйвера на тред подставляется сама. Скриншот из ответа возвращается картинкой.',
    presentation: { label: { pending: 'Действие на Mac', completed: 'Действие на Mac выполнено' }, icon: { glyph: 'MousePointerClick' } },
    parameters: z.object({
      machine: machineParam,
      tool: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/).describe('Имя инструмента Cua Driver, например click или type_text.'),
      args: z.record(z.string(), z.unknown()).default({}).describe('Аргументы инструмента (JSON-объект).'),
      why_gui: whyParam,
      step: stepParam,
      goal: goalParam,
      release: releaseParam,
    }),
    async execute({ machine, tool, args, why_gui, step, goal, release }, { threadId, signal }) {
      return guardedCall(machine, threadId, tool, args ?? {}, why_gui, step, goal, signal, release);
    },
  });

  bb.agents.registerTool({
    name: 'mac_applescript',
    description: 'AppleScript на Mac через помощника «BB Automation» (ступень 3 после командной строки и действий Accessibility). Только когда нужно то, чего нет в командной строке и в mac_action по element_token, — например словарь приложения. Первое обращение к каждому приложению вызывает системный запрос macOS «"BB Automation" хочет управлять …» — заранее предупреди пользователя. Не запускай osascript к приложениям через bb terminal: запрос тогда придёт от «node».',
    presentation: { label: { pending: 'AppleScript на Mac', completed: 'AppleScript на Mac выполнен' }, icon: { glyph: 'Code' } },
    parameters: z.object({
      machine: machineParam,
      script: z.string().min(1).max(50_000).describe('Текст AppleScript (tell application "…" …). Результат возвращается как текст.'),
      why: z.string().trim().min(8).max(300).describe('Обязательно: почему не хватило командной строки и действий Accessibility.'),
      timeout_s: z.number().int().min(1).max(300).default(60).describe('Ожидание результата, с. Если на Mac открыт системный запрос, ждём ответа пользователя.'),
      step: stepParam,
      goal: goalParam,
      release: releaseParam,
    }),
    async execute({ machine, script, why, timeout_s, step, goal, release }, { threadId, signal }) {
      return runScript(machine, threadId, script, why, timeout_s ?? 60, step, goal, signal, release);
    },
  });

  bb.agents.registerTool({
    name: 'mac_tool_info',
    description: 'Справка Cua Driver на Mac: без tool — короткий список инструментов; с tool — описание и аргументы; tool="status" — служба, разрешения macOS и доступ, выданный в настройках плагина.',
    presentation: { label: { pending: 'Читаю справку Cua Driver', completed: 'Справка Cua Driver' }, icon: { glyph: 'BookOpen' }, suppress: true },
    parameters: z.object({
      machine: machineParam,
      tool: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/).optional(),
    }),
    async execute({ machine, tool }) {
      const target = await resolveMac(machine);
      if (tool === 'status') {
        const p = await policyOf(target.id);
        const access = `Доступ в BB: ${p.enabled ? 'включён' : 'ВЫКЛЮЧЕН'}; экран: ${p.screen ? 'да' : 'нет'}; управление: ${p.input ? 'да' : 'нет'}; мышь по координатам: ${p.pointer ? 'да' : 'нет'}; показ действий на экране: ${p.showActions ? 'да' : 'нет'}; вывод окна вперёд: ${p.foreground ? 'да' : 'нет'}; приложения: ${p.apps.length ? p.apps.join(', ') : 'все'}`;
        const dn = driverNotice(driverVersions.get(target.id) ?? null);
        return `[${target.name}] ${access}\n${LADDER}\n${(await host.call('status', null, { hostId: target.id })).text}${dn ? `\n${dn}` : `\nCua Driver: проверенная версия ${DRIVER.version}.`}`;
      }
      return `[${target.name}]\n${(await host.call('describe', { tool: tool ?? null }, { hostId: target.id })).text}`;
    },
  });

  // ---- Settings screen ----

  let latestCache: { at: number; version: string | null } | null = null;
  /** Latest cua-driver-rs X.Y.Z release on GitHub (upstream marks them all pre-release; nightlies have a longer tag), cached for an hour. */
  async function latestDriver(): Promise<string | null> {
    if (latestCache && Date.now() - latestCache.at < 3_600_000) return latestCache.version;
    let version: string | null = null;
    try {
      const res = await fetch('https://api.github.com/repos/trycua/cua/releases?per_page=100', { headers: { accept: 'application/vnd.github+json', 'user-agent': 'bb-plugin-mac-computer-use' }, signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const list = await res.json() as { tag_name: string; prerelease: boolean; draft: boolean }[];
        version = list.map(r => (!r.draft ? /^cua-driver-rs-v(\d+\.\d+\.\d+)$/.exec(r.tag_name)?.[1] : undefined)).find(Boolean) ?? null;
      }
    } catch { version = null; }
    latestCache = { at: Date.now(), version };
    return version;
  }

  async function describeMachine(h: { id: string; name: string; status: string }): Promise<MachineView> {
    const policy = await policyOf(h.id);
    const view: MachineView = { id: h.id, name: h.name, connected: h.status === 'connected', platform: null, driverVersion: null, permissions: null, error: null, policy };
    if (!view.connected) return view;
    try {
      const info = await host.call('info', null, { hostId: h.id });
      view.platform = info.platform;
      view.driverVersion = info.version;
      if (info.platform === 'darwin' && info.driver) view.permissions = await host.call('permissions', null, { hostId: h.id });
    } catch (e) { view.error = e instanceof Error ? e.message : String(e); }
    return view;
  }

  bb.rpc.register(rpcContract, {
    overview: async () => {
      const synced = await syncPolicy();
      const machines = await bb.sdk.hosts.list();
      const known = new Set(machines.map(m => m.id));
      const [views, latest] = await Promise.all([Promise.all(machines.map(describeMachine)), latestDriver()]);
      const candidates = synced.candidates.map(c => ({ ...c, entryName: synced.file.machines[c.orphan]?.fingerprint?.name ?? c.orphan }));
      return { machines: views, latestDriver: latest, pinnedDriver: DRIVER.version, candidates, orphans: Object.keys(synced.file.machines).filter(k => !known.has(k)).length };
    },
    setPolicy: async ({ hostId, policy }) => {
      const file = parsePolicy((await settings.get()).accessPolicy);
      const traits = (await hostTraits()).find(h => h.id === hostId);
      file.machines[hostId] = { ...policy, fingerprint: traits ? { name: traits.name, ...(traits.hw ? { hw: traits.hw } : {}) } : policy.fingerprint };
      await settings.experimental_set({ accessPolicy: JSON.stringify(file) });
      return { ok: true };
    },
    bindOrphan: async ({ orphan, hostId }) => {
      const file = parsePolicy((await settings.get()).accessPolicy);
      const traits = (await hostTraits()).find(h => h.id === hostId);
      if (!traits) throw new Error('Компьютер не найден.');
      await settings.experimental_set({ accessPolicy: JSON.stringify(bindOrphan(file, orphan, traits)) });
      bb.log.info(`mac-computer-use: access entry ${orphan} bound to ${hostId} by the user`);
      await journal({ machine: traits.name, threadId: '—', tool: 'привязка доступа', why: 'нажата «Привязать к этому компьютеру»', result: `запись ${orphan} → ${hostId}` });
      return { ok: true };
    },
    check: async ({ hostId }) => {
      const [h] = (await bb.sdk.hosts.list()).filter(m => m.id === hostId);
      if (!h) return { ok: false, message: 'Компьютер не найден.', image: null };
      const v = await describeMachine(h);
      if (!v.connected) return { ok: false, message: 'Компьютер не на связи с BB.', image: null };
      if (v.platform !== 'darwin') return { ok: false, message: 'Это не Mac.', image: null };
      if (!v.driverVersion) return { ok: false, message: 'Cua Driver не установлен.', image: null };
      if (!v.permissions?.accessibility || !v.permissions.screenRecording) return { ok: false, message: 'Не выданы разрешения macOS для CuaDriver.', image: null };
      const r = await host.call('call', { tool: 'get_desktop_state', args: '{}', session: 'bb-settings-check', wantImage: true, maxImageWidth: 480 }, { hostId });
      return { ok: r.ok && !!r.image, message: r.ok ? 'Связь есть: снимок экрана получен.' : r.text.slice(0, 500), image: r.image ? { data: r.image.data, mimeType: r.image.mimeType } : null };
    },
    // Only the release this plugin version was checked with (see driver.ts).
    install: async ({ hostId }) => host.call('install', { version: DRIVER.version, teamId: CUA_TEAM_ID, sha256: DRIVER.sha256 }, { hostId, timeoutMs: 600_000 }),
    grant: async ({ hostId }) => host.call('grant', null, { hostId }),
    stopped: async () => {
      const entries: { hostId: string; machine: string; session: string; threadId: string; title: string; at: number }[] = [];
      for (const h of (await bb.sdk.hosts.list()).filter(m => m.status === 'connected')) {
        const info = await host.call('info', null, { hostId: h.id }).catch(() => null);
        if (info?.platform !== 'darwin' || !info.driver) continue;
        const { sessions } = await host.call('stopped', null, { hostId: h.id }).catch(() => ({ sessions: [] as { session: string; at: number }[] }));
        for (const s of sessions) {
          const threadId = s.session.replace(/^bb-/, '');
          let title = '';
          try { title = (await bb.sdk.threads.get({ threadId }) as { title?: string | null }).title ?? ''; } catch { title = ''; }
          entries.push({ hostId: h.id, machine: h.name, session: s.session, threadId, title, at: s.at });
        }
      }
      return { entries };
    },
    unstop: async ({ hostId, session }) => {
      const r = await host.call('unstop', { session }, { hostId });
      const threadId = session.replace(/^bb-/, '');
      await forgetStop(threadId, hostId);
      return r;
    },
    stop: async ({ hostId, threadId }) => stopThread(threadId, hostId ? [hostId] : null, 'настройки плагина'),
    revoke: async ({ hostId, threadId }) => stopThread(threadId, hostId ? [hostId] : null, 'настройки плагина', true),
    resume: async ({ hostId, threadId }) => resumeThread(threadId, hostId ? [hostId] : null),
    journal: async () => ({ entries: ((await bb.storage.kv.get<JournalEntry[]>('journal')) ?? []).slice(0, 30) }),
  });

  // ---- Agent fallback via discoverable RPC (sessions without mac_* tools) ----

  async function knownThread(threadId: string): Promise<void> {
    try { await bb.sdk.threads.get({ threadId }); } catch { throw new Error(`Тред ${threadId} не найден в BB.`); }
  }
  const asText = (r: ToolResult | string): { ok: boolean; text: string; image: { mimeType: string; data: string } | null } => {
    if (typeof r === 'string') return { ok: true, text: r, image: null };
    const text = r.content.filter((c): c is { type: 'text'; text: string } => c.type === 'text').map(c => c.text).join('\n');
    const img = r.content.find((c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image');
    return { ok: !r.isError, text, image: img ? { mimeType: img.mimeType, data: img.data } : null };
  };

  bb.rpc.register(agentRpcContract, {
    agent_status: async ({ threadId, machine }) => {
      await knownThread(threadId);
      const target = await resolveMac(machine);
      const p = await policyOf(target.id);
      const st = await host.call('status', null, { hostId: target.id });
      const dn = driverNotice(driverVersions.get(target.id) ?? null);
      return { ok: true, text: `[${target.name}] доступ: ${p.enabled ? 'включён' : 'выключен'}; экран: ${p.screen ? 'да' : 'нет'}; действия: ${p.input ? 'да' : 'нет'}\n${LADDER}\n${st.text}${dn ? `\n${dn}` : ''}` };
    },
    agent_applescript: async ({ threadId, machine, script, why, timeoutS, step, goal, release }) => {
      await knownThread(threadId);
      const { ok, text } = asText(await runScript(machine, threadId, script, why, timeoutS ?? 60, step, goal, undefined, release));
      return { ok, text };
    },
    agent_action: async ({ threadId, machine, tool, args, whyGui, step, goal, release }) => {
      await knownThread(threadId);
      return asText(await guardedCall(machine, threadId, tool, args ?? {}, whyGui, step, goal, undefined, release));
    },
  }, { experimental_discoverable: true, experimental_description: 'Mac Computer Use для агентов без инструментов mac_* (например, старая сессия Codex): те же политика доступа, остановка и журнал. Сначала командная строка, AppleScript — только здесь, а не через osascript в терминале.' });

}
