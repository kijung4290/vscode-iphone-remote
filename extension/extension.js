const vscode = require('vscode');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { exec, execFile, spawn } = require('child_process');
const { AgentWorkspace } = require('./agent-workspace');
const { getIphoneWebAppHtml } = require('./mobile-page');
const { TerminalMirror } = require('./terminal-mirror');
const workspace = new AgentWorkspace(vscode, path.join(process.env.LOCALAPPDATA || __dirname, 'vscode-remote', 'agent-workspace.json'));
const terminalMirror = new TerminalMirror(vscode, (msg) => logAction(msg));

// 원격 접속은 Tailscale(내 계정 기기 전용)로만 연다. 리모컨 서버는 이 PC 안(127.0.0.1)에서만 듣는다.
const TAILSCALE_EXE = 'C:\\Program Files\\Tailscale\\tailscale.exe';
const STATE_FILE = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'state.json');
const REMOTE_PORT = 7788;
const PC_CONTROL_PS1 = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'pc-control.ps1');

// 아이폰 푸시 알림: VAPID 키와 구독(아이폰마다 1개)을 이 파일에 보관한다
const PUSH_FILE = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'push.json');
let webpush = null;
try { webpush = require('web-push'); } catch (e) {}
// 구독 요청은 Tailscale 주소(https://<기기>.<tailnet>.ts.net)에서 연 페이지에서만 받는다
const TAILNET_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/i;

const AGENTS = [
  {
    id: 'claude',
    commandId: 'aiTerminalStudio.runClaude',
    name: '클로드',
    termName: '🤖 클로드',
    cmd: 'claude',
    statusBarText: '$(sparkle) 클로드',
    tooltip: '터미널에서 클로드 실행 또는 전환 (claude)'
  },
  {
    id: 'codex',
    commandId: 'aiTerminalStudio.runCodex',
    name: '코덱스',
    termName: '🧠 코덱스',
    cmd: 'codex',
    statusBarText: '$(hubot) 코덱스',
    tooltip: '터미널에서 코덱스 실행 또는 전환 (codex)'
  },
  {
    id: 'antigravity',
    commandId: 'aiTerminalStudio.runAntigravity',
    name: '안티그래비티',
    termName: '🚀 안티그래비티',
    cmd: 'agy',
    statusBarText: '$(rocket) 안티그래비티',
    tooltip: '터미널에서 안티그래비티 실행 또는 전환 (agy)'
  },
  {
    id: 'opencode',
    commandId: 'aiTerminalStudio.runOpenCode',
    name: '오픈코드',
    termName: '⚡ 오픈코드',
    cmd: 'opencode',
    statusBarText: '$(terminal) 오픈코드',
    tooltip: '터미널에서 오픈코드 실행 또는 전환 (opencode)'
  },
  {
    id: 'freebuff',
    commandId: 'aiTerminalStudio.runFreebuff',
    name: '프리버프',
    termName: '🔥 프리버프',
    cmd: 'freebuff',
    statusBarText: '$(flame) 프리버프',
    tooltip: '터미널에서 프리버프 실행 또는 전환 (freebuff)'
  }
];

let remoteServer = null;
let publicRemoteUrl = null;
let activeProvider = null;
let remoteStatusBarItem = null;
let isTerminalMaximized = false;

function getEasyFixedPortalUrl() {
  return publicRemoteUrl;
}

function readRemoteState() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, ''));
    if (st.padUrl) publicRemoteUrl = st.padUrl;
  } catch (e) {}
}

// 원격은 항상 켜 둔다(해제 기능 없음). 상태 표시줄은 주소만 보여 주고, 누르면 연결을 다시 적용한다.
function updateRemoteBar() {
  if (!remoteStatusBarItem) return;
  remoteStatusBarItem.text = '$(device-mobile) 아이폰 원격';
  remoteStatusBarItem.tooltip = publicRemoteUrl
    ? `아이폰 접속 주소 (Tailscale 전용): ${publicRemoteUrl}\n누르면 원격 연결을 다시 적용합니다`
    : 'Tailscale 연결 대기 중 — 누르면 원격 연결을 다시 적용합니다';
  remoteStatusBarItem.command = 'aiTerminalStudio.toggleRemote';
}

function launchOrFocusAgent(termName, cmd) {
  const existing = vscode.window.terminals.find((t) => t.name === termName);
  if (existing) {
    existing.show(false);
    vscode.commands.executeCommand('workbench.action.terminal.focus');
    return;
  }
  const term = vscode.window.createTerminal({ name: termName });
  term.show(false);
  vscode.commands.executeCommand('workbench.action.terminal.focus');
  if (cmd) {
    term.sendText(cmd);
  }
}

