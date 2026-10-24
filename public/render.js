/* Renderização do histórico/stream de uma tarefa. Todo conteúdo do Claude é tratado como não confiável. */
(function () {
  'use strict';

  DOMPurify.addHook('afterSanitizeAttributes', function (node) {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function markdown(text) {
    var div = el('div', 'md');
    var html = marked.parse(String(text || ''), { gfm: true, breaks: false });
    div.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'] });
    div.querySelectorAll('pre code').forEach(function (code) {
      try { hljs.highlightElement(code); } catch (e) { /* linguagem desconhecida */ }
    });
    return div;
  }

  function codeBlock(text, lang) {
    var pre = el('pre', 'code');
    var code = el('code');
    var s = String(text === undefined || text === null ? '' : text);
    if (lang && hljs.getLanguage(lang) && s.length < 200000) {
      code.innerHTML = hljs.highlight(s, { language: lang, ignoreIllegals: true }).value;
      code.className = 'hljs language-' + lang;
    } else {
      code.textContent = s;
    }
    pre.appendChild(code);
    return pre;
  }

  function shortPath(p) {
    if (!p) return '';
    var parts = String(p).split(/[\\/]/);
    return parts.length > 3 ? '…/' + parts.slice(-3).join('/') : String(p);
  }

  function diffView(oldText, newText) {
    var lines = CCWDiff.withContext(CCWDiff.diffLines(oldText, newText), 3);
    var box = el('div', 'diff');
    lines.forEach(function (l) {
      var cls = l.type === '+' ? 'add' : l.type === '-' ? 'del' : l.type === '…' ? 'gap' : 'ctx';
      var row = el('div', 'diff-line ' + cls);
      row.appendChild(el('span', 'diff-sign', l.type === '…' ? '⋯' : l.type));
      row.appendChild(el('span', 'diff-text', l.text));
      box.appendChild(row);
    });
    if (!lines.length) box.appendChild(el('div', 'diff-line gap', '(sem alterações)'));
    return box;
  }

  function toolSummary(name, input) {
    input = input || {};
    switch (name) {
      case 'Bash': return String(input.description || input.command || '').split('\n')[0];
      case 'Edit': case 'MultiEdit': case 'Write': case 'Read': case 'NotebookEdit':
        return shortPath(input.file_path || input.notebook_path);
      case 'Grep': return (input.pattern || '') + (input.path ? '  em ' + shortPath(input.path) : '');
      case 'Glob': return input.pattern || '';
      case 'WebFetch': return input.url || '';
      case 'WebSearch': return input.query || '';
      case 'Task': case 'Agent': return input.description || '';
      case 'TodoWrite': return (input.todos || []).length + ' itens';
      default: return '';
    }
  }

  function toolInputView(name, input) {
    input = input || {};
    var wrap = el('div', 'tool-input');
    if (name === 'Edit') {
      wrap.appendChild(el('div', 'tool-path', input.file_path || ''));
      wrap.appendChild(diffView(input.old_string, input.new_string));
    } else if (name === 'MultiEdit') {
      wrap.appendChild(el('div', 'tool-path', input.file_path || ''));
      (input.edits || []).forEach(function (e) { wrap.appendChild(diffView(e.old_string, e.new_string)); });
    } else if (name === 'Write') {
      wrap.appendChild(el('div', 'tool-path', input.file_path || ''));
      wrap.appendChild(diffView('', input.content));
    } else if (name === 'Bash') {
      wrap.appendChild(codeBlock('$ ' + (input.command || ''), 'bash'));
    } else if (name === 'TodoWrite') {
      var ul = el('ul', 'todos');
      (input.todos || []).forEach(function (t) {
        var mark = t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○';
        ul.appendChild(el('li', 'todo ' + (t.status || ''), mark + ' ' + (t.content || t.activeForm || '')));
      });
      wrap.appendChild(ul);
    } else if (name === 'ExitPlanMode' && input.plan) {
      wrap.appendChild(markdown(input.plan));
    } else {
      wrap.appendChild(codeBlock(JSON.stringify(input, null, 2), 'json'));
    }
    return wrap;
  }

  function resultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(function (c) { return c && c.type === 'text' ? c.text : c && c.type ? '[' + c.type + ']' : ''; }).join('\n');
    }
    return content === undefined || content === null ? '' : JSON.stringify(content, null, 2);
  }

  function fmtCost(n) {
    return typeof n === 'number' ? 'US$ ' + n.toFixed(n < 0.01 ? 4 : 2) : null;
  }

  function fmtDuration(ms) {
    if (typeof ms !== 'number') return null;
    if (ms < 1000) return ms + ' ms';
    var s = ms / 1000;
    if (s < 60) return s.toFixed(1).replace('.', ',') + ' s';
    return Math.floor(s / 60) + ' min ' + Math.round(s % 60) + ' s';
  }

  /**
   * Cria um renderizador ligado a um container.
   * @param {HTMLElement} container
   * @param {{ onDecide: (permId: string, choice: object) => Promise<void> }} hooks
   */
  function createRenderer(container, hooks) {
    var tools = {}; // tool_use_id -> { card, status, body }
    var perms = {}; // permId -> { card, entry }
    var streaming = null; // { el, text, scheduled }

    function stick() {
      return container.scrollHeight - container.scrollTop - container.clientHeight < 120;
    }
    function add(node) {
      var keep = stick();
      container.appendChild(node);
      if (streaming && streaming.el !== node && streaming.el.parentNode) container.appendChild(streaming.el);
      if (keep) container.scrollTop = container.scrollHeight;
      return node;
    }

    function clear() {
      container.textContent = '';
      tools = {};
      perms = {};
      streaming = null;
    }

    function userMsg(entry) {
      var m = el('div', 'msg msg-user');
      m.appendChild(el('div', 'bubble', entry.text));
      add(m);
    }

    function assistantText(text) {
      if (!text || !text.trim()) return;
      var m = el('div', 'msg msg-assistant');
      m.appendChild(markdown(text));
      add(m);
    }

    function toolUse(block) {
      var card = el('details', 'msg tool');
      if (block.name === 'Edit' || block.name === 'Write' || block.name === 'MultiEdit' || block.name === 'TodoWrite') card.open = true;
      var sum = el('summary', 'tool-head');
      sum.appendChild(el('span', 'tool-name', block.name));
      sum.appendChild(el('span', 'tool-sum', toolSummary(block.name, block.input)));
      var status = el('span', 'tool-status running', '…');
      sum.appendChild(status);
      card.appendChild(sum);
      var body = el('div', 'tool-body');
      body.appendChild(toolInputView(block.name, block.input));
      card.appendChild(body);
      tools[block.id] = { card: card, status: status, body: body, name: block.name };
      add(card);
    }

    function toolResult(block) {
      var t = tools[block.tool_use_id];
      var text = resultText(block.content);
      if (!t) return;
      t.status.textContent = block.is_error ? 'erro' : 'ok';
      t.status.className = 'tool-status ' + (block.is_error ? 'error' : 'ok');
      if (block.is_error) t.card.classList.add('is-error');
      if (text) {
        var res = el('div', 'tool-result');
        res.appendChild(el('div', 'tool-result-label', block.is_error ? 'Erro' : 'Resultado'));
        var pre = el('pre', 'output');
        pre.textContent = text;
        res.appendChild(pre);
        t.body.appendChild(res);
      }
    }

    function finishRunningTools() {
      Object.keys(tools).forEach(function (id) {
        var t = tools[id];
        if (t.status.classList.contains('running')) {
          t.status.textContent = '—';
          t.status.className = 'tool-status idle';
        }
      });
    }

    function resultLine(ev) {
      var line = el('div', 'msg meta-line' + (ev.is_error ? ' is-error' : ''));
      var parts = [ev.is_error ? '✗ ' + (ev.subtype === 'success' ? 'erro' : ev.subtype || 'erro') : '✓ concluído'];
      var cost = fmtCost(ev.total_cost_usd);
      var dur = fmtDuration(ev.duration_ms);
      if (cost) parts.push(cost);
      if (dur) parts.push(dur);
      if (typeof ev.num_turns === 'number') parts.push(ev.num_turns + (ev.num_turns === 1 ? ' turno' : ' turnos'));
      line.textContent = parts.join('  ·  ');
      add(line);
      if (ev.is_error && ev.result) {
        var err = el('div', 'msg error-box');
        err.appendChild(el('pre', 'output', ev.result));
        add(err);
      }
    }

    function systemLine(ev) {
      if (ev.subtype === 'init') {
        var bits = ['sessão ' + String(ev.session_id || '').slice(0, 8)];
        if (ev.model) bits.push(ev.model);
        if (ev.permissionMode) bits.push('modo ' + ev.permissionMode);
        add(el('div', 'msg meta-line faint', bits.join('  ·  ')));
      } else if (ev.subtype === 'compact_boundary') {
        add(el('div', 'msg meta-line faint', '— contexto compactado —'));
      }
    }

    function claudeEvent(ev) {
      if (!ev || !ev.type) return;
      if (ev.type === 'system') return systemLine(ev);
      if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        ev.message.content.forEach(function (b) {
          if (b.type === 'text') { dropStreaming(); assistantText(b.text); }
          else if (b.type === 'tool_use') { dropStreaming(); toolUse(b); }
        });
        return;
      }
      if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
        ev.message.content.forEach(function (b) { if (b.type === 'tool_result') toolResult(b); });
        return;
      }
      if (ev.type === 'result') return resultLine(ev);
    }

    // ---------- permissões ----------
    function permissionCard(entry) {
      var card = el('div', 'msg perm');
      card.dataset.permId = entry.permId;
      perms[entry.permId] = { card: card, entry: entry };
      drawPermission(card, entry);
      add(card);
    }

    function drawPermission(card, entry) {
      card.textContent = '';
      card.className = 'msg perm status-' + entry.status;
      var isQuestion = entry.toolName === 'AskUserQuestion';
      var head = el('div', 'perm-head');
      head.appendChild(el('span', 'perm-icon', isQuestion ? '?' : '!'));
      head.appendChild(el('span', 'perm-title', isQuestion ? 'O Claude tem uma pergunta' : entry.toolName === 'ExitPlanMode' ? 'O Claude propõe este plano' : 'O Claude quer usar ' + entry.toolName));
      card.appendChild(head);

      if (entry.status !== 'pending') {
        var r = entry.response || {};
        var txt = entry.status === 'allowed' ? '✓ Permitido' : entry.status === 'denied' ? '✗ Negado' : '— Cancelado';
        if (r.answers) txt = '✓ Respondido: ' + Object.keys(r.answers).map(function (q) { return r.answers[q]; }).join(' · ');
        else if (r.message && entry.status === 'denied') txt += ': ' + r.message;
        if (!isQuestion) card.appendChild(toolInputView(entry.toolName, entry.input));
        card.appendChild(el('div', 'perm-outcome', txt));
        return;
      }

      var errorEl = el('p', 'form-error');
      var busy = false;
      function decide(choice) {
        if (busy) return;
        busy = true;
        card.classList.add('busy');
        hooks.onDecide(entry.permId, choice).catch(function (err) {
          busy = false;
          card.classList.remove('busy');
          errorEl.textContent = err.message || 'Falha ao enviar resposta';
        });
      }

      if (isQuestion) {
        var questions = (entry.input && entry.input.questions) || [];
        var answers = questions.map(function () { return { picked: [], other: '' }; });
        questions.forEach(function (q, qi) {
          var box = el('div', 'question');
          if (q.header) box.appendChild(el('span', 'chip', q.header));
          box.appendChild(el('p', 'question-text', q.question));
          var opts = el('div', 'options');
          (q.options || []).forEach(function (o) {
            var b = el('button', 'opt');
            b.type = 'button';
            b.appendChild(el('span', 'opt-label', o.label));
            if (o.description) b.appendChild(el('span', 'opt-desc', o.description));
            b.addEventListener('click', function () {
              var a = answers[qi];
              var idx = a.picked.indexOf(o.label);
              if (q.multiSelect) {
                if (idx === -1) a.picked.push(o.label); else a.picked.splice(idx, 1);
              } else {
                a.picked = idx === -1 ? [o.label] : [];
                opts.querySelectorAll('.opt').forEach(function (x) { x.classList.remove('picked'); });
              }
              b.classList.toggle('picked', a.picked.indexOf(o.label) !== -1);
            });
            opts.appendChild(b);
          });
          box.appendChild(opts);
          var other = el('input', 'other');
          other.type = 'text';
          other.placeholder = 'Outra resposta (texto livre)';
          other.addEventListener('input', function () { answers[qi].other = other.value; });
          box.appendChild(other);
          card.appendChild(box);
        });
        var row = el('div', 'row');
        var send = el('button', 'btn btn-primary', 'Responder');
        send.type = 'button';
        send.addEventListener('click', function () {
          var out = {};
          for (var i = 0; i < questions.length; i++) {
            var a = answers[i];
            var value = a.other.trim() || a.picked.join(', ');
            if (!value) { errorEl.textContent = 'Responda: ' + questions[i].question; return; }
            out[questions[i].question] = value;
          }
          decide({ behavior: 'allow', answers: out });
        });
        var no = el('button', 'btn', 'Não responder');
        no.type = 'button';
        no.addEventListener('click', function () { decide({ behavior: 'deny', message: 'O usuário preferiu não responder.' }); });
        row.appendChild(send);
        row.appendChild(no);
        card.appendChild(row);
      } else {
        card.appendChild(toolInputView(entry.toolName, entry.input));
        var actions = el('div', 'row');
        var yes = el('button', 'btn btn-primary', 'Sim');
        yes.type = 'button';
        yes.addEventListener('click', function () { decide({ behavior: 'allow' }); });
        var nope = el('button', 'btn btn-danger', 'Não');
        nope.type = 'button';
        nope.addEventListener('click', function () { decide({ behavior: 'deny' }); });
        actions.appendChild(yes);
        actions.appendChild(nope);
        card.appendChild(actions);
        var free = el('div', 'free');
        var input = el('input', 'other');
        input.type = 'text';
        input.placeholder = 'Ou responda com texto (nega e explica ao Claude o que fazer)';
        var sendTxt = el('button', 'btn', 'Enviar');
        sendTxt.type = 'button';
        var sendFree = function () { if (input.value.trim()) decide({ behavior: 'deny', message: input.value.trim() }); };
        sendTxt.addEventListener('click', sendFree);
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendFree(); } });
        free.appendChild(input);
        free.appendChild(sendTxt);
        card.appendChild(free);
      }
      card.appendChild(errorEl);
    }

    function permissionUpdate(msg) {
      var p = perms[msg.permId];
      if (!p) return;
      p.entry.status = msg.status;
      p.entry.response = msg.response;
      drawPermission(p.card, p.entry);
    }

    // ---------- streaming ----------
    function partial(text) {
      if (!streaming) {
        var node = el('div', 'msg msg-assistant streaming');
        streaming = { el: node, text: '', scheduled: false };
        add(node);
      }
      streaming.text += text;
      if (!streaming.scheduled) {
        streaming.scheduled = true;
        var s = streaming;
        requestAnimationFrame(function () {
          s.scheduled = false;
          if (streaming !== s) return;
          var keep = stick();
          s.el.textContent = '';
          s.el.appendChild(markdown(s.text));
          if (keep) container.scrollTop = container.scrollHeight;
        });
      }
    }

    function dropStreaming() {
      if (streaming && streaming.el.parentNode) streaming.el.parentNode.removeChild(streaming.el);
      streaming = null;
    }

    function entry(e) {
      switch (e.kind) {
        case 'user': return userMsg(e);
        case 'event': return claudeEvent(e.ev);
        case 'permission': return permissionCard(e);
        case 'permission_update': return permissionUpdate(e);
        case 'partial': return partial(e.text);
        case 'partial_reset': return dropStreaming();
        case 'notice': return add(el('div', 'msg meta-line', e.text));
        case 'error': {
          var box = el('div', 'msg error-box');
          box.appendChild(el('strong', null, e.message));
          if (e.detail) box.appendChild(el('pre', 'output', e.detail));
          return add(box);
        }
        case 'run_end':
          dropStreaming();
          finishRunningTools();
          return undefined;
        default:
          return undefined;
      }
    }

    return { clear: clear, entry: entry, dropStreaming: dropStreaming, scrollToEnd: function () { container.scrollTop = container.scrollHeight; } };
  }

  window.CCWRender = { createRenderer: createRenderer, fmtCost: fmtCost, fmtDuration: fmtDuration };
})();
