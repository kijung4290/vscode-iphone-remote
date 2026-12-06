'use strict';

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');

let cachedUserPath = null;

function readWindowsUserPath() {
  if (cachedUserPath !== null) return cachedUserPath;
  const fallback = [
    process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin'),
    process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.bun', 'bin')
  ].filter(Boolean);
  let fromReg = '';
  try {
    fromReg = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Environment]::GetEnvironmentVariable('Path','User')"],
      { encoding: 'utf8', timeout: 2500, windowsHide: true }
    ).trim();
  } catch (_) {}
  const entries = (fromReg ? fromReg.split(';') : []).concat(fallback).map(s => s.trim()).filter(Boolean);
  cachedUserPath = entries;
  return cachedUserPath;
}

function buildTerminalEnv(id) {
  const env = { REMOTE_SESSION_ID: id, REMOTE_NOTIFY_PORT: '7788' };
  if (process.platform !== 'win32') return env;
  const pathKey = Object.keys(process.env).find(k => k.toLowerCase() === 'path') || 'Path';
  const current = String(process.env[pathKey] || '');
  const npmDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm').toLowerCase() : '';
  const currentList = current.split(';').map(s => s.trim()).filter(Boolean);
  const seen = new Set(currentList.map(s => s.toLowerCase()));
  if (npmDir && seen.has(npmDir)) return env;
  const extras = [];
  for (const p of readWindowsUserPath()) {
    const key = p.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      extras.push(p);
    }
  }
  if (extras.length) {
    env[pathKey] = currentList.concat(extras).join(';');
  }
  return env;
}

const DEFAULT_AGENTS = [
  ['claude', 'Claude', 'claude', '#d97745'],
  ['codex', 'Codex', 'codex', '#369b83'],
  ['antigravity', 'Antigravity', 'agy', '#8178d1'],
  ['opencode', 'OpenCode', 'opencode', '#348ba5'],
  ['freebuff', 'Freebuff', 'freebuff', '#c75a88'],
  ['gemini', 'Gemini', 'gemini', '#527ed0']
].map(([id, name, command, color]) => ({ id, name, command, color, cwd: '' }));

function field(value, label, max, required = false) {
  if (typeof value !== 'string') throw new Error(`${label}을 입력하세요.`);
  const text = value.trim();
  if ((required && !text) || text.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
    throw new Error(`${label}은 ${required ? '1~' : ''}${max}자까지 입력할 수 있습니다.`);
  }
  return text;
}