function launchRegisteredAgent(id, fresh = false) {
  const definition = workspace.store.agents.find(a => a.id === id);
  if (!definition) { vscode.window.showInformationMessage('에이전트 목록에서 삭제된 도구입니다. 아이폰 작업실에서 추가할 수 있습니다.'); return; }
  if (!fresh) {
    const existing = workspace.state().sessions.find(s => s.agentId === id && s.open);
    if (existing) { workspace.select(existing.id); return; }
    const legacy = AGENTS.find(a => a.id === id);
    const term = legacy && vscode.window.terminals.find(t => t.name === legacy.termName);
    if (term) { term.show(false); return; }
  }
  try { workspace.create({ agentId: id, title: `${definition.name} 작업` }); }
  catch (e) { vscode.window.showErrorMessage(e.message); }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

async function scrollActiveTerminal(direction, tuiMode = true, target) {
  const activeTerm = target || vscode.window.activeTerminal;
  if (!activeTerm) return;
  activeTerm.show(true);
  if (direction === 'upPage') {
    await vscode.commands.executeCommand('workbench.action.terminal.scrollUpPage');
    if (tuiMode) activeTerm.sendText('\x1b[5~', false);
  } else if (direction === 'downPage') {
    await vscode.commands.executeCommand('workbench.action.terminal.scrollDownPage');
    if (tuiMode) activeTerm.sendText('\x1b[6~', false);
  } else if (direction === 'top') {
    await vscode.commands.executeCommand('workbench.action.terminal.scrollToTop');
  } else if (direction === 'bottom') {
    await vscode.commands.executeCommand('workbench.action.terminal.scrollToBottom');
  } else if (direction === 'ctrlU') {
    activeTerm.sendText('\x15', false);
  } else if (direction === 'ctrlD') {
    activeTerm.sendText('\x04', false);
  }
}

function sendSpecialKeyToTerminal(key, target) {
  let term = target || vscode.window.activeTerminal;
  if (!term) {
    term = vscode.window.createTerminal({ name: '💻 기본 터미널' });
  }
  term.show(false);
  const map = {
    enter: '\r',
    yes: 'y\r',
    no: 'n\r',
    esc: '\x1b',
    ctrlc: '\x03',
    tab: '\t',
    shifttab: '\x1b[Z',
    shiftleft: '\x1b[1;2D',
    shiftright: '\x1b[1;2C',
    up: '\x1b[A',
    down: '\x1b[B',
    right: '\x1b[C',
    left: '\x1b[D'
  };
  if (map[key]) {
    term.sendText(map[key], false);
    try { workspace.sent(term, undefined, key); } catch (e) { logAction(`workspace status: ${e.message}`); }
  }
}

function runPcControl(argsString) {
  return new Promise((resolve) => {
    exec(
      `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${PC_CONTROL_PS1}" ${argsString}`,
      { maxBuffer: 15 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) resolve(null);
        else resolve(stdout.trim());
      }
    );
  });
}

// 탭할 때마다 PowerShell을 새로 띄우면 시작에만 1초 가까이 걸려 클릭이 늦게 먹는다.
// 그래서 pc-control.ps1을 '-Cmd serve'로 계속 띄워 두고 한 줄(JSON)씩 명령을 보낸다.
// 화면 캡처와 마우스·키 입력은 서로 기다리지 않도록 일꾼을 따로 둔다.
const pcWorkers = {};
let pcWorkerUnsupported = false; // serve를 모르는 옛 스크립트면 매번 8초씩 기다리지 않는다

function getPcWorker(kind) {
  const old = pcWorkers[kind];
  if (old && !old.dead) return old;
  const w = { queue: [], current: null, buf: '', ready: false, dead: false, proc: null };
  pcWorkers[kind] = w;
  const fail = () => {
    if (w.dead) return;
    w.dead = true;
    // 한 번도 준비되지 못한 일꾼은 undefined를 돌려줘 예전 방식으로 넘기고,
    // 일하다 멈춘 일꾼은 null(실패)로 끝낸다. 키 입력이 두 번 들어가면 안 되므로.
    const result = w.ready ? null : undefined;
    if (!w.ready) pcWorkerUnsupported = true;
    if (w.current) { clearTimeout(w.current.timer); w.current.resolve(result); }
    w.queue.forEach((job) => job.resolve(result));
    w.queue = [];
    w.current = null;
  };
  try {
    w.proc = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', PC_CONTROL_PS1, '-Cmd', 'serve'
    ], { windowsHide: true });
  } catch (e) {
    fail();
    return w;
  }
  w.proc.stdout.setEncoding('utf8');
  w.proc.stdout.on('data', (chunk) => {
    w.buf += chunk;
    let i;
    while ((i = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, i).replace(/\r$/, '');
      w.buf = w.buf.slice(i + 1);
      if (!w.ready) {
        if (line === 'READY') w.ready = true;
      } else if (w.current) {
        const job = w.current;
        w.current = null;
        clearTimeout(job.timer);
        job.resolve(line || null);
      }
      pumpPcWorker(w);
    }
  });
  w.proc.stdin.on('error', () => {});
  w.proc.on('error', fail);
  w.proc.on('exit', fail);
  // 예전 pc-control.ps1처럼 serve를 모르면 READY가 안 오므로 한 번씩 실행하는 방식으로 넘어간다
  setTimeout(() => { if (!w.ready) { try { w.proc.kill(); } catch (e) {} fail(); } }, 8000);
  return w;
}

function pumpPcWorker(w) {
  if (!w.ready || w.dead || w.current || !w.queue.length) return;
  const job = w.queue.shift();
  w.current = job;
  // 창이 멈춰 SendKeys 등이 끝나지 않으면 일꾼을 버리고 다음 요청 때 새로 띄운다
  job.timer = setTimeout(() => { try { w.proc.kill(); } catch (e) {} }, 15000);
  w.proc.stdin.write(JSON.stringify(job.req) + '\n');
}

// 관리자 권한 창(관리자 터미널, 작업 관리자, 보안 프로그램 등)에는 일반 권한 프로그램의
// 클릭·키 입력이 Windows에서 막힌다. 로그인 때 관리자 권한으로 뜨는 입력 도우미(127.0.0.1:7789)가
// 있으면 마우스·키 입력은 그쪽으로 보내고, 없으면 아래 일반 일꾼이 처리한다.
const AGENT_PORT = 7789;
const AGENT_TOKEN_FILE = path.join(process.env.ProgramData || 'C:\\ProgramData', 'VSCodeRemote', 'agent.token');
const AGENT_CMDS = ['click', 'drag', 'dragonly', 'wheel', 'sendkey', 'typetext', 'unlockclick', 'winkey', 'ping'];
const agent = { sock: null, ready: false, queue: [], current: null, buf: '', retryAt: 0 };

