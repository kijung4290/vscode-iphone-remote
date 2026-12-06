'use strict';

// 휴대폰 '채팅' 보기: VS Code 터미널에 쓰이는 출력을 화면 없는 xterm에 그대로 흘려 넣어
// 커서 이동·지우기까지 반영된 화면을 복원하고, 그 글자와 색을 휴대폰으로 넘긴다.
// 출력 이벤트(onDidWriteTerminalData)는 제안 API라 argv.json의 enable-proposed-api로 켜야 한다.
let HeadlessTerminal = null;
try { ({ Terminal: HeadlessTerminal } = require('@xterm/headless')); } catch (e) {}
// VS Code 터미널은 Unicode 11 글자폭(이모지 2칸)을 쓴다. 거울도 같게 세야 칸 위치가 맞는다. 없으면 기본(v6)으로 둔다.
let Unicode11Addon = null;
try { ({ Unicode11Addon } = require('@xterm/addon-unicode11')); } catch (e) {}

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 40;
const SCROLLBACK = 3000;
const MAX_LINES = 800;
const FLAG_BOLD = 1, FLAG_DIM = 2, FLAG_ITALIC = 4, FLAG_UNDERLINE = 8, FLAG_INVERSE = 16;

function colorOf(cell, fg) {
  if (fg ? cell.isFgDefault() : cell.isBgDefault()) return null;
  const value = fg ? cell.getFgColor() : cell.getBgColor();
  if (fg ? cell.isFgRGB() : cell.isBgRGB()) return '#' + value.toString(16).padStart(6, '0');
  return value; // 0~255 팔레트 번호
}

function flagsOf(cell) {
  return (cell.isBold() ? FLAG_BOLD : 0) | (cell.isDim() ? FLAG_DIM : 0) | (cell.isItalic() ? FLAG_ITALIC : 0) |
    (cell.isUnderline() ? FLAG_UNDERLINE : 0) | (cell.isInverse() ? FLAG_INVERSE : 0);
}

// 한 줄을 [글자, 글자색, 배경색, 모양] 묶음으로 압축한다.
// 끝의 빈칸(배경 없음)은 버리되, 다음 줄로 이어지는 줄이면 단어 사이 공백이라 남긴다.
function lineRuns(line, cols, cell, trim = true) {
  const runs = [];
  let text = '', fg = null, bg = null, flags = 0;
  const flush = () => {
    if (!text) return;
    const run = [text];
    if (fg !== null || bg !== null || flags) run.push(fg);
    if (bg !== null || flags) run.push(bg);
    if (flags) run.push(flags);
    runs.push(run);
    text = '';
  };
  for (let x = 0; x < cols; x++) {
    if (!line.getCell(x, cell) || cell.getWidth() === 0) continue; // 넓은 글자의 뒷칸
    const nextFg = colorOf(cell, true), nextBg = colorOf(cell, false), nextFlags = flagsOf(cell);
    if (nextFg !== fg || nextBg !== bg || nextFlags !== flags) { flush(); fg = nextFg; bg = nextBg; flags = nextFlags; }
    text += cell.getChars() || ' ';
  }
  flush();
  while (trim && runs.length) {
    const last = runs[runs.length - 1];
    if (last[2] !== undefined && last[2] !== null) break;
    if (last[3] & FLAG_INVERSE) break;
    last[0] = last[0].replace(/ +$/, '');
    if (last[0]) break;
    runs.pop();
  }
  return runs;
}

class TerminalMirror {
  constructor(vscode, log) {
    this.vscode = vscode;
    this.log = log || (() => {});
    this.mirrors = new Map();
    this.available = false;
    this.reason = HeadlessTerminal ? 'notStarted' : 'module';
  }

  start(subscriptions) {
    if (!HeadlessTerminal) return false;
    const win = this.vscode.window;
    // 허용되지 않은 제안 API는 이벤트에 구독하는 순간 예외가 난다 (읽기만 해서는 알 수 없음)
    try {
      if (typeof win.onDidWriteTerminalData !== 'function') throw new Error('no proposal');
      subscriptions.push(win.onDidWriteTerminalData(e => this.write(e.terminal, e.data)));
    } catch (e) {
      this.reason = 'proposal';
      this.log(`terminal mirror proposal error: ${e && e.message}`);
      return false;
    }
    try {
      if (typeof win.onDidChangeTerminalDimensions === 'function') subscriptions.push(win.onDidChangeTerminalDimensions(e => this.resize(e.terminal, e.dimensions)));
    } catch (e) {}
    subscriptions.push(win.onDidCloseTerminal(t => this.drop(t)));
    subscriptions.push({ dispose: () => { for (const t of [...this.mirrors.keys()]) this.drop(t); } });
    this.available = true;
    this.reason = '';
    return true;
  }