class AgentWorkspace {
  constructor(vscode, file) {
    this.vscode = vscode;
    this.file = file;
    this.termIds = new WeakMap();
    this.bindings = new Map();
    this.store = { version: 1, agents: DEFAULT_AGENTS.map(a => ({ ...a })), sessions: [] };
    this.error = '';
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (saved.version !== 1 || !Array.isArray(saved.agents) || !Array.isArray(saved.sessions)) throw new Error('invalid store');
      if (saved.agents.some(a => !a || typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.command !== 'string') || saved.sessions.some(s => !s || typeof s.id !== 'string' || typeof s.title !== 'string' || typeof s.cwd !== 'string' || typeof s.createdAt !== 'string')) throw new Error('invalid records');
      this.store = saved;
    } catch (e) {
      if (e.code !== 'ENOENT') this.error = '작업실 저장 파일을 읽지 못했습니다. 원본을 보존했습니다. PC에서 agent-workspace.json을 확인하세요.';
    }
    this.sync();
  }

  commit(change) {
    if (this.error) throw new Error(this.error);
    const before = structuredClone(this.store);
    try {
      const result = change();
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.store, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return result;
    } catch (e) {
      this.store = before;
      throw e;
    }
  }

  idFor(term) {
    let id = this.termIds.get(term);
    if (!id) {
      const envId = term.creationOptions && term.creationOptions.env && term.creationOptions.env.REMOTE_SESSION_ID;
      const restored = this.store.sessions.find(s => s.id === envId || (s.terminalName && (s.terminalName === term.name || s.terminalName === term.creationOptions?.name)));
      id = restored ? restored.id : `terminal-${randomUUID()}`;
      this.termIds.set(term, id);
    }
    return id;
  }

  sync() {
    this.bindings.clear();
    for (const term of this.vscode.window.terminals) this.bindings.set(this.idFor(term), term);
  }

  resolve(id, allowActive = false) {
    this.sync();
    const term = id ? this.bindings.get(id) : allowActive && this.vscode.window.activeTerminal;
    if (!term) throw new Error('대상 터미널이 닫혔습니다. 작업 목록에서 열린 작업을 선택하세요.');
    return term;
  }

  state() {
    this.sync();
    const terminals = this.vscode.window.terminals.map((t, index) => ({
      id: this.idFor(t), index, name: t.name, active: t === this.vscode.window.activeTerminal
    }));
    return {
      agents: this.store.agents,
      sessions: this.store.sessions.map(s => ({
        ...s, open: this.bindings.has(s.id), active: this.bindings.has(s.id) && this.bindings.get(s.id) === this.vscode.window.activeTerminal,
        status: this.bindings.has(s.id) ? s.status : s.status === 'closed' ? 'closed' : 'detached'
      })).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      terminals, error: this.error,
      defaultCwd: this.vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.env.USERPROFILE || process.cwd()
    };
  }

  folder(value) {
    const cwd = value || this.state().defaultCwd;
    if (!path.isAbsolute(cwd) || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('PC에 있는 작업 폴더의 전체 경로를 입력하세요.');
    }
    return fs.realpathSync(cwd);
  }

  saveAgent(data) {
    const existing = data.id && this.store.agents.find(a => a.id === data.id);
    if (data.id && !existing) throw new Error('에이전트를 찾지 못했습니다. 목록을 새로고침하세요.');
    const agent = {
      id: existing ? existing.id : randomUUID(),
      name: field(data.name, '이름', 40, true),
      command: field(data.command, '실행 명령', 1024, true),
      cwd: field(data.cwd || '', '작업 폴더', 1024),
      color: /^#[\da-f]{6}$/i.test(data.color || '') ? data.color : '#527ed0'
    };
    if (/[\r\n]/.test(agent.command)) throw new Error('실행 명령은 한 줄로 입력하세요.');
    if (agent.cwd) agent.cwd = this.folder(agent.cwd);
    this.commit(() => {
      if (existing) this.store.agents[this.store.agents.indexOf(existing)] = agent;
      else {
        if (this.store.agents.length >= 50) throw new Error('에이전트는 50개까지 등록할 수 있습니다.');
        this.store.agents.push(agent);
      }
    });
    return agent;
  }

  deleteAgent(id) {
    if (!this.store.agents.some(a => a.id === id)) throw new Error('에이전트를 찾지 못했습니다.');
    this.commit(() => { this.store.agents = this.store.agents.filter(a => a.id !== id); });
  }

  create(data) {
    const agent = this.store.agents.find(a => a.id === data.agentId);
    if (!agent) throw new Error('사용할 에이전트를 선택하세요.');
    const id = randomUUID();
    const title = field(data.title || `${agent.name} 작업`, '작업 이름', 80, true);
    const cwd = this.folder(field(data.cwd || agent.cwd || '', '작업 폴더', 1024));
    const session = {
      id, title, agentId: agent.id, agentName: agent.name, command: agent.command, cwd,
      terminalName: `${agent.name} · ${title} [${id.slice(0, 8)}]`,
      status: 'opened', notes: '', lastPrompt: '', lastMessage: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
    this.commit(() => {
      if (this.store.sessions.length >= 500) throw new Error('보관 중인 작업이 500개입니다. 닫힌 작업을 정리하세요.');
      this.store.sessions.push(session);
    });
    let term;
    try {
      term = this.vscode.window.createTerminal({
        name: session.terminalName, cwd,
        env: buildTerminalEnv(id)
      });
      this.termIds.set(term, id);
      this.bindings.set(id, term);
      term.show(false);
      term.sendText(agent.command, true);
    } catch (e) {
      if (term) term.dispose();
      this.commit(() => { this.store.sessions = this.store.sessions.filter(s => s.id !== id); });
      throw e;
    }
    return session;
  }

  select(id) {
    const term = this.resolve(id);
    term.show(false);
    return this.vscode.commands.executeCommand('workbench.action.terminal.focus');
  }

  update(id, data) {
    const s = this.store.sessions.find(s => s.id === id);
    if (!s) throw new Error('작업을 찾지 못했습니다.');
    const changes = {};
    if (data.title !== undefined) changes.title = field(data.title, '작업 이름', 80, true);
    if (data.notes !== undefined) changes.notes = field(data.notes, '인계 메모', 8000);
    if (data.status !== undefined) {
      if (!['opened', 'sent', 'waiting', 'done', 'stopped', 'closed', 'error'].includes(data.status)) throw new Error('올바른 작업 상태를 선택하세요.');
      changes.status = data.status;
    }
    if (data.lastPrompt !== undefined) changes.lastPrompt = String(data.lastPrompt).slice(0, 4000);
    if (data.lastMessage !== undefined) changes.lastMessage = String(data.lastMessage).slice(0, 4000);
    this.commit(() => Object.assign(s, changes, { updatedAt: new Date().toISOString() }));
    return s;
  }

  sent(term, text, key) {
    const id = this.idFor(term);
    if (!this.store.sessions.some(s => s.id === id)) return;
    if (key === 'ctrlc') this.update(id, { status: 'stopped' });
    else if (text !== undefined) this.update(id, { lastPrompt: text, status: 'sent' });
    else if (key === 'enter' || key === 'yes') this.update(id, { status: 'sent' });
  }

  closed(term) {
    const id = this.idFor(term);
    this.bindings.delete(id);
    if (this.store.sessions.some(s => s.id === id)) this.update(id, { status: 'closed' });
  }

  notify(data) {
    if (!data.sessionId || !this.store.sessions.some(s => s.id === data.sessionId)) return;
    if (!['waiting', 'done'].includes(data.status)) return;
    this.update(data.sessionId, { status: data.status, lastMessage: data.message || data.body || '' });
  }

  forget(id) {
    this.sync();
    if (this.bindings.has(id)) throw new Error('열린 작업은 목록에서 지울 수 없습니다. 먼저 PC에서 터미널을 닫으세요.');
    this.commit(() => { this.store.sessions = this.store.sessions.filter(s => s.id !== id); });
  }

  handoff(id) {
    const s = this.store.sessions.find(s => s.id === id);
    if (!s) throw new Error('작업을 찾지 못했습니다.');
    return [
      `다음 작업을 이어서 진행해 주세요: ${s.title}`, `작업 폴더: ${s.cwd}`,
      `이전 에이전트: ${s.agentName}`, '', '작업 인계 메모:', s.notes || '(메모 없음)', '',
      '최근 요청:', s.lastPrompt || '(기록 없음)', '', '최근 완료·대기 알림:', s.lastMessage || '(기록 없음)', '',
      '현재 파일과 변경 사항을 확인하고, 완료한 일과 남은 일을 구분해서 이어서 진행해 주세요.'
    ].join('\n');
  }
}

module.exports = { AgentWorkspace, DEFAULT_AGENTS };