function agentFail() {
  const pending = (agent.current ? [agent.current] : []).concat(agent.queue);
  agent.current = null;
  agent.queue = [];
  agent.ready = false;
  if (agent.sock) { try { agent.sock.destroy(); } catch (e) {} }
  agent.sock = null;
  agent.retryAt = Date.now() + 1500;
  // 도우미가 일을 받은 뒤 끊겼으면 결과를 모르니 null, 아직 안 보낸 것은 일반 일꾼으로 넘긴다
  pending.forEach((job) => job.resolve(job.sent ? null : undefined));
}

function agentPump() {
  if (!agent.ready || agent.current || !agent.queue.length) return;
  const job = agent.queue.shift();
  agent.current = job;
  job.sent = true;
  job.timer = setTimeout(agentFail, 4000);
  agent.sock.write(JSON.stringify(job.req) + '\n');
}

function agentConnect() {
  if (agent.sock || Date.now() < agent.retryAt) return !!agent.sock;
  let token = '';
  try { token = fs.readFileSync(AGENT_TOKEN_FILE, 'utf8').trim(); } catch (e) {}
  if (!token) { agent.retryAt = Date.now() + 1500; return false; }
  const sock = net.connect(AGENT_PORT, '127.0.0.1');
  agent.sock = sock;
  sock.setEncoding('utf8');
  sock.setTimeout(3500, () => { if (agent.sock === sock && !agent.ready) agentFail(); });
  sock.on('connect', () => sock.write(token + '\n'));
  sock.on('data', (chunk) => {
    agent.buf += chunk;
    let i;
    while ((i = agent.buf.indexOf('\n')) >= 0) {
      const line = agent.buf.slice(0, i).replace(/\r$/, '');
      agent.buf = agent.buf.slice(i + 1);
      if (!agent.ready) {
        if (line === 'READY') { agent.ready = true; sock.setTimeout(0); }
      } else if (agent.current) {
        const job = agent.current;
        agent.current = null;
        clearTimeout(job.timer);
        job.resolve(line || null);
      }
      agentPump();
    }
  });
  // 예전 연결의 늦은 close가 새 연결을 끊지 않도록 자기 연결일 때만 정리한다
  sock.on('error', () => { if (agent.sock === sock) agentFail(); });
  sock.on('close', () => { if (agent.sock === sock) agentFail(); });
  return true;
}

function agentCommand(req) {
  return new Promise((resolve) => {
    if (!AGENT_CMDS.includes(req.cmd) || !agentConnect()) { resolve(undefined); return; }
    agent.queue.push({ req, resolve, sent: false });
    agentPump();
  });
}

async function pcCommand(req, kind = 'input') {
  if (kind === 'input') {
    // 이전 관리자 도우미에는 복사 없이 드래그하는 명령이 없다.
    if (req.cmd !== 'dragonly' || await agentCommand({ cmd: 'ping', key: 'dragonly' }) === 'PONG_DRAGONLY') {
      const viaAgent = await agentCommand(req);
      if (viaAgent !== undefined) return viaAgent;
    }
  }
  return pcWorkerCommand(req, kind);
}

function pcWorkerCommand(req, kind) {
  return new Promise((resolve) => {
    if (pcWorkerUnsupported) { resolve(undefined); return; }
    const w = getPcWorker(kind);
    if (w.dead) { resolve(undefined); return; }
    w.queue.push({ req, resolve });
    pumpPcWorker(w);
  }).then((out) => {
    if (out !== undefined) return out;
    // 일꾼을 띄우지 못했으면 예전 방식(매번 실행)으로 처리한다
    const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '')}"`;
    return runPcControl(
      `-Cmd ${q(req.cmd)} -Mode ${q(req.mode || 'mon1')} -RelX ${Number(req.relX ?? 0.5)} ` +
      `-RelY ${Number(req.relY ?? 0.5)} -ClickType ${q(req.clickType || 'left')} -KeyName ${q(req.key)}`
    );
  });
}

function stopPcWorkers() {
  if (agent.sock) { try { agent.sock.destroy(); } catch (e) {} }
  Object.values(pcWorkers).forEach((w) => {
    try { if (w.proc) w.proc.kill(); } catch (e) {}
  });
}

// 아이폰에서 누른 동작을 기록해 "클릭이 안 된다"를 PC 쪽에서 바로 확인할 수 있게 한다 (200KB 넘으면 새로 시작)
const ACTION_LOG = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'remote-actions.log');
function logAction(line) {
  try {
    const st = fs.statSync(ACTION_LOG);
    if (st.size > 200 * 1024) fs.writeFileSync(ACTION_LOG, '');
  } catch (e) {}
  try { fs.appendFileSync(ACTION_LOG, new Date().toISOString() + ' ' + line + '\n'); } catch (e) {}
}

// 현재 클릭한 일반 윈도우 프로그램(카톡 비밀번호, 크롬, 메모장, 한글 등)에 한 글자씩 키보드 타이핑 + 엔터
// (카카오톡 비밀번호 칸 등은 Ctrl+V 붙여넣기와 SendKeys 특수문자를 차단하므로 typetext로 실제 키 입력)
async function typeIntoActiveWindow(text, pressEnter = true) {
  await vscode.env.clipboard.writeText(text);
  const payload = (pressEnter ? '1:' : '0:') + String(text || '');
  await pcCommand({ cmd: 'typetext', key: payload });
}

function loadPushStore() {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8')); } catch (e) {}
  if (!Array.isArray(st.subs)) st.subs = [];
  if (webpush && (!st.vapid || !st.vapid.publicKey)) {
    st.vapid = webpush.generateVAPIDKeys();
    savePushStore(st);
  }
  return st;
}

