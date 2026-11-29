import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiJsDir = path.resolve(here, '../ui/js');

function loadClassic(scripts) {
  const ctx = {
    console,
    setTimeout,
    clearTimeout
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const name of scripts) {
    const src = fs.readFileSync(path.join(uiJsDir, name), 'utf8');
    vm.runInContext(src, ctx, { filename: name });
  }
  return ctx.QB;
}

// 1. Board model: commander pinning, deduplication & presence badges
{
  const QB = loadClassic(['board.js']);
  const { buildModel, isCommander, sessionPresence, shouldKeepHeadlessOnDetach } = QB.board;

  const sessions = [
    {
      session_id: 'ses_cmd_offline',
      title: 'Old Commander',
      working_dir: '/work/alpha',
      kind: 'root',
      role: 'hub-commander',
      is_commander: true,
      live: false,
      attached_clients: 0,
      last_active_ms: 5000,
      state: 'idle'
    },
    {
      session_id: 'ses_cmd_live',
      title: 'Hub Commander',
      working_dir: '/work/alpha',
      kind: 'root',
      role: 'hub-commander',
      is_commander: true,
      managed_headless: true,
      is_headless: true,
      live: true,
      attached_clients: 0,
      last_active_ms: 4000,
      state: 'idle'
    },
    {
      session_id: 'ses_attached',
      title: 'TUI Window',
      working_dir: '/work/alpha',
      kind: 'root',
      live: true,
      attached_clients: 1,
      is_headless: false,
      managed_headless: false,
      last_active_ms: 3000,
      state: 'streaming'
    },
    {
      session_id: 'ses_headless',
      title: 'Background Worker',
      working_dir: '/work/beta',
      kind: 'root',
      live: true,
      attached_clients: 0,
      is_headless: true,
      managed_headless: true,
      last_active_ms: 2000,
      state: 'idle'
    },
    {
      session_id: 'ses_offline',
      title: 'Archived Task',
      working_dir: '/work/beta',
      kind: 'root',
      live: false,
      attached_clients: 0,
      last_active_ms: 1000,
      state: 'idle'
    }
  ];

  // Presence classification locked with cea-jcode
  assert.equal(sessionPresence(sessions[2]).kind, 'attached');
  assert.equal(sessionPresence(sessions[2]).label, '前端在线');
  assert.equal(sessionPresence(sessions[3]).kind, 'headless');
  assert.equal(sessionPresence(sessions[3]).label, '无头托管');
  assert.equal(sessionPresence(sessions[4]).kind, 'offline');
  assert.equal(sessionPresence(sessions[4]).label, '离线历史');

  // Commander & detach keep-alive predicate
  assert.equal(isCommander(sessions[1]), true);
  assert.equal(shouldKeepHeadlessOnDetach(sessions[1]), true);
  assert.equal(shouldKeepHeadlessOnDetach(sessions[3]), true);
  assert.equal(shouldKeepHeadlessOnDetach(sessions[2]), false);

  // buildModel pins live commander first and excludes it from duplicate group listing
  const model = buildModel(sessions, { filter: 'all', dir: null, projectPath: '/work/alpha' });
  assert.equal(model.commander.root.session_id, 'ses_cmd_live');
  const listedIds = model.groups.flatMap((g) => g.cards.map((c) => c.root.session_id));
  assert.ok(!listedIds.includes('ses_cmd_live'), 'pinned commander should not duplicate in regular groups');
  assert.ok(listedIds.includes('ses_attached'));
  assert.ok(listedIds.includes('ses_headless'));
  assert.ok(listedIds.includes('ses_offline'));

  // Only commander present => board is NOT empty ('none')
  const onlyCmd = buildModel([sessions[1]], { filter: 'all' });
  assert.equal(onlyCmd.commander.root.session_id, 'ses_cmd_live');
  assert.equal(onlyCmd.empty, null);
}

// 2. API protocol: createSession dedicated channel + attach keep_headless_on_detach
{
  const QB = loadClassic(['api.js']);
  const opened = [];
  const closed = [];
  const sent = [];
  const listeners = new Map();

  const transport = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev).add(fn);
    },
    emit(ev, ...args) {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
    async openChan(chan) { opened.push(chan); },
    closeChan(chan) { closed.push(chan); },
    send(chan, frame) {
      sent.push({ chan, frame });
      if (frame.req === 'create_session') {
        queueMicrotask(() => transport.emit('frame', chan, {
          v: 1,
          reply_to: frame.id,
          ev: 'session',
          session: { session_id: 'ses_new_cmd', title: frame.title, working_dir: frame.working_dir }
        }));
      } else if (frame.req === 'attach_session') {
        queueMicrotask(() => transport.emit('frame', chan, {
          v: 1,
          reply_to: frame.id,
          ev: 'session',
          session: { session_id: frame.session_id, status: 'idle' }
        }));
      }
    }
  };

  const api = QB.api.createApi(transport);

  const created = await api.createSession({
    workingDir: '/work/termul',
    title: 'Hub Commander',
    role: 'hub-commander',
    managedHeadless: true,
    isCommander: true
  });
  assert.equal(created.session_id, 'ses_new_cmd');
  assert.equal(sent[0].chan, 'create:1');
  assert.equal(sent[0].frame.req, 'create_session');
  assert.equal(sent[0].frame.working_dir, '/work/termul');
  assert.equal(sent[0].frame.title, 'Hub Commander');
  assert.equal(sent[0].frame.role, 'hub-commander');
  assert.equal(sent[0].frame.managed_headless, true);
  assert.equal(sent[0].frame.is_commander, true);
  assert.ok(closed.includes('create:1'), 'ephemeral create channel must close after reply');

  await api.openSession('ses_new_cmd', '/work/termul', { keepHeadlessOnDetach: true });
  assert.equal(sent[1].chan, 's:ses_new_cmd');
  assert.equal(sent[1].frame.req, 'attach_session');
  assert.equal(sent[1].frame.keep_headless_on_detach, true);

  await api.openSession('ses_regular', '/work/termul');
  assert.equal(sent[2].frame.req, 'attach_session');
  assert.equal('keep_headless_on_detach' in sent[2].frame, false);
}

console.log('ui_board_contract.test.mjs: ALL PASSED');
