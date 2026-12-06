const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');

const REMOTE_PORT = 7788;
const PC_CONTROL_PS1 = path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'pc-control.ps1');
const sourceExtensionDir = path.join(__dirname, 'ai-terminal-studio-ext');
const extensionDir = fs.existsSync(sourceExtensionDir) ? sourceExtensionDir : path.join(os.homedir(), '.vscode', 'extensions', 'custom.ai-terminal-studio-1.0.0');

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

function setClipboardAndPaste(text, pressEnter = true) {
  return new Promise((resolve) => {
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    const keySeq = pressEnter ? '^v{ENTER}' : '^v';
    const ps = `
      Add-Type -AssemblyName System.Windows.Forms
      $str = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}'))
      [System.Windows.Forms.Clipboard]::SetText($str)
      Start-Sleep -Milliseconds 60
      [System.Windows.Forms.SendKeys]::SendWait('${keySeq}')
    `;
    exec(`powershell.exe -NoProfile -STA -NonInteractive -Command "${ps.replace(/\r?\n/g, '; ')}"`, () => resolve());
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  let publicUrl = '';
  try { publicUrl = JSON.parse(fs.readFileSync(path.join(process.env.LOCALAPPDATA || '', 'vscode-remote', 'state.json'), 'utf8').replace(/^\uFEFF/, '')).padUrl; } catch (_) {}
  if ((req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`, publicUrl].includes(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403); res.end(JSON.stringify({ ok: false, error: '다른 사이트에서 보낸 요청입니다.' })); return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ terminals: [], agents: [], sessions: [], workspaceAvailable: false, host: os.hostname() }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/workspace') {
    res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '작업실을 사용하려면 PC에서 VS Code를 열어 주세요.' }));
    return;
  }

  if (req.method === 'GET' && ['/workspace-ui.js', '/workspace-ui.css', '/icon-180.png', '/icon-512.png'].includes(req.url)) {
    try {
      const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };
      res.writeHead(200, { 'Content-Type': types[path.extname(req.url)] });
      res.end(fs.readFileSync(path.join(extensionDir, req.url.slice(1))));
    } catch (_) { res.writeHead(404); res.end(); }
    return;
  }

  if (req.method === 'GET' && req.url.startsWith('/api/screenshot')) {
    const urlObj = new URL(req.url, 'http://localhost');
    const mode = urlObj.searchParams.get('mode') || 'term1';
    const b64 = await runPcControl(`-Cmd capture -Mode ${mode}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ image: b64 ? `data:image/jpeg;base64,${b64}` : null }));
    return;
  }

  if (req.method === 'POST' && req.url === '/api/action') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        let result = { unlocked: true };
        if (data.action === 'launchAgent') {
          await setClipboardAndPaste(data.cmd, true);
        } else if (data.action === 'sendPrompt' || data.action === 'typePcWindow') {
          await setClipboardAndPaste(data.text, true);
        } else if (data.action === 'mouseClick') {
          await runPcControl(
            `-Cmd click -Mode ${data.mode || 'mon1'} -RelX ${Number(data.relX).toFixed(4)} -RelY ${Number(data.relY).toFixed(4)} -ClickType ${data.clickType || 'left'}`
          );
        } else if (data.action === 'mouseDrag' && data.copy === false) {
          const mode = data.mode || 'mon1';
          const coordinates = [data.relX1, data.relY1, data.relX2, data.relY2];
          if (!['mon1', 'mon2', 'term1', 'term2'].includes(mode) ||
              !coordinates.every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
            throw new Error('드래그할 화면 또는 좌표가 올바르지 않습니다.');
          }
          const [fromX, fromY, toX, toY] = coordinates.map(value => value.toFixed(4));
          const out = await runPcControl(`-Cmd dragonly -Mode ${mode} -RelX ${fromX} -RelY ${fromY} -KeyName "${toX},${toY}"`);
          result = { dragged: !!out?.startsWith('DRAGGED:'), blockedBy: out?.match(/^BLOCKED:(.*)$/)?.[1] || null };
        } else if (data.action === 'mouseWheel') {
          await runPcControl(`-Cmd wheel -ClickType ${data.dir || 'down'}`);
        } else if (data.action === 'pcKey') {
          await runPcControl(`-Cmd sendkey -KeyName "${data.key}"`);
        } else if (data.action === 'scroll') {
          const k = data.direction === 'upPage' ? '{PGUP}' : '{PGDN}';
          await runPcControl(`-Cmd sendkey -KeyName "${k}"`);
        } else if (data.action === 'key') {
          const keyMap = {
            enter: '{ENTER}',
            yes: 'y{ENTER}',
            no: 'n{ENTER}',
            esc: '{ESC}',
            ctrlc: '^c',
            tab: '{TAB}',
            up: '{UP}',
            down: '{DOWN}',
            left: '{LEFT}',
            right: '{RIGHT}'
          };
          if (keyMap[data.key]) {
            await runPcControl(`-Cmd sendkey -KeyName "${keyMap[data.key]}"`);
          }
        } else if (data.action === 'unlockClick') {
          await new Promise((r) => exec('schtasks.exe /run /tn "VSCodeRemote-InputAgent"', () => r()));
          await runPcControl('-Cmd unlockclick');
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(e) }));
      }
    });
    return;
  }

  // Require the same HTML from extension.js or serve directly
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(getHtml());
});

function getHtml() {
  try {
    return require(path.join(extensionDir, 'mobile-page.js')).getIphoneWebAppHtml();
  } catch (e) {}
  return '<h1>Remote Server Running</h1>';
}

server.on('error', () => process.exit(0));
// Tailscale serve 가 이 PC 안에서 접속하므로 외부 네트워크에는 열지 않는다
server.listen(REMOTE_PORT, '127.0.0.1');