function savePushStore(st) {
  try { fs.writeFileSync(PUSH_FILE, JSON.stringify(st, null, 2), 'utf8'); } catch (e) {}
}

// 구독한 모든 아이폰에 알림을 보낸다. 만료된 구독(404/410)은 지운다.
async function sendPushToAll(payload) {
  if (!webpush) return { sent: 0, error: 'web-push 모듈 없음' };
  const st = loadPushStore();
  readRemoteState();
  webpush.setVapidDetails(publicRemoteUrl || 'https://localhost', st.vapid.publicKey, st.vapid.privateKey);
  const body = JSON.stringify(payload);
  const alive = [];
  let sent = 0;
  for (const sub of st.subs) {
    try {
      await webpush.sendNotification(sub, body, { TTL: 3600, urgency: 'high' });
      alive.push(sub);
      sent++;
    } catch (e) {
      if (e.statusCode !== 404 && e.statusCode !== 410) alive.push(sub);
    }
  }
  if (alive.length !== st.subs.length) {
    st.subs = alive;
    savePushStore(st);
  }
  return { sent };
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      size += Buffer.byteLength(chunk, 'utf8');
      if (size > limit) { body = ''; reject(new Error('요청 내용이 너무 큽니다. 64KB 이내로 줄여 주세요.')); return; }
      body += chunk;
    });
    req.on('end', () => {
      if (size > limit) return;
      try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function clipText(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

const PWA_MANIFEST = JSON.stringify({
  name: '원격 제어',
  short_name: '원격 제어',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#000000',
  theme_color: '#000000',
  icons: [
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }
  ]
});

// iOS는 푸시를 받을 때마다 알림을 꼭 띄워야 한다(안 띄우면 구독이 끊긴다)
const SERVICE_WORKER_JS = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || '원격 제어', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: '/icon-180.png',
    badge: '/icon-180.png',
    data: { url: '/' }
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    for (const w of wins) { if ('focus' in w) return w.focus(); }
    return self.clients.openWindow('/');
  }));
});
`;

async function handlePushRoute(req, res) {
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const origin = req.headers.origin || '';

  if (req.method === 'GET' && req.url === '/api/push/key') {
    const st = loadPushStore();
    send(200, { enabled: !!webpush, publicKey: st.vapid ? st.vapid.publicKey : null, count: st.subs.length });
    return true;
  }

  if (req.method === 'POST' && (req.url === '/api/push/subscribe' || req.url === '/api/push/unsubscribe' || req.url === '/api/push/test')) {
    if (!TAILNET_ORIGIN_RE.test(origin)) { send(403, { ok: false }); return true; }
    try {
      const data = await readJsonBody(req);
      const st = loadPushStore();
      const endpoint = data.subscription ? data.subscription.endpoint : data.endpoint;
      if (req.url === '/api/push/subscribe') {
        if (!data.subscription || !endpoint || !data.subscription.keys) throw new Error('bad subscription');
        st.subs = st.subs.filter((s) => s.endpoint !== endpoint).concat([data.subscription]);
        savePushStore(st);
        send(200, { ok: true });
      } else if (req.url === '/api/push/unsubscribe') {
        st.subs = st.subs.filter((s) => s.endpoint !== endpoint);
        savePushStore(st);
        send(200, { ok: true });
      } else {
        const r = await sendPushToAll({ title: '원격 제어', body: '알림이 잘 도착했어요 👋', tag: 'test' });
        send(200, { ok: true, sent: r.sent });
      }
    } catch (e) {
      send(400, { ok: false, error: String(e) });
    }
    return true;
  }

  // 클로드·코덱스 훅(notify-hook.js)이 이 PC 안에서 보내는 요청. 브라우저 요청(Origin 있음)은 거부한다.
  if (req.method === 'POST' && req.url === '/api/notify') {
    if (origin) { send(403, { ok: false }); return true; }
    try {
      const data = await readJsonBody(req);
      workspace.notify(data);
      const r = await sendPushToAll({
        title: clipText(data.title || '원격 제어', 60),
        body: clipText(data.body, 160),
        tag: clipText(data.tag, 80) || undefined
      });
      send(200, { ok: true, sent: r.sent });
    } catch (e) {
      send(400, { ok: false, error: String(e) });
    }
    return true;
  }

  return false;
}

function serveStatic(req, res) {
  if (req.method !== 'GET') return false;
  if (req.url === '/workspace-ui.js' || req.url === '/workspace-ui.css') {
    try {
      const content = fs.readFileSync(path.join(__dirname, req.url.slice(1)));
      res.writeHead(200, { 'Content-Type': req.url.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(content);
    } catch (e) { res.writeHead(404); res.end(); }
    return true;
  }
  if (req.url === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
    res.end(PWA_MANIFEST);
    return true;
  }
  if (req.url === '/sw.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' });
    res.end(SERVICE_WORKER_JS);
    return true;
  }
  if (req.url === '/icon-180.png' || req.url === '/icon-512.png') {
    try {
      const buf = fs.readFileSync(path.join(__dirname, req.url.slice(1)));
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      res.end(buf);
    } catch (e) {
      res.writeHead(404);
      res.end();
    }
    return true;
  }
  return false;
}

function startMobileRemoteServer(port = REMOTE_PORT) {
  if (remoteServer) return;

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    // Commands stay on this origin. Never accept requests from an unrelated web page.
    const origin = req.headers.origin;
    if ((origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`, publicRemoteUrl].includes(origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '다른 사이트에서 보낸 요청은 허용하지 않습니다.' }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    if (serveStatic(req, res)) return;
    if (req.url.startsWith('/api/push/') || req.url === '/api/notify') {
      if (await handlePushRoute(req, res)) return;
    }

    if (req.method === 'GET' && req.url === '/api/state') {
      const state = workspace.state();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ...state, host: os.hostname(), isTerminalMaximized, workspaceAvailable: true }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/workspace') {
      try {
        const data = await readJsonBody(req);
        let result = null;
        if (data.action === 'saveAgent') result = workspace.saveAgent(data);
        else if (data.action === 'deleteAgent') workspace.deleteAgent(data.id);
        else if (data.action === 'createSession') result = workspace.create(data);
        else if (data.action === 'selectSession') await workspace.select(data.id);
        else if (data.action === 'updateSession') result = workspace.update(data.id, data);
        else if (data.action === 'forgetSession') workspace.forget(data.id);
        else if (data.action === 'handoff') result = { text: workspace.handoff(data.id) };
        else throw new Error('지원하지 않는 작업입니다.');
        if (activeProvider) activeProvider.refresh();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
      return;
    }

    // 채팅 보기: 선택한 터미널의 글자 화면 (since가 같으면 바뀐 게 없다고만 답한다)
    if (req.method === 'GET' && req.url.startsWith('/api/terminal-text')) {
      const urlObj = new URL(req.url, 'http://localhost');
      let body;
      try {
        const term = workspace.resolve(urlObj.searchParams.get('id') || '');
        body = { ok: true, ...terminalMirror.snapshot(term, urlObj.searchParams.get('since')) };
      } catch (e) {
        body = { ok: false, available: terminalMirror.available, reason: terminalMirror.reason, error: e.message };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/screenshot')) {
      const urlObj = new URL(req.url, 'http://localhost');
      const mode = urlObj.searchParams.get('mode') || 'term1';
      const b64 = await pcCommand({ cmd: 'capture', mode }, 'capture');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ image: b64 ? `data:image/jpeg;base64,${b64}` : null }));
      return;
    }

    if (req.method === 'POST' && req.url === '/api/action') {
        try {
          const data = await readJsonBody(req);
          let result = null;
          if (data.action === 'closeAllWindows') {
            const out = await runPcControl('-Cmd closewindows');
            const m = out && out.match(/CLOSED:(\d+)/);
            result = { closed: m ? Number(m[1]) : null };
          } else if (data.action === 'powerOff' || data.action === 'powerRestart') {
            // 응답이 아이폰에 먼저 도착하도록 잠깐 뒤에 끈다. /f: 저장 안 된 프로그램도 기다리지 않고 닫음
            const flag = data.action === 'powerOff' ? '/s' : '/r';
            setTimeout(() => exec(`shutdown.exe ${flag} /f /t 0`), 1500);
          } else if (data.action === 'launchAgent') {
            launchOrFocusAgent(data.name, data.cmd);
          } else if (data.action === 'selectTerminal') {
            const target = data.terminalId ? workspace.resolve(data.terminalId) : vscode.window.terminals[data.index];
            if (target) {
              target.show(false);
              await vscode.commands.executeCommand('workbench.action.terminal.focus');
            }
          } else if (data.action === 'toggleMaxTerminal') {
            if (vscode.window.activeTerminal) {
              vscode.window.activeTerminal.show(false);
            }
            await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
            isTerminalMaximized = !isTerminalMaximized;
          } else if (data.action === 'sendPrompt') {
            let term = data.terminalId ? workspace.resolve(data.terminalId) : vscode.window.activeTerminal;
            if (!term) term = vscode.window.createTerminal({ name: '💻 기본 터미널' });
            if (typeof data.text !== 'string' || !data.text.trim()) throw new Error('보낼 내용을 입력하세요.');
            term.show(false);
            term.sendText(data.text, true);
            try { workspace.sent(term, data.text); } catch (e) { logAction(`workspace status: ${e.message}`); }
          } else if (data.action === 'typePcWindow') {
            await typeIntoActiveWindow(data.text, true);
          } else if (data.action === 'mouseClick') {
            const t0 = Date.now();
            const out = await pcCommand({
              cmd: 'click',
              mode: data.mode || 'mon1',
              relX: Number(data.relX),
              relY: Number(data.relY),
              clickType: data.clickType || 'left'
            });
            const blocked = out && out.match(/^BLOCKED:(.*)$/);
            result = { clicked: !!(out && out.startsWith('CLICKED:')), blockedBy: blocked ? blocked[1] : null };
            logAction(`click ${data.clickType || 'left'} ${data.mode} ${Number(data.relX).toFixed(3)},${Number(data.relY).toFixed(3)} -> ${out} (${Date.now() - t0}ms)`);
          } else if (data.action === 'mouseDrag') {
            const mode = data.mode || 'mon1';
            const coordinates = [data.relX1, data.relY1, data.relX2, data.relY2];
            if (!['mon1', 'mon2', 'term1', 'term2'].includes(mode) ||
                !coordinates.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
              throw new Error('드래그할 화면 또는 좌표가 올바르지 않습니다.');
            }
            const copy = data.copy !== false;
            const endSpec = `${data.relX2.toFixed(4)},${data.relY2.toFixed(4)}`;
            const out = await pcCommand({
              cmd: copy ? 'drag' : 'dragonly',
              mode,
              relX: data.relX1,
              relY: data.relY1,
              key: endSpec
            });
            result = { dragged: !!out?.startsWith('DRAGGED:'), blockedBy: out?.match(/^BLOCKED:(.*)$/)?.[1] || null };
            if (copy && result.dragged) {
              await new Promise((r) => setTimeout(r, 110));
              result.text = (await vscode.env.clipboard.readText()) || '';
            }
            logAction(`drag ${mode} ${data.relX1.toFixed(3)},${data.relY1.toFixed(3)}->${endSpec} -> ${out}`);
          } else if (data.action === 'pressNo') {
            const out = await pcCommand({ cmd: 'pressno' });
            const m = out && out.match(/^NO:(\w+)/);
            result = { status: m ? m[1] : null };
          } else if (data.action === 'unlockClick') {
            // 1) Start/restart the elevated input agent task
            await new Promise((resolve) => {
              exec('schtasks.exe /run /tn "VSCodeRemote-InputAgent"', () => resolve());
            });
            // 2) Reset cached socket/workers so next tap reconnects fresh
            if (agent.sock) { try { agent.sock.destroy(); } catch (e) {} }
            agent.sock = null;
            agent.ready = false;
            agent.retryAt = 0;
            // 3) Run unlockclick via agent or worker to kill TEWeb* and grab focus
            const out = await pcCommand({ cmd: 'unlockclick' });
            const m = out && out.match(/UNLOCKED:(\d+)/);
            result = { unlocked: true, killed: m ? Number(m[1]) : 0 };
            logAction(`unlockClick -> ${out || 'OK'}`);
          } else if (data.action === 'winKey') {
            const name = ['showdesktop', 'minimizeall', 'peek'].includes(data.name) ? data.name : 'showdesktop';
            const out = await pcCommand({ cmd: 'winkey', key: name });
            result = { ok: !!(out && out.startsWith('WINKEY:')) };
          } else if (data.action === 'pcCopy') {
            await pcCommand({ cmd: 'sendkey', key: '^c' });
            await new Promise((r) => setTimeout(r, 120));
            const clip = await vscode.env.clipboard.readText();
            result = { text: clip || '' };
          } else if (data.action === 'getClipboard') {
            const clip = await vscode.env.clipboard.readText();
            result = { text: clip || '' };
          } else if (data.action === 'pcPaste') {
            if (typeof data.text === 'string' && data.text.length > 0) {
              await vscode.env.clipboard.writeText(data.text);
            }
            if (data.typeMode) {
              const txt = (typeof data.text === 'string' && data.text.length > 0)
                ? data.text
                : (await vscode.env.clipboard.readText());
              await pcCommand({ cmd: 'typetext', key: '0:' + String(txt || '') });
            } else {
              await pcCommand({ cmd: 'sendkey', key: '^v' });
            }
            result = { ok: true };
          } else if (data.action === 'mouseWheel') {
            await pcCommand({ cmd: 'wheel', clickType: data.dir || 'down' });
          } else if (data.action === 'pcKey') {
            await pcCommand({ cmd: 'sendkey', key: String(data.key || '') });
          } else if (data.action === 'scroll') {
            await scrollActiveTerminal(data.direction, true, data.terminalId ? workspace.resolve(data.terminalId) : undefined);
          } else if (data.action === 'key') {
            sendSpecialKeyToTerminal(data.key, data.terminalId ? workspace.resolve(data.terminalId) : undefined);
          } else {
            throw new Error('지원하지 않는 명령입니다.');
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, isTerminalMaximized, result }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: String(e) }));
        }
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(getIphoneWebAppHtml());
  });

  server.on('error', () => {});
  server.listen(port, '127.0.0.1', () => {
    remoteServer = server;
    // 첫 탭부터 바로 반응하도록 일꾼을 미리 띄워 둔다
    getPcWorker('capture');
    getPcWorker('input');
  });
}

