/* Mobile task workspace. Agent output is shown in the chat view (text) or the PC viewer. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const labels = { opened: '터미널 열림', sent: '입력 보냄', waiting: '입력 대기', done: '완료', stopped: '중단 요청', closed: '닫힘', detached: '연결 없음', error: '오류' };
  let state = { agents: [], sessions: [], terminals: [] };
  let selected = '';
  try { selected = localStorage.getItem('remote_workspace_target') || ''; } catch (_) {}
  let showClosed = false;
  let signature = '';
  let dialogReturnFocus;

  function node(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function button(text, fn, cls) {
    const b = node('button', cls || 'ws-button', text);
    b.type = 'button'; b.onclick = fn;
    return b;
  }
  function remember(id) {
    selected = id;
    try { localStorage.setItem('remote_workspace_target', id); } catch (_) {}
    signature = '';
    render();
  }
  async function request(action, fields) {
    const res = await fetch('/api/workspace', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ action }, fields || {}))
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || '작업을 처리하지 못했습니다.');
    return data.result;
  }
  function report(err) { showToast(err.message || 'PC에 연결하지 못했습니다.'); }
  async function select(id) {
    try {
      await request('selectSession', { id });
      remember(id);
      showSelectedTerminal();
      await loadState();
    } catch (e) { report(e); }
  }
  function target() { return state.terminals.find(t => t.id === selected); }

  const root = $('workspaceRoot');
  root.innerHTML = '<div class="ws-heading"><div><span class="ws-eyebrow">내 PC의 에이전트</span><h2>AI 작업실 <span id="wsCount"></span></h2></div><button type="button" class="ws-button ws-primary" id="wsNew">＋ 새 작업</button></div>' +
    '<div id="wsError" class="ws-error" role="status" hidden></div><div id="wsTasks" class="ws-tasks"></div>' +
    '<div class="ws-footer"><button type="button" id="wsHistory" class="ws-text">닫힌 작업 보기</button><button type="button" id="wsManage" class="ws-text">에이전트 관리 ↗</button></div>' +
    '<div class="ws-target" id="wsTarget" role="status"></div>';
  $('wsNew').onclick = () => newSession();
  $('wsHistory').onclick = () => { showClosed = !showClosed; signature = ''; render(); };
  $('wsManage').onclick = () => { setMenuTab('agent'); scrollToRemoteTools($('workspaceAgents')); };

  const dialog = document.createElement('dialog');
  dialog.id = 'wsDialog';
  dialog.className = 'ws-dialog';
  dialog.setAttribute('aria-labelledby', 'wsDialogTitle');
  dialog.innerHTML = '<form id="wsForm"><div class="ws-heading"><h2 id="wsDialogTitle"></h2><button type="button" id="wsDismiss" class="ws-dismiss" aria-label="닫기">×</button></div><div id="wsFields"></div><p id="wsFormError" class="ws-error" role="alert"></p><div class="ws-dialog-actions"><button type="button" class="ws-button" id="wsCancel">취소</button><button class="ws-button ws-primary" type="submit" id="wsSave">저장</button></div></form>';
  document.body.appendChild(dialog);
  function closeDialog() { dialog.close(); if (dialogReturnFocus?.isConnected) dialogReturnFocus.focus(); }
  $('wsCancel').onclick = closeDialog;
  $('wsDismiss').onclick = closeDialog;
  dialog.addEventListener('click', e => { if (e.target === dialog && !$('wsSave').disabled) closeDialog(); });
  dialog.addEventListener('cancel', e => { if ($('wsSave').disabled) e.preventDefault(); });

  function inputField(label, id, value, options) {
    options = options || {};
    const wrapper = node('label', 'ws-field');
    wrapper.appendChild(node('span', '', label));
    const input = node(options.multiline ? 'textarea' : 'input');
    input.id = id; input.name = id; input.value = value || '';
    input.autocomplete = 'off'; input.spellcheck = false;
    if (options.required) input.required = true;
    input.maxLength = options.max || 1024;
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.multiline) input.rows = 7;
    if (options.type) input.type = options.type;
    wrapper.appendChild(input);
    $('wsFields').appendChild(wrapper);
    return input;
  }
  function agentSelect(value) {
    const wrapper = node('label', 'ws-field');
    wrapper.appendChild(node('span', '', '사용할 에이전트'));
    const select = node('select'); select.id = 'wsAgent'; select.required = true; select.setAttribute('aria-label', '사용할 에이전트');
    state.agents.forEach(a => { const o = node('option', '', a.name); o.value = a.id; select.appendChild(o); });
    if (value) select.value = value;
    wrapper.appendChild(select); $('wsFields').appendChild(wrapper);
    return select;
  }
  function openDialog(title, saveLabel, populate, submit) {
    dialogReturnFocus = document.activeElement;
    $('wsDialogTitle').textContent = title;
    $('wsFields').replaceChildren(); $('wsFormError').textContent = '';
    $('wsSave').textContent = saveLabel;
    populate();
    $('wsForm').onsubmit = async e => {
      e.preventDefault();
      if ($('wsSave').disabled) return;
      $('wsSave').disabled = true; $('wsCancel').disabled = true; $('wsDismiss').disabled = true;
      $('wsFormError').textContent = '';
      try { await submit(); closeDialog(); await loadState(); }
      catch (err) { $('wsFormError').textContent = err.message || 'PC에 연결하지 못했습니다. 입력 내용은 유지했습니다.'; }
      finally { $('wsSave').disabled = false; $('wsCancel').disabled = false; $('wsDismiss').disabled = false; }
    };
    dialog.showModal();
  }
  function newSession(agentId, previous) {
    if (!state.agents.length) { editAgent(); return; }
    openDialog(previous ? '다른 에이전트에 이어 맡기기' : '새 작업', '작업 열기', () => {
      const picker = agentSelect(agentId);
      inputField('작업 이름', 'wsTitle', previous ? previous.title : '', { required: true, max: 80, placeholder: '예: 출석체크 오류 수정' });
      const agent = state.agents.find(a => a.id === picker.value);
      const cwd = inputField('PC의 작업 폴더', 'wsCwd', previous?.cwd || agent?.cwd || state.defaultCwd, { required: true });
      picker.onchange = () => { const a = state.agents.find(a => a.id === picker.value); if (!previous) cwd.value = a?.cwd || state.defaultCwd || ''; };
      $('wsFields').appendChild(node('p', 'ws-help', '기존 작업을 유지하고 새 터미널을 엽니다. 같은 폴더의 파일은 함께 사용합니다.'));
      if (previous) $('wsFields').appendChild(node('p', 'ws-help', '인계 내용을 입력창에 준비합니다. 새 에이전트가 실행되면 내용을 확인하고 직접 보내세요.'));
    }, async () => {
      // Read the source record before opening a terminal so a failed handoff never opens an empty task.
      const draft = previous ? (await request('handoff', { id: previous.id })).text : '';
      const session = await request('createSession', { agentId: $('wsAgent').value, title: $('wsTitle').value, cwd: $('wsCwd').value });
      remember(session.id);
      showSelectedTerminal();
      if (draft) { $('promptInput').value = draft; syncSend(); }
      showToast('새 작업을 열었습니다. 에이전트 실행 화면을 확인하세요.');
    });
  }
  function editAgent(agent) {
    openDialog(agent ? '에이전트 편집' : '에이전트 추가', '저장', () => {
      inputField('이름', 'wsAgentName', agent?.name || '', { required: true, max: 40, placeholder: '예: Gemini' });
      inputField('실행 명령', 'wsCommand', agent?.command || '', { required: true, placeholder: '예: gemini' });
      inputField('기본 작업 폴더 (선택)', 'wsAgentCwd', agent?.cwd || '', { placeholder: state.defaultCwd || '비우면 현재 VS Code 작업 폴더' });
      inputField('구분 색', 'wsColor', agent?.color || '#527ed0', { type: 'color', max: 7 });
      $('wsFields').appendChild(node('p', 'ws-help', 'PC에 설치하고 로그인한 도구의 실행 명령을 입력하세요. 저장한 명령은 새 작업을 열 때 실행합니다.'));
    }, async () => {
      await request('saveAgent', { id: agent?.id, name: $('wsAgentName').value, command: $('wsCommand').value, cwd: $('wsAgentCwd').value, color: $('wsColor').value });
      showToast('에이전트를 저장했습니다.');
    });
  }
  function editTask(s) {
    openDialog('작업 메모·상태', '저장', () => {
      inputField('작업 이름', 'wsTitle', s.title, { required: true, max: 80 });
      const wrap = node('label', 'ws-field'); wrap.appendChild(node('span', '', '작업 상태'));
      const select = node('select'); select.id = 'wsTaskStatus'; select.setAttribute('aria-label', '작업 상태');
      ['opened', 'sent', 'waiting', 'done', 'stopped'].forEach(k => { const o = node('option', '', labels[k]); o.value = k; select.appendChild(o); });
      select.value = ['opened', 'sent', 'waiting', 'done', 'stopped'].includes(s.status) ? s.status : 'opened';
      wrap.appendChild(select); if (s.open) $('wsFields').appendChild(wrap);
      inputField('완료한 일·남은 일·주의할 점', 'wsNotes', s.notes, { multiline: true, max: 8000, placeholder: '다음 에이전트가 알아야 할 내용을 적어 주세요.' });
    }, () => request('updateSession', Object.assign({ id: s.id, title: $('wsTitle').value, notes: $('wsNotes').value }, s.open ? { status: $('wsTaskStatus').value } : {})));
  }
  async function removeAgent(a) {
    if (!confirm(a.name + '을 에이전트 목록에서 삭제할까요? 기존 작업은 유지됩니다.')) return;
    try { await request('deleteAgent', { id: a.id }); await loadState(); } catch (e) { report(e); }
  }
  async function forget(s) {
    if (!confirm('“' + s.title + '”의 작업 기록과 메모를 지울까요?')) return;
    try { await request('forgetSession', { id: s.id }); await loadState(); } catch (e) { report(e); }
  }
  function render() {
    const sig = JSON.stringify([state, selected, showClosed]);
    if (signature === sig) return;
    signature = sig;
    const available = state.workspaceAvailable !== false;
    $('wsNew').disabled = !available || !!state.error;
    $('wsError').hidden = available && !state.error;
    $('wsError').textContent = state.error || 'VS Code 연결을 기다리고 있습니다. PC 화면 제어는 계속 사용할 수 있습니다.';
    const open = state.sessions.filter(s => s.open);
    $('wsCount').textContent = open.length ? String(open.length) : '';
    const tasks = $('wsTasks'); tasks.replaceChildren();
    const visible = state.sessions.filter(s => s.open || showClosed);
    if (!visible.length) tasks.appendChild(node('p', 'ws-empty', '에이전트를 골라 새 작업을 열어 보세요. 같은 에이전트도 여러 작업으로 나눌 수 있습니다.'));
    visible.forEach(s => {
      const a = state.agents.find(a => a.id === s.agentId);
      const card = node('article', 'ws-task' + (s.id === selected ? ' is-selected' : ''));
      card.style.setProperty('--agent-color', a?.color || '#527ed0');
      const main = button('', () => select(s.id), 'ws-task-main'); main.disabled = !s.open;
      main.setAttribute('aria-pressed', String(s.id === selected));
      const line = node('span', 'ws-task-line');
      line.appendChild(node('span', 'ws-agent-name', s.agentName));
      line.appendChild(node('span', 'ws-state ws-state-' + s.status, labels[s.status] || '상태 확인'));
      main.appendChild(line); main.appendChild(node('strong', '', s.title));
      const folder = node('span', 'ws-folder', s.cwd); folder.title = s.cwd; main.appendChild(folder);
      card.appendChild(main);
      if (s.status === 'detached') {
        card.appendChild(node('p', 'ws-task-note', '연결할 VS Code 터미널이 없어요. 이어 맡기기로 이전 메모를 새 작업에 가져올 수 있어요.'));
      }
      const actions = node('div', 'ws-task-actions');
      actions.appendChild(button('메모·상태', () => editTask(s), 'ws-text'));
      actions.appendChild(button('이어 맡기기', () => newSession(undefined, s), 'ws-text'));
      if (!s.open) actions.appendChild(button('기록 삭제', () => forget(s), 'ws-text ws-danger'));
      card.appendChild(actions); tasks.appendChild(card);
    });
    $('wsHistory').textContent = showClosed ? '닫힌 작업 숨기기' : '닫힌 작업 보기';
    const t = target();
    $('wsTarget').textContent = t ? '입력 대상 · ' + (state.sessions.find(s => s.id === selected)?.title || t.name) : selected ? '선택한 터미널이 없습니다 · 열린 작업을 선택하세요' : '입력할 작업 또는 터미널을 선택하세요';
    $('wsTarget').classList.toggle('is-missing', !t);
    showDockTarget();
    const manager = $('workspaceAgents'); manager.replaceChildren();
    const heading = node('div', 'ws-heading'); heading.appendChild(node('h2', '', '에이전트'));
    heading.appendChild(button('＋ 추가', () => editAgent(), 'ws-button ws-primary')); manager.appendChild(heading);
    manager.appendChild(node('p', 'ws-help', '도구별 실행 명령과 기본 폴더를 관리합니다. 실행 상태는 터미널 화면에서 확인할 수 있습니다.'));
    state.agents.forEach(a => {
      const row = node('div', 'ws-agent-row'); row.style.setProperty('--agent-color', a.color);
      const launch = button('', () => newSession(a.id), 'ws-agent-launch');
      launch.appendChild(node('strong', '', a.name)); launch.appendChild(node('code', '', a.command)); launch.disabled = !available || !!state.error;
      row.appendChild(launch); row.appendChild(button('편집', () => editAgent(a), 'ws-text'));
      row.appendChild(button('삭제', () => removeAgent(a), 'ws-text ws-danger')); manager.appendChild(row);
    });
    manager.appendChild(node('p', 'ws-help', 'Claude·Codex 완료/대기 훅이 연결된 새 작업은 상태가 자동 반영됩니다. 다른 도구는 메모·상태에서 직접 변경하세요.'));
  }
  // 하단 입력 막대의 '보낼 곳' 표시 (PC 창 모드일 때는 그대로 둔다)
  function showDockTarget() {
    const box = $('dockTarget'), text = $('dockTargetText');
    if (!box || !text || box.classList.contains('pc-mode')) return;
    const t = target();
    text.textContent = t ? (state.sessions.find(s => s.id === selected)?.title || t.name) : '작업을 선택하세요';
    box.classList.toggle('is-missing', !t);
  }
  window.AgentWorkspaceUI = {
    refreshTarget: showDockTarget,
    get selectedTerminalId() { return selected; },
    acceptState(data) {
      state = Object.assign({ agents: [], sessions: [], terminals: [], workspaceAvailable: false }, data);
      if (!selected && state.terminals.length) remember((state.terminals.find(t => t.active) || state.terminals[0]).id);
      render();
    },
    selectTerminal(id) { return select(id); },
    get hasTarget() { return !!target(); },
    get available() { return state.workspaceAvailable !== false; },
    isSelected(id) { return id === selected; }
  };
  render();
})();
