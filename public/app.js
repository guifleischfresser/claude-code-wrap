(function () {
  'use strict';

  var TOKEN = document.querySelector('meta[name="ccw-token"]').content;
  var $ = function (id) { return document.getElementById(id); };

  var state = { folders: [], settings: {}, envClaudeBin: '', claudeResolved: null };
  var current = { taskId: null, folderId: null, running: false, stream: null };
  var collapsed = loadJson('ccw.collapsed', {});
  var renderer = CCWRender.createRenderer($('messages'), { onDecide: decide });

  function loadJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }

  function api(method, url, body) {
    var opts = { method: method, headers: { 'x-ccw-token': TOKEN } };
    if (body !== undefined) {
      opts.headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Erro ' + res.status);
        return data;
      });
    });
  }

  function toast(msg) {
    var t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 4000);
  }

  function findTask(id) {
    for (var i = 0; i < state.folders.length; i++) {
      var f = state.folders[i];
      for (var j = 0; j < f.tasks.length; j++) if (f.tasks[j].id === id) return { folder: f, task: f.tasks[j] };
    }
    return null;
  }

  function modeLabel(settings) {
    return settings.bypass ? 'BYPASS' : settings.mode;
  }

  // ---------- estado / barra lateral ----------
  function refresh() {
    return api('GET', '/api/state').then(function (s) {
      state = s;
      renderSidebar();
      renderTopbar();
    }).catch(function (err) { toast(err.message); });
  }

  var refreshTimer = null;
  function refreshSoon() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 80);
  }

  var sidebarRendered = false;
  function renderSidebar() {
    var nav = $('folders');
    nav.textContent = '';
    // Anima só na primeira renderização; re-renderizações (eventos de estado) não piscam.
    nav.classList.toggle('no-anim', sidebarRendered);
    sidebarRendered = true;
    if (!state.folders.length) {
      var p = document.createElement('p');
      p.className = 'sidebar-empty';
      p.textContent = 'Nenhuma pasta ainda.';
      nav.appendChild(p);
    }
    state.folders.forEach(function (f, idx) {
      var sec = document.createElement('section');
      sec.className = 'folder' + (collapsed[f.id] ? ' collapsed' : '') + (current.folderId === f.id ? ' active' : '');
      sec.style.setProperty('--i', idx);

      var head = document.createElement('div');
      head.className = 'folder-head';
      var toggle = document.createElement('button');
      toggle.className = 'folder-toggle';
      toggle.title = f.path;
      toggle.setAttribute('aria-expanded', String(!collapsed[f.id]));
      var caret = document.createElement('span');
      caret.className = 'caret';
      caret.textContent = '▸';
      var name = document.createElement('span');
      name.className = 'folder-name';
      name.textContent = f.name;
      toggle.appendChild(caret);
      toggle.appendChild(name);
      if (f.settings.bypass) {
        var warn = document.createElement('span');
        warn.className = 'mini-badge danger';
        warn.textContent = 'bypass';
        toggle.appendChild(warn);
      }
      toggle.addEventListener('click', function () {
        collapsed[f.id] = !collapsed[f.id];
        localStorage.setItem('ccw.collapsed', JSON.stringify(collapsed));
        renderSidebar();
      });
      var gear = document.createElement('button');
      gear.className = 'icon-btn small';
      gear.title = 'Configurações da pasta';
      gear.setAttribute('aria-label', 'Configurações da pasta ' + f.name);
      gear.textContent = '⚙';
      gear.addEventListener('click', function () { openFolderSettings(f.id); });
      var addTask = document.createElement('button');
      addTask.className = 'icon-btn small';
      addTask.title = 'Nova tarefa';
      addTask.setAttribute('aria-label', 'Nova tarefa em ' + f.name);
      addTask.textContent = '+';
      addTask.addEventListener('click', function () { newTask(f.id); });
      head.appendChild(toggle);
      head.appendChild(addTask);
      head.appendChild(gear);
      sec.appendChild(head);

      var ul = document.createElement('ul');
      ul.className = 'tasks';
      f.tasks.forEach(function (t) {
        var li = document.createElement('li');
        var a = document.createElement('button');
        a.className = 'task' + (t.id === current.taskId ? ' selected' : '') + (t.running ? ' running' : '');
        var dot = document.createElement('span');
        dot.className = 'dot';
        dot.title = t.running ? 'Em execução' : '';
        var label = document.createElement('span');
        label.className = 'task-title';
        label.textContent = t.title;
        a.appendChild(dot);
        a.appendChild(label);
        a.addEventListener('click', function () { selectTask(t.id); });
        li.appendChild(a);
        ul.appendChild(li);
      });
      var li2 = document.createElement('li');
      var nt = document.createElement('button');
      nt.className = 'task new';
      nt.textContent = '+ tarefa';
      nt.addEventListener('click', function () { newTask(f.id); });
      li2.appendChild(nt);
      ul.appendChild(li2);
      sec.appendChild(ul);
      nav.appendChild(sec);
    });
  }

  function renderTopbar() {
    var found = current.taskId ? findTask(current.taskId) : null;
    var has = Boolean(found);
    $('topbar').hidden = !has;
    $('composer').hidden = !has;
    $('empty').hidden = has;
    $('messages').hidden = !has;
    if (!has) return;
    $('task-title').textContent = found.task.title;
    $('task-path').textContent = found.folder.path;
    var badge = $('mode-badge');
    badge.textContent = modeLabel(found.folder.settings);
    badge.className = 'badge' + (found.folder.settings.bypass ? ' danger' : '');
    badge.title = found.folder.settings.bypass ? 'Bypass total ativo: sem pedidos de permissão' : 'Modo de permissão da pasta';
  }

  function setRunning(running) {
    current.running = running;
    $('btn-stop').hidden = !running;
    $('btn-send').hidden = running;
    $('composer').classList.toggle('running', running);
  }

  // ---------- tarefa ----------
  function selectTask(taskId) {
    if (current.stream) { current.stream.close(); current.stream = null; }
    var found = findTask(taskId);
    current.taskId = found ? taskId : null;
    current.folderId = found ? found.folder.id : null;
    if (found) localStorage.setItem('ccw.lastTask', taskId); else localStorage.removeItem('ccw.lastTask');
    history.replaceState(null, '', found ? '#/t/' + taskId : location.pathname);
    renderer.clear();
    setRunning(false);
    renderSidebar();
    renderTopbar();
    if (!found) return;
    var es = new EventSource('/api/tasks/' + encodeURIComponent(taskId) + '/stream?token=' + encodeURIComponent(TOKEN));
    current.stream = es;
    es.onmessage = function (e) {
      if (current.stream !== es) return;
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      handleStream(msg);
    };
    $('input-message').focus();
  }

  function handleStream(msg) {
    if (msg.kind === 'snapshot') {
      // Também chega em reconexões: redesenha tudo a partir do servidor.
      renderer.clear();
      $('messages').classList.add('no-anim');
      msg.entries.forEach(renderer.entry);
      if (msg.partial) renderer.entry({ kind: 'partial', text: msg.partial });
      setRunning(msg.running);
      renderer.scrollToEnd();
      requestAnimationFrame(function () { $('messages').classList.remove('no-anim'); });
      return;
    }
    if (msg.kind === 'status') {
      setRunning(msg.running);
      return;
    }
    if (msg.kind === 'deleted') {
      selectTask(null);
      return;
    }
    renderer.entry(msg);
  }

  function newTask(folderId) {
    collapsed[folderId] = false;
    localStorage.setItem('ccw.collapsed', JSON.stringify(collapsed));
    api('POST', '/api/folders/' + folderId + '/tasks', {}).then(function (task) {
      return refresh().then(function () { selectTask(task.id); });
    }).catch(function (err) { toast(err.message); });
  }

  function decide(permId, choice) {
    return api('POST', '/api/permissions/' + permId, choice).then(function () {});
  }

  // ---------- composer ----------
  var input = $('input-message');
  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 260) + 'px';
  }
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });
  $('composer').addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value;
    if (!text.trim() || !current.taskId || current.running) return;
    var taskId = current.taskId;
    input.value = '';
    autosize();
    setRunning(true);
    api('POST', '/api/tasks/' + taskId + '/messages', { text: text }).catch(function (err) {
      toast(err.message);
      if (current.taskId === taskId) { input.value = text; setRunning(false); }
    });
  });
  $('btn-stop').addEventListener('click', function () {
    if (!current.taskId) return;
    api('POST', '/api/tasks/' + current.taskId + '/stop', {}).catch(function (err) { toast(err.message); });
  });

  // ---------- renomear / excluir ----------
  function renameTask() {
    var found = findTask(current.taskId);
    if (!found) return;
    var title = prompt('Novo nome da tarefa:', found.task.title);
    if (!title || !title.trim()) return;
    api('PATCH', '/api/tasks/' + current.taskId, { title: title }).then(refresh).catch(function (err) { toast(err.message); });
  }
  $('task-title').addEventListener('click', renameTask);
  $('task-title').addEventListener('keydown', function (e) { if (e.key === 'Enter') renameTask(); });
  $('btn-delete-task').addEventListener('click', function () {
    var found = findTask(current.taskId);
    if (!found || !confirm('Excluir a tarefa "' + found.task.title + '" e seu histórico?')) return;
    var id = current.taskId;
    api('DELETE', '/api/tasks/' + id).then(function () {
      selectTask(null);
      return refresh();
    }).catch(function (err) { toast(err.message); });
  });

  // ---------- adicionar pasta ----------
  var folderForm = $('form-add-folder');
  $('btn-add-folder').addEventListener('click', function () {
    folderForm.hidden = false;
    $('folder-error').textContent = '';
    $('input-folder').focus();
  });
  $('btn-cancel-folder').addEventListener('click', function () { folderForm.hidden = true; });
  folderForm.addEventListener('submit', function (e) {
    e.preventDefault();
    api('POST', '/api/folders', { path: $('input-folder').value }).then(function (folder) {
      $('input-folder').value = '';
      folderForm.hidden = true;
      return refresh().then(function () {
        if (!folder.tasks.length) newTask(folder.id);
      });
    }).catch(function (err) { $('folder-error').textContent = err.message; });
  });

  // ---------- configurações da pasta ----------
  var dlgFolder = $('dlg-folder');
  var editingFolder = null;
  function openFolderSettings(folderId) {
    var f = state.folders.find(function (x) { return x.id === folderId; });
    if (!f) return;
    editingFolder = f.id;
    $('dlg-folder-path').textContent = f.path;
    $('sel-mode').value = f.settings.mode;
    $('chk-bypass').checked = f.settings.bypass;
    syncBypass();
    dlgFolder.returnValue = '';
    dlgFolder.showModal();
  }
  function syncBypass() {
    $('sel-mode').disabled = $('chk-bypass').checked;
    dlgFolder.classList.toggle('bypass-on', $('chk-bypass').checked);
  }
  $('chk-bypass').addEventListener('change', syncBypass);
  $('btn-folder-settings').addEventListener('click', function () { if (current.folderId) openFolderSettings(current.folderId); });
  dlgFolder.addEventListener('close', function () {
    if (dlgFolder.returnValue !== 'save' || !editingFolder) return;
    var bypass = $('chk-bypass').checked;
    var f = state.folders.find(function (x) { return x.id === editingFolder; });
    if (bypass && f && !f.settings.bypass && !confirm('Ativar o bypass total? O Claude poderá executar qualquer coisa nesta pasta sem pedir permissão.')) return;
    api('PUT', '/api/folders/' + editingFolder + '/settings', { mode: $('sel-mode').value, bypass: bypass })
      .then(refresh).catch(function (err) { toast(err.message); });
  });
  $('btn-remove-folder').addEventListener('click', function () {
    var f = state.folders.find(function (x) { return x.id === editingFolder; });
    if (!f || !confirm('Remover "' + f.name + '" da lista? Os arquivos no disco não serão apagados.')) return;
    dlgFolder.close();
    api('DELETE', '/api/folders/' + f.id).then(function () {
      if (current.folderId === f.id) selectTask(null);
      return refresh();
    }).catch(function (err) { toast(err.message); });
  });

  // ---------- configurações globais ----------
  var dlgSettings = $('dlg-settings');
  $('btn-settings').addEventListener('click', function () {
    $('input-claude-bin').value = state.settings.claudeBin || '';
    $('input-claude-bin').placeholder = state.envClaudeBin || 'claude (procurado no PATH)';
    $('claude-resolved').textContent = state.claudeResolved ? 'Em uso: ' + state.claudeResolved : 'Claude Code CLI não encontrado. Instale-o ou informe o caminho.';
    dlgSettings.returnValue = '';
    dlgSettings.showModal();
  });
  dlgSettings.addEventListener('close', function () {
    if (dlgSettings.returnValue !== 'save') return;
    api('PUT', '/api/settings', { claudeBin: $('input-claude-bin').value }).then(function (s) {
      state = s;
      renderSidebar();
      if (!s.claudeResolved) toast('Claude Code CLI não encontrado nesse caminho.');
    }).catch(function (err) { toast(err.message); });
  });

  // ---------- eventos globais ----------
  function connectGlobal() {
    var es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
    es.onmessage = function (e) {
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.type === 'hello' || msg.type === 'state' || msg.type === 'status' || msg.type === 'permission') refreshSoon();
    };
  }

  window.addEventListener('hashchange', function () {
    var h = /^#\/t\/([\w-]+)$/.exec(location.hash);
    if (h && h[1] !== current.taskId && findTask(h[1])) selectTask(h[1]);
  });

  refresh().then(function () {
    var m = /^#\/t\/([\w-]+)$/.exec(location.hash);
    var last = m ? m[1] : localStorage.getItem('ccw.lastTask');
    if (last && findTask(last)) selectTask(last);
    else renderTopbar();
    connectGlobal();
  });
})();