function startAllTunnelsAuto() {
  readRemoteState();
  updateRemoteBar();
  startMobileRemoteServer(REMOTE_PORT);
  const psScript = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'auto-start-remote.ps1');
  if (fs.existsSync(psScript)) {
    exec(`powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${psScript}"`, () => {
      readRemoteState();
      updateRemoteBar();
      if (activeProvider) activeProvider.refresh();
    });
  }
}

// VS Code는 확장 목록(package.json)을 캐시해 두고 확장 호스트만 재시작할 때는 다시 읽지 않는다.
// 그래서 enabledApiProposals를 새로 넣어도 옛 목록으로 떠서 제안 API가 막힐 수 있다.
// 디스크의 package.json에는 들어 있는데 막혔다면 창을 한 번 새로고침해 목록을 다시 읽게 한다
// (터미널은 새로고침해도 유지된다). 10분에 한 번만 해서 무한 새로고침을 막는다.
const PROPOSAL_RELOAD_MARK = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'proposal-reload.txt');
function reloadForStaleManifest() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    if (!(pkg.enabledApiProposals || []).includes('terminalDataWriteEvent')) return;
    let last = 0;
    try { last = fs.statSync(PROPOSAL_RELOAD_MARK).mtimeMs; } catch (e) {}
    if (Date.now() - last < 10 * 60 * 1000) {
      logAction('terminal mirror: reloaded recently, check argv.json enable-proposed-api');
      return;
    }
    fs.writeFileSync(PROPOSAL_RELOAD_MARK, new Date().toISOString());
    logAction('terminal mirror: reloading window to refresh extension manifest');
    setTimeout(() => vscode.commands.executeCommand('workbench.action.reloadWindow'), 3000);
  } catch (e) { logAction(`terminal mirror reload: ${e.message}`); }
}