  ensure(terminal) {
    let m = this.mirrors.get(terminal);
    if (m) return m;
    let dims;
    try { dims = terminal.dimensions; } catch (e) {}
    const term = new HeadlessTerminal({
      cols: dims?.columns || DEFAULT_COLS, rows: dims?.rows || DEFAULT_ROWS,
      scrollback: SCROLLBACK, allowProposedApi: true
    });
    if (Unicode11Addon) {
      try { term.loadAddon(new Unicode11Addon()); term.unicode.activeVersion = '11'; } catch (e) { this.log(`mirror unicode11: ${e.message}`); }
    }
    m = { term, version: 0, since: new Date().toISOString() };
    this.mirrors.set(terminal, m);
    return m;
  }

  // 폭이 PC 터미널과 다르면 커서로 그리는 화면(Claude·Codex)이 옆줄로 넘쳐 뒤섞인다.
  // 크기 바뀜 이벤트는 거울이 생기기 전에 오거나 빠질 수 있어서, 쓸 때마다 실제 크기를 다시 맞춘다.
  // VS Code는 확장이 다시 켜지기 전부터 열려 있던 터미널의 크기를, 창 크기가 한 번 바뀔 때까지 알려 주지 않는다.
  syncSize(terminal, m) {
    let dims;
    try { dims = terminal.dimensions; } catch (e) {}
    if (dims && dims.columns > 0) m.sized = true;
    this.resizeMirror(m, dims);
  }

  write(terminal, data) {
    if (!terminal || typeof data !== 'string') return;
    const m = this.ensure(terminal);
    this.syncSize(terminal, m);
    m.term.write(data, () => { m.version++; });
  }

  resize(terminal, dims) {
    const m = this.mirrors.get(terminal);
    if (!m) return;
    if (dims && dims.columns > 0) m.sized = true;
    this.resizeMirror(m, dims);
  }

  resizeMirror(m, dims) {
    if (!dims || !(dims.columns > 0) || !(dims.rows > 0)) return;
    if (m.term.cols === dims.columns && m.term.rows === dims.rows) return;
    try { m.term.resize(dims.columns, dims.rows); m.version++; } catch (e) { this.log(`mirror resize: ${e.message}`); }
  }

  drop(terminal) {
    const m = this.mirrors.get(terminal);
    if (!m) return;
    this.mirrors.delete(terminal);
    try { m.term.dispose(); } catch (e) {}
  }

  // since가 지금 판과 같으면 내용 없이 돌려줘서 0.7초마다 묻는 휴대폰의 데이터 사용을 줄인다.
  // 줄바꿈이 터미널 폭 때문에 생긴 줄(isWrapped)은 앞줄에 이어 붙여, 휴대폰 폭으로 다시 줄바꿈되게 한다.
  // 전체 화면 앱(alt 화면)은 칸 위치로 그린 판이라 이어 붙이지 않고 줄 그대로 보낸다 (휴대폰은 가로로 밀어 본다).
  snapshot(terminal, since) {
    if (!this.available) return { available: false, reason: this.reason };
    const m = this.mirrors.get(terminal);
    if (!m) return { available: true, version: 0, lines: [], empty: true };
    this.syncSize(terminal, m);
    if (Number(since) === m.version) return { available: true, version: m.version, unchanged: true };
    const buf = m.term.buffer.active;
    const alt = buf.type === 'alternate';
    const cols = m.term.cols;
    const cell = buf.getNullCell();
    let last = buf.length - 1;
    while (last >= 0 && !buf.getLine(last)?.translateToString(true).trim()) last--;
    let first = Math.max(0, last + 1 - MAX_LINES);
    while (!alt && first > 0 && buf.getLine(first)?.isWrapped) first--;
    const lines = [];
    for (let y = first; y <= last; y++) {
      const line = buf.getLine(y);
      if (!line) continue;
      const joinNext = !alt && buf.getLine(y + 1)?.isWrapped;
      const runs = lineRuns(line, cols, cell, !joinNext);
      if (!alt && line.isWrapped && lines.length) lines[lines.length - 1].push(...runs);
      else lines.push(runs);
    }
    return { available: true, version: m.version, cols, sized: !!m.sized, alt, since: m.since, lines };
  }
}

module.exports = { TerminalMirror, lineRuns };