function activate(context) {
  context.subscriptions.push(vscode.window.onDidCloseTerminal(term => {
    try { workspace.closed(term); } catch (e) { logAction(`workspace close: ${e.message}`); }
  }));
  // 채팅 보기가 어떤 이유로 실패해도 원격 서버는 반드시 뜨게 한다
  try {
    if (!terminalMirror.start(context.subscriptions)) {
      logAction(`terminal mirror off: ${terminalMirror.reason}`);
      if (terminalMirror.reason === 'proposal') reloadForStaleManifest();
    }
  } catch (e) { logAction(`terminal mirror error: ${e.message}`); }
  startAllTunnelsAuto();

  try {
    fs.watchFile(__filename, { interval: 2000 }, (curr, prev) => {
      if (curr.mtimeMs !== prev.mtimeMs) {
        fs.unwatchFile(__filename);
        vscode.commands.executeCommand('workbench.action.restartExtensionHost');
      }
    });
  } catch (e) {}

  setTimeout(() => {
    if (vscode.window.terminals.length === 0) {
      const term = vscode.window.createTerminal({ name: '💻 기본 터미널' });
      term.show(false);
    } else if (vscode.window.activeTerminal) {
      vscode.window.activeTerminal.show(false);
    }
    vscode.commands.executeCommand('workbench.view.extension.ai-terminal-studio-sidebar');
    vscode.window.showInformationMessage('🟢 부팅 자동 실행: 아이폰 리모컨(듀얼 모니터 & 마우스 터치 제어)이 자동으로 켜졌습니다!');
  }, 1500);

  const provider = new AiStudioViewProvider(context.extensionUri);
  activeProvider = provider;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('aiTerminalStudio.view', provider),
    vscode.window.registerWebviewViewProvider('aiTerminalStudio.panelView', provider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('aiTerminalStudio.open', () => {
      vscode.commands.executeCommand('workbench.view.extension.ai-terminal-studio-sidebar');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('aiTerminalStudio.toggleRemote', async () => {
      const psScript = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'auto-start-remote.ps1');
      exec(`powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${psScript}"`, () => {
        readRemoteState();
        updateRemoteBar();
        if (activeProvider) activeProvider.refresh();
        vscode.window.showInformationMessage(publicRemoteUrl
          ? `아이폰 원격 주소(Tailscale 전용): ${publicRemoteUrl}`
          : 'Tailscale 주소를 가져오지 못했습니다. 작업 표시줄의 Tailscale이 로그인·연결 상태인지 확인하세요.');
      });
    })
  );

  AGENTS.forEach((agent, idx) => {
    const cmdDisposable = vscode.commands.registerCommand(agent.commandId, () => {
      launchRegisteredAgent(agent.id);
    });
    context.subscriptions.push(cmdDisposable);

    const statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Left,
      100 - idx
    );
    statusBarItem.text = agent.statusBarText;
    statusBarItem.tooltip = agent.tooltip;
    statusBarItem.command = agent.commandId;
    statusBarItem.show();
    context.subscriptions.push(statusBarItem);
  });

  const scrollUpCmd = vscode.commands.registerCommand('aiTerminalStudio.scrollUp', () => {
    scrollActiveTerminal('upPage', true);
  });
  const scrollDownCmd = vscode.commands.registerCommand('aiTerminalStudio.scrollDown', () => {
    scrollActiveTerminal('downPage', true);
  });
  context.subscriptions.push(scrollUpCmd, scrollDownCmd);

  const scrollUpBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  scrollUpBar.text = '$(chevron-up) 스크롤 위';
  scrollUpBar.command = 'aiTerminalStudio.scrollUp';
  scrollUpBar.show();

  const scrollDownBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 89);
  scrollDownBar.text = '$(chevron-down) 스크롤 아래';
  scrollDownBar.command = 'aiTerminalStudio.scrollDown';
  scrollDownBar.show();

  const remoteBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 88);
  remoteStatusBarItem = remoteBar;
  updateRemoteBar();
  remoteBar.show();

  context.subscriptions.push(scrollUpBar, scrollDownBar, remoteBar);
}

class AiStudioViewProvider {
  constructor(extensionUri) {
    this._extensionUri = extensionUri;
    this._views = [];
  }

  refresh() {
    for (const v of this._views) {
      if (v.visible) {
        v.webview.html = this._getHtmlForWebview();
      }
    }
  }

  resolveWebviewView(webviewView) {
    this._views.push(webviewView);
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this._getHtmlForWebview();

    webviewView.webview.onDidReceiveMessage(async (data) => {
      if (data.type === 'launchAgent') launchRegisteredAgent(data.id);
      else if (data.type === 'newAgentSession') launchRegisteredAgent(data.id, true);
      else if (data.type === 'copyUrl') {
        if (!getEasyFixedPortalUrl()) return;
        await vscode.env.clipboard.writeText(getEasyFixedPortalUrl());
        vscode.window.showInformationMessage('✅ 고정 접속 주소가 복사되었습니다!');
      } else if (data.type === 'resendNtfy') {
        vscode.commands.executeCommand('aiTerminalStudio.toggleRemote');
      }
    });
  }

  _getHtmlForWebview() {
    const fixedPortalUrl = getEasyFixedPortalUrl() || '';
    const qrApiUrl = fixedPortalUrl
      ? `https://api.qrserver.com/v1/create-qr-code/?size=240x240&margin=0&data=${encodeURIComponent(fixedPortalUrl)}`
      : '';
    const shownUrl = fixedPortalUrl ? fixedPortalUrl.replace('https://', '') : '';
    const chevron = '<svg class="chev" viewBox="0 0 8 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 1.5 6.5 6.5l-5 5"/></svg>';
    const agentRows = workspace.store.agents.map(a => `
      <div style="display:flex;align-items:center">
      <button class="row" onclick="launchAgent('${escapeHtml(a.id)}')">
        <span class="app-icon" style="background:${/^#[\da-f]{6}$/i.test(a.color) ? a.color : '#527ed0'}">${escapeHtml(a.name.slice(0, 1))}</span>
        <span class="row-body"><span class="row-name">${escapeHtml(a.name)}</span><span class="row-meta"><code>${escapeHtml(a.command)}</code>${chevron}</span></span>
      </button><button class="pill plain" style="flex:none;margin-right:8px" onclick="newAgentSession('${escapeHtml(a.id)}')" aria-label="새 작업">＋</button></div>`).join('');

    return `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <style>
    /* VS Code 테마 색을 그대로 받아 쓰고, 포인트 색만 Apple 블루로 둔다 */
    :root {
      --bg: var(--vscode-sideBar-background, #f5f5f7);
      --card: var(--vscode-editor-background, #ffffff);
      --label: var(--vscode-foreground, #1d1d1f);
      --label-2: var(--vscode-descriptionForeground, #6e6e73);
      --sep: var(--vscode-widget-border, rgba(60, 60, 67, 0.18));
      --fill: rgba(118, 118, 128, 0.12);
      --blue: #007aff;
      --green: #34c759;
      --orange: #ff9500;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", Pretendard, "Malgun Gothic", sans-serif;
      font-size: 13px; line-height: 1.4; letter-spacing: -0.01em;
      background: var(--bg); color: var(--label);
      padding: 14px 12px 20px;
    }
    .wrap { max-width: 420px; }
    button {
      font: inherit; color: inherit; background: none; border: 0; cursor: pointer;
      transition: opacity 0.15s ease, background-color 0.15s ease;
    }
    button:active { opacity: 0.55; }
    button:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }

    .title { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .status { display: flex; align-items: center; gap: 6px; margin-top: 2px; color: var(--label-2); }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--orange); }
    .dot.ok { background: var(--green); }

    .group-title { font-size: 11px; font-weight: 600; color: var(--label-2); text-transform: uppercase; letter-spacing: 0.02em; margin: 20px 4px 6px; }
    .card {
      background: var(--card); border-radius: 12px; overflow: hidden;
      box-shadow: 0 0 0 1px var(--sep), 0 1px 2px rgba(0, 0, 0, 0.04);
    }

    .connect { display: flex; gap: 12px; align-items: center; padding: 12px; }
    .qr { width: 76px; height: 76px; flex: none; border-radius: 10px; background: #fff; padding: 6px; box-shadow: 0 0 0 1px var(--sep); }
    .qr img { width: 100%; height: 100%; display: block; image-rendering: pixelated; }
    .qr.empty { display: grid; place-items: center; color: var(--label-2); font-size: 11px; text-align: center; }
    .connect-text { min-width: 0; flex: 1; }
    .connect-label { color: var(--label-2); font-size: 11.5px; }
    .url {
      font-family: "SF Mono", ui-monospace, "Cascadia Mono", Consolas, monospace;
      font-size: 12px; font-weight: 600; margin: 2px 0 8px; word-break: break-all;
    }
    .actions { display: flex; gap: 6px; flex-wrap: wrap; }
    .pill { padding: 5px 11px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .pill.tinted { background: rgba(0, 122, 255, 0.12); color: var(--blue); }
    .pill.plain { background: var(--fill); }
    .hint { padding: 9px 12px; border-top: 1px solid var(--sep); color: var(--label-2); font-size: 11.5px; }

    .row { width: 100%; display: flex; align-items: center; gap: 10px; padding: 0 12px; text-align: left; }
    .row:hover { background: var(--fill); }
    .row + .row .row-body { box-shadow: inset 0 1px 0 var(--sep); }
    .app-icon {
      width: 24px; height: 24px; border-radius: 6px; flex: none;
      display: grid; place-items: center; color: #fff; font-size: 12px; font-weight: 700;
    }
    .row-body { flex: 1; min-width: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 40px; }
    .row-name { font-size: 13px; }
    .row-meta { display: flex; align-items: center; gap: 6px; color: var(--label-2); }
    .row-meta code { font-family: "SF Mono", ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; }
    .chev { width: 7px; height: 11px; opacity: 0.6; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="title">아이폰 원격</div>
    <div class="status"><span class="dot${fixedPortalUrl ? ' ok' : ''}"></span>${fixedPortalUrl ? 'Tailscale 연결됨 · 내 기기만 접속' : 'Tailscale 연결 대기 중'}</div>

    <div class="group-title">접속</div>
    <div class="card">
      <div class="connect">
        ${qrApiUrl
          ? `<div class="qr"><img src="${qrApiUrl}" alt="접속 주소 QR 코드" /></div>`
          : '<div class="qr empty">QR<br>대기 중</div>'}
        <div class="connect-text">
          <div class="connect-label">아이폰 사파리 주소</div>
          <div class="url">${shownUrl || '—'}</div>
          <div class="actions">
            ${fixedPortalUrl ? '<button class="pill tinted" onclick="copyUrl()">주소 복사</button>' : ''}
            <button class="pill plain" onclick="resendNtfy()">다시 연결</button>
          </div>
        </div>
      </div>
      <div class="hint">카메라로 QR을 찍으면 바로 열립니다. 화면 1·2 보기와 터치 클릭을 지원합니다.</div>
    </div>

    <div class="group-title">AI 에이전트</div>
    <div class="card">${agentRows}
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    function launchAgent(id) { vscode.postMessage({ type: 'launchAgent', id }); }
    function newAgentSession(id) { vscode.postMessage({ type: 'newAgentSession', id }); }
    function copyUrl() { vscode.postMessage({ type: 'copyUrl' }); }
    function resendNtfy() { vscode.postMessage({ type: 'resendNtfy' }); }
  </script>
</body>
</html>`;
  }
}

function deactivate() {
  if (remoteServer) remoteServer.close();
  stopPcWorkers();
}

module.exports = { activate, deactivate };
