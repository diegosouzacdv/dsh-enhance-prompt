window.__ModuleLoader__.load({
  id: '@diegosouzacdv/dsh-enhance-prompt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // Optional: react-dom for portaling the floating side panel to body.
    var ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch (e) { ReactDOM = null; }

    /**
     * Find the Lexical editor element in the composer.
     */
    function findEditor() {
      var selectors = [
        '[data-lexical-editor="true"]',
        '[role="textbox"][contenteditable="true"]',
        '[contenteditable="true"]'
      ];
      for (var i = 0; i < selectors.length; i++) {
        var els = document.querySelectorAll(selectors[i]);
        for (var j = 0; j < els.length; j++) {
          var el = els[j];
          if (el.closest('[data-conversation-scroll]') || el.closest('[class*="composer"]')) {
            return el;
          }
        }
      }
      return document.querySelector('[contenteditable="true"]');
    }

    /**
     * Read the plain text draft from the Lexical editor DOM.
     */
    function readDraftFromDOM() {
      var editor = findEditor();
      if (!editor) return '';
      return (editor.textContent || '').trim();
    }

    return {
      inject: ['slots'],
      apply(ctx, config) {
        // ---------- Shared helpers ----------
        function resolveSessionId(props) {
          var sessionId = (props && props.sessionId)
            || (props && props.session && props.session.id)
            || null;
          if (!sessionId) {
            var urlMatch = window.location.pathname.match(/session\/([^/?#]+)/)
              || window.location.hash.match(/session\/([^/?#]+)/);
            if (urlMatch) sessionId = urlMatch[1];
          }
          return sessionId;
        }

        function norm(s) {
          return (s || '').toLowerCase().replace(/[^a-z0-9\u00c0-\uffff]+/g, ' ').trim();
        }

        // BR-156: locale of the served UI strings — pt* -> 'pt', anything else -> 'en'.
        function localeId() {
          return /^pt/i.test(navigator.language || 'en') ? 'pt' : 'en';
        }

        // Served UI dictionary lookup (B4): a valid translated string wins, otherwise
        // the embedded English fallback keeps the UI usable while the dict loads.
        function uiText(dict, key, fallback) {
          return dict && typeof dict[key] === 'string' ? dict[key] : fallback;
        }
        function uiTemplate(dict, key, fallback, values) {
          var text = uiText(dict, key, fallback);
          for (var name in values) text = text.split('{' + name + '}').join(String(values[name]));
          return text;
        }

        function downloadFile(name, content, mime) {
          try {
            var blob = new Blob([content], { type: mime });
            var a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = name;
            a.click();
            setTimeout(function() { URL.revokeObjectURL(a.href); }, 2000);
          } catch (e) { /* ignore */ }
        }

        // ---------- Task Plan on/off preference (persisted) ----------
        var TASKPLAN_KEY = 'dsh-enhance-prompt-taskplan';
        var TASKPLAN_EVENT = 'dsh-enhance-prompt-taskplan-change';
        function isTaskPlanEnabled() {
          try { return localStorage.getItem(TASKPLAN_KEY) !== '0'; } catch (e) { return true; }
        }
        function setTaskPlanEnabled(v) {
          try { localStorage.setItem(TASKPLAN_KEY, v ? '1' : '0'); } catch (e) { /* ignore */ }
          try { window.dispatchEvent(new CustomEvent(TASKPLAN_EVENT)); } catch (e) { /* ignore */ }
        }

        // ---------- DSH's own todo_write card (slot `tool.call.toolview`, key `todo_write`) ----------
        // BR-159: DSH draws a checklist card for every todo_write call. While the Task Plan panel
        // is on, that card is a second, poorer copy of the plan, so the plugin shadows it.
        // `tool.call.toolview` is a keyed slot: entries for the same key coexist by `priority`
        // (ascending, shipped views sit at 0) and the lowest live one renders, so a view
        // registered under the shipped entry replaces it — and dropping the registration puts
        // DSH's view back at once, without an F5. Same key + same priority as another plugin
        // throws naming the occupant: then the native card simply stays.
        // Options come from the plugin row (`hideNativeTodoCard: false` keeps the card; `panel:
        // 'off'` keeps it too, there being no panel to replace it with). The loader hands the
        // row config to apply(); the Host also repeats both on every GET answer in case the
        // synced config did not reach the Client.
        var hideNativeTodoCard = !(config && config.hideNativeTodoCard === false);
        var panelOff = !!(config && config.panel === 'off');
        var todoViewOn = false; // the shadow is registered (or its registration was refused)
        var disposeTodoView = null;
        function HiddenTodoRow() { return null; }
        function shouldShadowTodoCard() {
          return hideNativeTodoCard && !panelOff && isTaskPlanEnabled();
        }
        function syncTodoCardShadow() {
          var shadow = shouldShadowTodoCard();
          if (shadow === todoViewOn) return;
          todoViewOn = shadow;
          if (shadow) {
            disposeTodoView = ctx.slots.inject('tool.call.toolview', function() {
              try {
                return ctx.slots.register({ name: 'tool.call.toolview', key: 'todo_write', priority: -1 }, HiddenTodoRow);
              } catch (e) {
                // Nothing to dispose: the registration never happened.
                console.warn('[enhance-prompt] could not shadow the native todo_write card: ' + (e && e.message ? e.message : String(e)));
              }
            });
          } else {
            if (typeof disposeTodoView === 'function') disposeTodoView();
            disposeTodoView = null;
          }
        }
        function noteHostOptions(data) {
          if (!data || typeof data !== 'object') return;
          var nextHide = data.hideNativeTodoCard === undefined ? hideNativeTodoCard : data.hideNativeTodoCard !== false;
          var nextPanelOff = data.panel === undefined ? panelOff : data.panel === 'off';
          if (nextHide === hideNativeTodoCard && nextPanelOff === panelOff) return;
          hideNativeTodoCard = nextHide;
          panelOff = nextPanelOff;
          syncTodoCardShadow();
        }

        // Tell the Host this session's Task Plan preference (drives auto plans).
        function reportTaskPlanPref(sessionId, enabled) {
          if (!sessionId) return;
          fetch('/plugin/enhance-prompt', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: sessionId, taskPlan: !!enabled }),
          }).catch(function() { /* ignore */ });
        }

        // ---------- Layout preference (persisted) ----------
        var LAYOUT_KEY = 'dsh-enhance-prompt-task-layout';
        var LAYOUTS = ['bottom', 'right-bottom', 'right-top', 'left-top', 'left-bottom'];
        var LAYOUT_GLYPH = {
          'bottom': '▁',
          'right-bottom': '◢',
          'right-top': '◥',
          'left-top': '◤',
          'left-bottom': '◣',
        };
        var LAYOUT_LABEL = {
          'bottom': 'Horizontal, below the prompt input',
          'right-bottom': 'Vertical, right side (bottom)',
          'right-top': 'Vertical, right side (top)',
          'left-top': 'Vertical, left side (top)',
          'left-bottom': 'Vertical, left side (bottom)',
        };
        function getLayout() {
          try {
            var l = localStorage.getItem(LAYOUT_KEY);
            return LAYOUTS.indexOf(l) !== -1 ? l : 'bottom';
          } catch (e) { return 'bottom'; }
        }
        function saveLayout(l) {
          try { localStorage.setItem(LAYOUT_KEY, l); } catch (e) { /* ignore */ }
        }

        // ---------- Resizable side panels (one size shared by the four floating layouts) ----------
        var SIZE_KEY = 'dsh-enhance-prompt-task-size';
        var DEFAULT_SIZE = { width: 310, height: null }; // height null = the default max-height (viewport-based)
        var MIN_WIDTH = 220, MIN_HEIGHT = 160;
        var EDGE = 14;            // anchor distance from the viewport edge (see panelStyle)
        var TOP_GAP = 56;         // the top layouts sit below the host's top bar
        // Keep the panel on screen whatever the pointer does: never narrower/shorter than the
        // minimums, never past the viewport minus the anchors.
        function clampSize(w, h) {
          var vw = (typeof window.innerWidth === 'number' && window.innerWidth) || 1920
          var vh = (typeof window.innerHeight === 'number' && window.innerHeight) || 1080
          var maxW = Math.max(MIN_WIDTH, vw - 2 * EDGE)
          var maxH = Math.max(MIN_HEIGHT, vh - EDGE - TOP_GAP)
          return {
            width: Math.min(maxW, Math.max(MIN_WIDTH, Math.round(w))),
            height: Math.min(maxH, Math.max(MIN_HEIGHT, Math.round(h))),
          }
        }
        function getSize() {
          try {
            var raw = localStorage.getItem(SIZE_KEY)
            if (!raw) return null
            var s = JSON.parse(raw)
            if (!s || typeof s !== 'object' || !Number.isFinite(s.width) || !Number.isFinite(s.height)) return null
            return clampSize(s.width, s.height)
          } catch (e) { return null }
        }
        function saveSize(s) {
          try { localStorage.setItem(SIZE_KEY, s ? JSON.stringify(s) : null) } catch (e) { /* ignore */ }
        }

        // ---------- Task Plan panel (conversation.composer.dock) ----------
        function TaskPanel(props) {
          var sessionId = resolveSessionId(props);
          var st = React.useState(null);
          var state = st[0], setState = st[1];
          var dm = React.useState(null);
          var dismissedRev = dm[0], setDismissedRev = dm[1];
          var ex = React.useState(null);
          var expandedOverride = ex[0], setExpandedOverride = ex[1];
          var ly = React.useState(getLayout());
          var layout = ly[0], setLayoutState = ly[1];
          // User size for the side layouts (null = default). Saved on pointer-up, not on every move.
          var sz = React.useState(getSize);
          var size = sz[0], setSizeState = sz[1];
          var dragRef = React.useRef(null); // { axis: 'both'|'x'|'y', x, y, width, height, live }
          function beginResize(mode, ev) {
            if (ev && typeof ev.preventDefault === 'function') ev.preventDefault()
            var vw = (typeof window.innerWidth === 'number' && window.innerWidth) || 1920
            var vh = (typeof window.innerHeight === 'number' && window.innerHeight) || 1080
            var start = size || { width: DEFAULT_SIZE.width, height: Math.min(0.64 * vh, 560) }
            // mode is the moving edge ('corner' | 'left'/'right' | 'top'/'bottom'); the axis follows from it
            var axis = mode === 'corner' ? 'both' : mode === 'left' || mode === 'right' ? 'x' : 'y'
            dragRef.current = { axis: axis, x: ev.clientX, y: ev.clientY, width: start.width, height: start.height }
            dragRef.current.live = null
            document.addEventListener('pointermove', onResizeMove)
            document.addEventListener('pointerup', endResize)
          }
          function onResizeMove(ev) {
            var d = dragRef.current
            var dx = ev.clientX - d.x, dy = ev.clientY - d.y
            // Anchors stay in the corners: on a right-anchored layout the pointer travels left to
            // widen; on a bottom-anchored one it travels up to grow. Each edge handle uses one axis,
            // so a diagonal move on it never leaks into the other dimension.
            var rightAnchored = layout === 'right-bottom' || layout === 'right-top'
            var bottomAnchored = layout === 'right-bottom' || layout === 'left-bottom'
            var w = d.axis === 'y' ? d.width : d.width + (rightAnchored ? -dx : dx)
            var h = d.axis === 'x' ? d.height : d.height + (bottomAnchored ? -dy : dy)
            var next = clampSize(w, h)
            dragRef.current.live = next
            setSizeState(next)
          }
          function endResize() {
            // Unregister first, then drop the drag: the pointermove/pointerup listeners only
            // exist while a drag is active, so onResizeMove never sees a missing drag.
            document.removeEventListener('pointermove', onResizeMove)
            document.removeEventListener('pointerup', endResize)
            // save the live size (the `size` from this render's closure is stale after the moves);
            // dragRef.current is always set here: the listener only exists during the drag
            if (dragRef.current.live) saveSize(dragRef.current.live)
            dragRef.current = null
          }
          function resetSize() { setSizeState(null); saveSize(null) }
          React.useEffect(function() {
            return function() {
              // unmounted mid-drag: never leave document listeners behind
              document.removeEventListener('pointermove', onResizeMove)
              document.removeEventListener('pointerup', endResize)
            }
          }, [])
          var tp = React.useState(isTaskPlanEnabled());
          var taskPlanOn = tp[0], setTaskPlanOn = tp[1];
          var cw = React.useState(null);
          var cardWidth = cw[0], setCardWidth = cw[1];
          // Served UI strings (BR-156): the poll GET may carry the locale dicts;
          // absent/invalid ui keeps the embedded strings below.
          var su = React.useState(null);
          var servedUi = su[0], setServedUi = su[1];
          // Change marker of the last applied snapshot (lets the Host skip unchanged polls).
          var stampRef = React.useRef(null);
          // Clear feedback (C6): the DELETE is awaited; a failure keeps the panel and
          // explains why. `clearing` also stops a second DELETE while one is in flight.
          var cc = React.useState(null);
          var clearError = cc[0], setClearError = cc[1];
          var cq = React.useState(false);
          var clearing = cq[0], setClearing = cq[1];

          // Follow the Task Plan toggle from the composer card.
          React.useEffect(function() {
            function onToggle() { setTaskPlanOn(isTaskPlanEnabled()); }
            window.addEventListener(TASKPLAN_EVENT, onToggle);
            return function() { window.removeEventListener(TASKPLAN_EVENT, onToggle); };
          }, []);

          // Report this session's Task Plan preference to the Host.
          React.useEffect(function() {
            reportTaskPlanPref(sessionId, taskPlanOn);
          }, [sessionId, taskPlanOn]);

          // Measure the prompt input card so the panel always matches its
          // width, on any screen size, live (ResizeObserver + resize event).
          React.useEffect(function() {
            function measure() {
              var dock = document.querySelector('[data-composer-dock]');
              var card = dock ? dock.parentElement : null;
              if (card) {
                var w = Math.round(card.getBoundingClientRect().width);
                if (w > 0) setCardWidth(w);
              }
            }
            measure();
            var ro = null;
            var dock = document.querySelector('[data-composer-dock]');
            var card = dock ? dock.parentElement : null;
            if (card && window.ResizeObserver) {
              ro = new ResizeObserver(measure);
              ro.observe(card);
            }
            window.addEventListener('resize', measure);
            return function() {
              if (ro) ro.disconnect();
              window.removeEventListener('resize', measure);
            };
          }, []);

          // Poll the Host for this session's Task Plan (strict per-session).
          React.useEffect(function() {
            // No Task Plan, or the host chose `panel: off`: there is nothing to poll.
            if (!taskPlanOn || panelOff) return undefined;
            var stopped = false;
            var id = null;
            stampRef.current = null;
            // A new session must never render the previous session's snapshot: clear it
            // before the first poll of the new id returns (C7).
            setState(null);
            setDismissedRev(null);
            setClearError(null);
            function poll() {
              var since = stampRef.current ? '&since=' + encodeURIComponent(stampRef.current) : '';
              fetch('/plugin/enhance-prompt?session=' + encodeURIComponent(sessionId || '') + since, {
                headers: { 'Accept': 'application/json' },
              })
                .then(function(r) {
                  // An error status is NOT an empty plan: report it and keep the last state
                  // (a silent failure once froze the live panel on a stale snapshot).
                  if (r.ok === false || (r.status && r.status >= 400)) {
                    return r.text().then(function(t) {
                      console.warn('[enhance-prompt] Task Plan poll failed: HTTP ' + r.status + ' ' + String(t || '').slice(0, 300));
                      return null;
                    });
                  }
                  return r.text();
                })
                .then(function(t) {
                  if (stopped || t === null) return;
                  try {
                    var data = JSON.parse(t);
                    // Options ride on full and unchanged answers alike; read them before the cut.
                    noteHostOptions(data);
                    if (!data || data.unchanged) return;
                    // BR-156: present and valid served ui overrides the embedded strings.
                    var dict = data.ui ? data.ui[localeId()] : null;
                    if (dict) setServedUi(dict);
                    var hasContent = data.planId && (
                      (data.rows && data.rows.length) ||
                      (data.tasks && data.tasks.length) ||
                      (data.todos && data.todos.length));
                    if (hasContent) {
                      stampRef.current = data.stamp || null;
                      setState(data);
                    } else {
                      // No plan, or the model cleared its list: hide the panel.
                      stampRef.current = null;
                      setState(null);
                    }
                  } catch (e) {
                    console.warn('[enhance-prompt] Task Plan poll returned a malformed body: ' + String(t || '').slice(0, 120));
                  }
                })
                .catch(function(err) {
                  // keep the last state — but never silently, so a broken route is visible
                  console.warn('[enhance-prompt] Task Plan poll failed: ' + (err && err.message ? err.message : String(err)));
                });
            }
            function stopTimer() {
              if (id !== null) { clearInterval(id); id = null; }
            }
            function start() {
              if (document.hidden) return;
              stopTimer();
              poll();
              id = setInterval(poll, 1500);
            }
            function onVisibility() {
              if (document.hidden) stopTimer();
              else start();
            }
            start();
            document.addEventListener('visibilitychange', onVisibility);
            return function() {
              stopped = true;
              stopTimer();
              document.removeEventListener('visibilitychange', onVisibility);
            };
          }, [sessionId, taskPlanOn, panelOff]);

          function cycleLayout() {
            var idx = LAYOUTS.indexOf(layout);
            var next = LAYOUTS[(idx + 1) % LAYOUTS.length];
            saveLayout(next);
            setLayoutState(next);
          }

          if (!taskPlanOn) return null;
          if (!state || dismissedRev === state.rev) return null;
          if (state.panel === 'off') return null; // host option `panel: off`

          var planTasks = state.tasks || [];
          var liveTodos = (state.todos && state.todos.length) ? state.todos : null;

          // The Host composes the rows (live todos + plan metadata + subagent
          // sub-tasks with `depth`); the legacy merge below only runs against an
          // older Host that does not send `rows`.
          var rows;
          var hostRows = Array.isArray(state.rows);
          var isLive = hostRows
            ? (state.source === 'live' || !!liveTodos || state.rows.some(function(r) { return r.depth > 0; }))
            : !!liveTodos;
          if (hostRows) {
            rows = state.rows;
          } else if (isLive) {
            rows = liveTodos.map(function(td) {
              var ntd = norm(td.content);
              var match = null;
              for (var i = 0; i < planTasks.length; i++) {
                var np = norm(planTasks[i].content);
                if (np === ntd || (ntd && np && (np.indexOf(ntd) !== -1 || ntd.indexOf(np) !== -1))) {
                  match = planTasks[i];
                  break;
                }
              }
              return {
                id: match ? match.id : td.id,
                content: td.content,
                status: td.status,
                weight: match ? match.weight : 1,
                estimate: match ? match.estimate : null,
                dependsOn: match ? match.dependsOn : [],
                auto: /^debug:/i.test(td.content),
              };
            });
          } else {
            rows = planTasks.map(function(t) {
              return { id: t.id, content: t.content, status: 'pending', weight: t.weight || 1, estimate: t.estimate || null, dependsOn: t.dependsOn || [], auto: false };
            });
          }

          // Weighted progress + total time estimate.
          var totalW = 0, doneW = 0, doneCount = 0, inProgress = 0, totalEst = 0;
          for (var r = 0; r < rows.length; r++) {
            totalW += rows[r].weight;
            if (rows[r].estimate) totalEst += rows[r].estimate;
            if (rows[r].status === 'completed') { doneW += rows[r].weight; doneCount++; }
            else if (rows[r].status === 'in_progress') inProgress++;
          }
          var pct = totalW > 0 ? Math.round((doneW / totalW) * 100) : 0;

          var isSide = layout !== 'bottom';
          // Smart collapse: side panels default expanded; bottom follows mode.
          var expanded = expandedOverride !== null ? expandedOverride : (isSide || state.mode !== 'quick');
          var allDone = rows.length > 0 && doneCount === rows.length;
          // Theme-driven colors (follow the applied DSH theme, light/dark).
          var brand = 'var(--dsw-alias-brand-primary)';
          var accent = state.mode === 'quick'
            ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 62%, transparent)'
            : 'var(--dsw-alias-brand-primary)';
          var success = 'var(--dsw-alias-state-success-primary)';
          var warn = 'var(--dsw-alias-state-warn-primary)';
          var danger = 'var(--dsw-alias-state-error-primary)';

          function statusIcon(s) {
            if (s === 'completed') {
              return h('svg', { viewBox: '0 0 16 16', width: 16, height: 16, style: { flexShrink: 0, filter: 'drop-shadow(0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 60%, transparent))' } },
                h('circle', { cx: 8, cy: 8, r: 7, fill: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent)', stroke: 'var(--dsw-alias-state-success-primary)', strokeWidth: 1.5 }),
                h('path', { d: 'M4.8 8.2l2.2 2.2 4.2-4.6', fill: 'none', stroke: 'var(--dsw-alias-state-success-primary)', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }));
            }
            if (s === 'in_progress') {
              return h('span', {
                style: {
                  width: 16, height: 16, flexShrink: 0, borderRadius: '50%',
                  background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent)',
                  border: '1.5px solid var(--dsw-alias-state-warn-primary)',
                  boxShadow: '0 0 5px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, transparent)',
                  animation: 'enhance-pulse 1.2s ease-in-out infinite',
                  display: 'inline-block',
                },
              });
            }
            return h('span', {
              style: { width: 16, height: 16, flexShrink: 0, borderRadius: '50%', border: '1.5px solid var(--dsw-alias-state-idle-primary)', display: 'inline-block' },
            });
          }

          function clearFailedText() {
            return uiText(servedUi, 'panel.clearFailed', 'Could not clear the task list');
          }

          async function clearAll() {
            if (clearing) return;
            var ok = false;
            try {
              ok = window.confirm(uiText(servedUi, 'panel.confirmClear',
                'Delete ALL tasks in this session?\n\nThis cancels the current plan and tries to stop the agent\'s work.\nThis action cannot be undone.'));
              // Deliberate asymmetry (S-3): a confirm dialog that fails to open cancels a
              // DESTRUCTIVE action (fail closed) — never wipe the session plan by accident.
            } catch (e) { ok = false; }
            if (!ok) return;
            setClearError(null);
            setClearing(true);
            try {
              var response = await fetch('/plugin/enhance-prompt?session=' + encodeURIComponent(sessionId || ''), { method: 'DELETE' });
              if (!response.ok) {
                setClearError(clearFailedText() + ' (HTTP ' + response.status + ')');
                console.warn('[enhance-prompt] Task Plan clear failed: HTTP ' + response.status);
                return;
              }
              stampRef.current = null;
              setState(null);
            } catch (err) {
              var reason = (err && err.message) || String(err);
              setClearError(clearFailedText() + ' ' + reason);
              console.warn('[enhance-prompt] Task Plan clear failed: ' + reason);
            } finally {
              setClearing(false);
            }
          }

          function exportMd() {
            var lines = ['# Task Plan', '', '- Mode: ' + (state.mode || 'deep'), '- Session: ' + (sessionId || '?'), '- Exported: ' + new Date().toISOString(), '- Progress: ' + doneCount + '/' + rows.length + ' tasks, ' + pct + '% weighted', ''];
            for (var i = 0; i < rows.length; i++) {
              var row = rows[i];
              var box = row.status === 'completed' ? '[x]' : row.status === 'in_progress' ? '[~]' : '[ ]';
              var deps = row.dependsOn && row.dependsOn.length ? ' _(after ' + row.dependsOn.join(', ') + ')_' : '';
              var est = row.estimate ? ' `~' + row.estimate + 'm`' : '';
              var auto = row.auto ? ' _[auto-debug]_' : '';
              var who = row.agent ? ' _[' + row.agent + ']_' : '';
              var indent = new Array((row.depth || 0) + 1).join('  ');
              lines.push(indent + '- ' + box + ' **' + row.id + '** ' + row.content + deps + ' `w' + row.weight + '`' + est + auto + who);
            }
            downloadFile('task-plan.md', lines.join('\n'), 'text/markdown');
          }

          function exportJson() {
            downloadFile('task-plan.json', JSON.stringify({
              planId: state.planId,
              rev: state.rev,
              mode: state.mode,
              sessionId: sessionId,
              source: state.source,
              exportedAt: new Date().toISOString(),
              weightedProgressPct: pct,
              tasks: rows,
            }, null, 2), 'application/json');
          }

          // Which vertical / horizontal edge is free (moves) per layout; the anchor never moves.
          var anchor = layout === 'right-bottom' ? 'rb' : layout === 'right-top' ? 'rt' : layout === 'left-top' ? 'lt' : 'lb';
          var freeV = anchor === 'rb' || anchor === 'rt' ? 'left' : 'right';   // anchored right -> left edge moves
          var freeH = anchor === 'rb' || anchor === 'lb' ? 'top' : 'bottom';    // anchored bottom -> top edge moves
          function resizeHandle(label, title, mode, pos, size) {
            return h('div', {
              'aria-label': label,
              title: title,
              onPointerDown: function(ev) {
                if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                beginResize(mode, ev)
              },
              onDoubleClick: function(ev) {
                if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation()
                resetSize()
              },
              style: {
                position: 'absolute', zIndex: 1, borderRadius: 6,
                background: 'transparent',
                ...pos, ...size,
              },
              // the hint lights up on hover (rule in the panel <style>); the corner shows a grip
            }, h('div', {
              style: {
                position: 'absolute', inset: 0, borderRadius: 6, pointerEvents: 'none',
                background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent)', opacity: 0, transition: 'opacity 0.15s',
              },
              className: 'enhance-prompt-resize-hint',
            }, mode === 'corner' ? h('span', {
              style: { position: 'absolute', right: 3, bottom: 2, fontSize: 9, lineHeight: 1, color: 'var(--dsw-alias-label-secondary)', opacity: 0.9, pointerEvents: 'none' },
            }, '⌟') : null));
          }

          function iconBtn(label, title, onClick, child, color) {
            return h('button', {
              onClick: function(e) { e.stopPropagation(); onClick(e); },
              title: title,
              'aria-label': label,
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                height: 26, minWidth: 26, padding: '0 6px', borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent)',
                color: color || 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: 12, fontWeight: 700,
                fontFamily: 'monospace', lineHeight: 1, transition: 'all 0.15s', flexShrink: 0,
              },
              onMouseEnter: function(e) { e.currentTarget.style.borderColor = 'var(--dsw-alias-brand-primary)'; e.currentTarget.style.color = 'var(--dsw-alias-brand-primary)'; },
              onMouseLeave: function(e) { e.currentTarget.style.borderColor = 'var(--dsw-alias-border-l1)'; e.currentTarget.style.color = color || 'var(--dsw-alias-label-secondary)'; },
            }, child);
          }

          // ----- Panel geometry per layout -----
          var panelStyle = {
            borderRadius: 12,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-1)',
            boxShadow: '0 0 8px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent)',
            fontSize: 13,
            color: 'var(--dsw-alias-label-primary)',
            overflow: 'hidden',
          };
          if (isSide) {
            panelStyle.position = 'fixed';
            // User size (drag the corner/edges) or the default; the viewport clamp already ran.
            panelStyle.width = size ? size.width : DEFAULT_SIZE.width;
            panelStyle.maxHeight = size ? size.height : 'min(64vh, 560px)';
            panelStyle.zIndex = 2147483000;
            panelStyle.display = 'flex';
            panelStyle.flexDirection = 'column';
            panelStyle.background = 'var(--dsw-alias-bg-overlay)';
            if (layout === 'right-bottom') { panelStyle.right = 14; panelStyle.bottom = 14; }
            if (layout === 'right-top') { panelStyle.right = 14; panelStyle.top = 56; }
            if (layout === 'left-bottom') { panelStyle.left = 14; panelStyle.bottom = 14; }
            if (layout === 'left-top') { panelStyle.left = 14; panelStyle.top = 56; }
          } else {
            panelStyle.margin = '8px 0 2px';
            panelStyle.width = '100%';
          }

          var listMaxHeight = isSide ? 'calc(min(64vh, 560px) - 46px)' : 300;
          if (isSide && size) listMaxHeight = size.height - 46;

          // Status lookup per (session, task id): O(1) blocked checks even with thousands of rows.
          var statusByKey = {};
          for (var sk = 0; sk < rows.length; sk++) {
            statusByKey[(rows[sk].sessionId || '') + '|' + rows[sk].id] = rows[sk].status;
          }
          // Render a window (the DOM stays small with up to 10000 rows), centered on the active task.
          var MAX_RENDER = 400;
          var winStart = 0;
          if (rows.length > MAX_RENDER) {
            var firstActive = 0;
            for (var fa = 0; fa < rows.length; fa++) {
              if (rows[fa].status === 'in_progress') { firstActive = fa; break; }
            }
            winStart = Math.max(0, Math.min(rows.length - MAX_RENDER, firstActive - 100));
          }
          var visibleRows = rows.length > MAX_RENDER ? rows.slice(winStart, winStart + MAX_RENDER) : rows;
          var hiddenCount = rows.length - visibleRows.length;
          var statsTitle = uiText(servedUi, 'panel.statsTitle', 'Legend: completed/planned (+ in progress) · weighted progress · time estimate (minutes)');
          var toggleTitle = expanded ? uiText(servedUi, 'panel.collapse', 'Collapse task list') : uiText(servedUi, 'panel.expand', 'Expand task list');
          var liveTitle = uiText(servedUi, 'panel.liveTitle', "Statuses come from the model's actual todo_write calls");
          var planTitle = uiText(servedUi, 'panel.planTitle', 'Generated plan, not yet tracked by the model');
          var idleTitle = uiText(servedUi, 'panel.idleTitle', 'Session idle — the list comes from the last model todo_write and is not being updated right now');
          var staleTitle = uiText(servedUi, 'panel.staleTitle', 'The last turn ended with unfinished tasks. The list may be out of date; ask the agent to reconcile it with todo_write.');

          var panel = h('div', { style: panelStyle },
            // Header
            // Side layouts are a fixed 310px-wide, overflow:hidden card: a nowrap row
            // would clip the trailing controls (layout, clear, exports, close) and leave
            // no way back to the bottom layout. There the header wraps; the bottom layout
            // spans the composer card and stays on one row.
            h('div', {
              // justifyContent only moves the wrapped line: on the first row the progress bar
              // (flex: 1) fills the remaining width, so there is nothing to centre there.
              style: { display: 'flex', alignItems: 'center', flexWrap: isSide ? 'wrap' : 'nowrap', rowGap: isSide ? 6 : 0, gap: 9, justifyContent: isSide ? 'center' : 'flex-start', padding: '10px 14px', cursor: 'pointer', flexShrink: 0 },
              onClick: function() { setExpandedOverride(!expanded); },
              title: toggleTitle,
            },
              h('svg', { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'var(--dsw-alias-state-warn-primary)', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', style: { filter: 'drop-shadow(0 0 3px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, transparent))', flexShrink: 0 } },
                h('path', { d: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z', fill: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent)' })),
              h('span', { style: { fontWeight: 700, fontSize: 13, letterSpacing: 0.2, whiteSpace: 'nowrap', color: 'var(--dsw-alias-label-primary)' } }, uiText(servedUi, 'panel.title', 'Task Plan')),
              isLive
                ? state.running === false
                  ? h('span', { title: idleTitle, style: { fontSize: 11, fontWeight: 700, color: 'var(--dsw-alias-label-secondary)', fontFamily: 'monospace', flexShrink: 0 } }, uiText(servedUi, 'panel.idleLabel', 'IDLE'))
                  : h('span', { title: liveTitle, style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 700, color: 'var(--dsw-alias-state-success-primary)', fontFamily: 'monospace', flexShrink: 0 } },
                      h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: 'var(--dsw-alias-state-success-primary)', boxShadow: '0 0 4px color-mix(in srgb, var(--dsw-alias-state-success-primary) 90%, transparent)', animation: 'enhance-pulse 1.2s ease-in-out infinite', display: 'inline-block' } }),
                      'LIVE')
                : h('span', { title: planTitle, style: { fontSize: 11, fontWeight: 700, color: 'var(--dsw-alias-label-secondary)', fontFamily: 'monospace', flexShrink: 0 } }, 'PLAN'),
              // Expand/collapse — alone on the left side
              iconBtn('toggle', toggleTitle, function() { setExpandedOverride(!expanded); }, expanded ? '▾' : '▸'),
              // Weighted progress bar
              h('div', { title: statsTitle, style: { flex: 1, height: 10, borderRadius: 5, background: 'color-mix(in srgb, var(--dsw-alias-label-secondary) 18%, transparent)', overflow: 'hidden', minWidth: 40 } },
                h('div', { style: {
                  width: pct + '%', height: '100%', borderRadius: 5,
                  background: allDone
                    ? 'var(--dsw-alias-state-success-primary)'
                    : 'linear-gradient(90deg, var(--dsw-alias-brand-primary), var(--dsw-alias-state-warn-primary))',
                  boxShadow: allDone
                    ? '0 0 5px color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, transparent)'
                    : '0 0 5px color-mix(in srgb, var(--dsw-alias-brand-primary) 50%, transparent)',
                  transition: 'width 0.5s ease',
                } })),
              h('span', { title: statsTitle, style: { fontFamily: 'monospace', fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', flexShrink: 0 } },
                doneCount + '/' + rows.length + (inProgress ? '+' + inProgress : '') + ' · ' + pct + '%' + (totalEst ? ' · ~' + totalEst + 'm' : '')),
              state.stale === true
                ? h('span', {
                    title: staleTitle,
                    style: { fontSize: 10, fontWeight: 700, lineHeight: '16px', padding: '0 6px', borderRadius: 999, whiteSpace: 'nowrap', flexShrink: 0, color: 'var(--dsw-alias-state-warn-primary)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 45%, transparent)', background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)' },
                  }, uiText(servedUi, 'panel.staleChip', 'list may be out of date'))
                : null,
              state.usage && state.usage.calls
                ? h('span', {
                    title: usageTitle(state.usage, servedUi),
                    style: { fontFamily: 'monospace', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', flexShrink: 0 },
                  }, '\u26a1' + fmtTokens((state.usage.inputTokens || 0) + (state.usage.outputTokens || 0)))
                : null,
              iconBtn('layout', uiTemplate(servedUi, 'panel.layoutTitle', 'Panel position: {layout}. Click to change.', {
                layout: uiText(servedUi, 'layout.' + layout, LAYOUT_LABEL[layout]),
              }), cycleLayout, LAYOUT_GLYPH[layout], 'var(--dsw-alias-brand-primary)'),
              iconBtn('clear', uiText(servedUi, 'panel.clear', 'Clear all tasks and stop the agent (asks for confirmation)'), clearAll, '⌫', 'var(--dsw-alias-state-error-primary)'),
              iconBtn('export-md', uiText(servedUi, 'panel.exportMd', 'Export task log as Markdown'), exportMd, 'MD'),
              iconBtn('export-json', uiText(servedUi, 'panel.exportJson', 'Export task log as JSON'), exportJson, '{}'),
              iconBtn('close', uiText(servedUi, 'panel.dismiss', 'Dismiss this task plan'), function() { setDismissedRev(state.rev); }, '×'),
            ),

            clearError ? h('div', {
              role: 'alert',
              style: { padding: '6px 14px 8px', fontSize: 11, lineHeight: 1.4, color: 'var(--dsw-alias-state-error-primary)' },
            }, clearError) : null,

            // Rows
            expanded ? h('div', { style: { maxHeight: listMaxHeight, overflowY: 'auto', padding: '6px 14px 10px', borderTop: '1px solid var(--dsw-alias-border-l1)' } },
              visibleRows.map(function(row, idx) {
                var deps = row.dependsOn || [];
                var isAuto = !!row.auto;
                var depth = row.depth || 0;
                var blocked = deps.some(function(d) {
                  var st = statusByKey[(row.sessionId || '') + '|' + d];
                  return st !== undefined && st !== 'completed';
                });
                return h('div', {
                  key: row.key || (row.id + '-' + (winStart + idx)),
                  style: {
                    display: 'flex', alignItems: 'flex-start', gap: 8,
                    padding: '6px 0',
                    marginLeft: Math.min(depth, 12) * 14 + (deps.length ? 10 : 0),
                    borderLeft: deps.length ? '2px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent)' : isAuto ? '2px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)' : '2px solid transparent',
                    opacity: row.status === 'pending' && blocked ? 0.5 : 1,
                    transition: 'opacity 0.3s',
                  },
                },
                  h('span', { style: { display: 'flex', paddingTop: 1 } }, statusIcon(row.status)),
                  h('span', {
                    style: {
                      flex: 1, lineHeight: 1.5, fontSize: 13,
                      textDecoration: row.status === 'completed' ? 'line-through' : 'none',
                      color: row.status === 'completed' ? 'var(--dsw-alias-label-secondary)' : isAuto ? 'var(--dsw-alias-state-error-primary)' : row.status === 'in_progress' ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-primary)',
                    },
                  },
                    depth > 0 ? h('span', { title: uiText(servedUi, 'panel.depth', 'Sub-task depth ') + depth, style: { fontFamily: 'monospace', fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginRight: 4 } }, depth > 12 ? '↳' + depth : '↳') : null,
                    h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: isAuto ? 'var(--dsw-alias-state-error-primary)' : accent, marginRight: 6 } }, row.id),
                    row.content,
                    row.agent ? h('span', {
                      title: uiText(servedUi, 'panel.subagent', 'Subagent ') + row.agent,
                      style: { fontFamily: 'monospace', fontSize: 10, color: 'var(--dsw-alias-brand-primary)', background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent)', borderRadius: 4, padding: '1px 5px', marginLeft: 6, whiteSpace: 'nowrap' },
                    }, row.agent) : null,
                    isAuto ? h('span', {
                      title: uiText(servedUi, 'panel.autoInjected', 'Auto-injected by error detection'),
                      style: { fontFamily: 'monospace', fontSize: 10, color: 'var(--dsw-alias-state-error-primary)', background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent)', borderRadius: 4, padding: '1px 5px', marginLeft: 6, whiteSpace: 'nowrap' },
                    }, 'auto') : null),
                  deps.length ? h('span', {
                    title: uiText(servedUi, 'panel.dependsOn', 'Depends on: ') + deps.join(', '),
                    style: { fontFamily: 'monospace', fontSize: 10, color: 'var(--dsw-alias-brand-primary)', background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent)', border: '1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 25%, transparent)', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap', flexShrink: 0, marginTop: 1 },
                  }, '⇠' + deps.join(',')) : null,
                  row.estimate ? h('span', {
                    title: uiTemplate(servedUi, 'panel.estimated', 'Estimated ~{n} min', { n: row.estimate }),
                    style: { fontFamily: 'monospace', fontSize: 10, color: 'var(--dsw-alias-label-secondary)', flexShrink: 0, marginTop: 2 },
                  }, '~' + row.estimate + 'm') : null,
                  h('span', {
                    title: uiTemplate(servedUi, 'panel.effort', 'Effort weight {n}/5', { n: row.weight }),
                    style: { fontFamily: 'monospace', fontSize: 10, color: 'color-mix(in srgb, var(--dsw-alias-label-secondary) 70%, transparent)', flexShrink: 0, marginTop: 2, letterSpacing: '-1px' },
                  }, '●'.repeat(row.weight)),
                );
              }),
              hiddenCount > 0 ? h('div', { style: { fontFamily: 'monospace', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', padding: '6px 0', textAlign: 'center' } },
                uiTemplate(servedUi, 'panel.moreTasks', '… {n} more tasks (showing {from}–{to} of {total}; export for the full list)', {
                  n: hiddenCount, from: winStart + 1, to: winStart + visibleRows.length, total: rows.length,
                })) : null,
            ) : null,

            // Resize handles (side layouts only): only the free edges get one — an anchored edge
            // never moves, so a handle there would be misleading. Corner (where the two free
            // edges meet) = both axes; free vertical edge = width; free horizontal edge = height.
            isSide ? resizeHandle('resize-corner', uiText(servedUi, 'panel.resizeCorner', 'Drag to resize (double-click: default size)'), 'corner',
              anchor === 'rb' ? { left: 0, top: 0 } : anchor === 'rt' ? { left: 0, bottom: 0 } : anchor === 'lt' ? { right: 0, bottom: 0 } : { right: 0, top: 0 },
              { width: 18, height: 18, cursor: anchor === 'rb' || anchor === 'lt' ? 'nwse-resize' : 'nesw-resize' }) : null,
            isSide ? resizeHandle('resize-edge-v', uiText(servedUi, 'panel.resizeWidth', 'Drag to resize width'), freeV,
              freeV === 'left' ? { left: 0 } : { right: 0 }, { top: 0, bottom: 0, width: 6, cursor: 'ew-resize' }) : null,
            isSide ? resizeHandle('resize-edge-h', uiText(servedUi, 'panel.resizeHeight', 'Drag to resize height'), freeH,
              freeH === 'bottom' ? { bottom: 0 } : { top: 0 }, { left: 0, right: 0, height: 6, cursor: 'ns-resize' }) : null,

            h('style', null,
              '@keyframes enhance-pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.5; transform: scale(0.85); } }' +
              '[aria-label^="resize-"]:hover .enhance-prompt-resize-hint { opacity: 1; }' +
              '[data-composer-dock]{flex-wrap:wrap !important;}'),
          );

          // Floating layouts portal to body when react-dom is available
          // (fixed overlays inside the docked composer can be contained).
          if (isSide && ReactDOM && ReactDOM.createPortal) {
            return ReactDOM.createPortal(panel, document.body);
          }
          if (isSide) return panel;
          // Bottom layout: own row below the composer info row. Width = 90% of
          // the prompt input card (5% inset each side), measured live; without a
          // measurable card the wrapper spans the full dock width (100%).
          return h('div', {
            style: {
              width: cardWidth ? Math.round(cardWidth * 0.9) + 'px' : '100%',
              margin: '6px auto 2px',
              order: 99,
              display: 'flex',
            },
          }, panel);
        }

        // Compact token count: 950 -> '950', 12300 -> '12.3k'.
        function fmtTokens(n) {
          n = Number(n) || 0;
          return n >= 1000 ? (Math.round(n / 100) / 10) + 'k' : String(n);
        }
        function usageTitle(u, dict) {
          /* node:coverage ignore next 2 */ // unreachable: the usage chip is only rendered when state.usage.calls is truthy
          if (!u) return '';
          var text = uiTemplate(dict, 'usage.base', 'LLM calls by this plugin: {calls}', { calls: u.calls || 0 });
          if (u.autoCalls) text += uiTemplate(dict, 'usage.auto', ' ({n} auto plans)', { n: u.autoCalls });
          text += uiTemplate(dict, 'usage.tokens', ' · in {in} · out {out}', { in: fmtTokens(u.inputTokens), out: fmtTokens(u.outputTokens) });
          if (u.reasoningTokens) text += uiTemplate(dict, 'usage.reasoning', ' · reasoning {n}', { n: fmtTokens(u.reasoningTokens) });
          if (u.unreported) text += uiTemplate(dict, 'usage.unreported', ' · {n} call(s) without usage report', { n: u.unreported });
          return text + uiText(dict, 'usage.footer', '. Provider-reported; these calls are not counted by the session token meter.');
        }

        // Reads the semantic draft through the documented `useInput` hook. It lives in its
        // own component behind an error boundary: if the hook is unavailable or throws,
        // the button falls back to reading the editor DOM.
        function DraftBridge(bp) {
          var draft = bp.useInput(function(st) { return st.draft; });
          var chips = bp.useInput(function(st) { return st.occurrences ? st.occurrences.length : 0; });
          var phase = bp.useInput(function(st) { return st.phase; });
          React.useEffect(function() {
            bp.onInput(typeof draft === 'string' ? draft : '', chips || 0, phase || 'plain');
          }, [draft, chips, phase]);
          return null;
        }
        class DraftBoundary extends React.Component {
          constructor(bp) { super(bp); this.state = { failed: false }; }
          static getDerivedStateFromError() { return { failed: true }; }
          componentDidCatch() { if (this.props.onFail) this.props.onFail(); }
          render() { return this.state.failed ? null : this.props.children; }
        }

        // DSH keys a strict-session slot by session and remounts it on a switch
        // (dsh-client-ui-renderer, StrictSessionEntry). An enhancement started in
        // session A therefore has to outlive the component: the run, its result
        // and a result that arrived while the user was elsewhere stay keyed by
        // sessionId here, outside component state. A watcher is the mounted
        // button for that session, if any; without one the result waits in the
        // inbox for the next mount of the SAME session (never for another one).
        var enhanceRuns = Object.create(null);     // sessionId -> { controller }
        var enhanceInbox = Object.create(null);    // sessionId -> result waiting for its next mount
        var enhanceWatchers = Object.create(null); // sessionId -> [callback(result)]
        function deliverEnhanceResult(sid, result) {
          var watchers = enhanceWatchers[sid];
          if (watchers && watchers.length) {
            watchers[watchers.length - 1](result);
            return;
          }
          enhanceInbox[sid] = result;
        }

        function EnhancePromptButton(props) {
          const inputActions = props.inputActions;

          // Session ID for the web route call
          var sessionId = resolveSessionId(props);

          const [loading, setLoading] = React.useState(false);
          const [error, setError] = React.useState(null);
          // BR-147: the truncation warning is NOT the ephemeral error (5 s timer) —
          // it persists until the next enhance call clears it.
          const [warn, setWarn] = React.useState(null);
          const [hasDraft, setHasDraft] = React.useState(false);
          // Semantic draft from the documented useInput hook (null until the bridge reports).
          const [bridge, setBridge] = React.useState(null); // { draft, chips, phase }
          const [bridgeFailed, setBridgeFailed] = React.useState(false);
          const [lastUsage, setLastUsage] = React.useState(null);
          const [detailMode, setDetailMode] = React.useState('deep'); // 'quick' or 'deep'
          const [taskPlanOn, setTaskPlanOn] = React.useState(isTaskPlanEnabled());
          const abortRef = React.useRef(null);
          const consumeRef = React.useRef(null);
          // Latest semantic draft state, readable from the async handler after the request returns.
          const bridgeRef = React.useRef(null);
          // BR-154: snapshot of the pre-enhance draft (bridged mode only) for the one-shot Ctrl+Z undo.
          const undoRef = React.useRef(null);
          // BR-156: served UI strings, fetched once per mount; embedded strings stay the fallback.
          const [uiStrings, setUiStrings] = React.useState(null);

          // Watch the editor for draft changes via MutationObserver
          React.useEffect(function() {
            var editor = null;
            var observer = null;
            var retryTimer = null;

            function setup() {
              editor = findEditor();
              if (!editor) {
                retryTimer = setTimeout(setup, 500);
                return;
              }

              function check() {
                var text = (editor.textContent || '').trim();
                setHasDraft(text.length > 0);
              }

              check();
              observer = new MutationObserver(check);
              observer.observe(editor, {
                childList: true,
                subtree: true,
                characterData: true,
              });
            }

            setup();

            return function() {
              if (retryTimer) clearTimeout(retryTimer);
              if (observer) observer.disconnect();
            };
          }, []);

          // Session switches remount this strict-session slot. Do NOT abort there:
          // the request belongs to this session and its result is delivered to the
          // next mount of the same session via enhanceInbox (or to the already
          // remounted watcher). An explicit Cancel click still aborts.
          React.useEffect(function() {
            var sid = sessionId;
            function watch(result) {
              consumeRef.current(result);
              setLoading(false);
            }
            var watchers = enhanceWatchers[sid] || (enhanceWatchers[sid] = []);
            watchers.push(watch);
            var run = enhanceRuns[sid];
            // Returning while the request is still running reattaches the spinner
            // and the cancel handle to the same session-bound run.
            if (run) {
              setLoading(true);
              abortRef.current = run.controller;
            }
            return function() {
              watchers.splice(watchers.indexOf(watch), 1);
            };
          }, [sessionId]);

          // A queued result is consumed only once the useInput bridge of this
          // mount has reported, so its edit/phase checks see the real draft.
          // Without the hook (DOM fallback) we consume it immediately.
          React.useEffect(function() {
            if (!enhanceInbox[sessionId]) return;
            if (bridge === null && !bridgeFailed && typeof props.useInput === 'function') return;
            var queued = enhanceInbox[sessionId];
            delete enhanceInbox[sessionId];
            consumeRef.current(queued);
            setLoading(false);
          }, [bridge, bridgeFailed, sessionId]);

          // Clear error after 5 seconds
          React.useEffect(function() {
            if (error) {
              var timer = setTimeout(function() { setError(null); }, 5000);
              return function() { clearTimeout(timer); };
            }
          }, [error]);

          // BR-156: one GET ?ui=1 per mount; a failed/non-2xx/unparsable/absent-ui
          // response leaves the embedded strings in place.
          React.useEffect(function() {
            var stopped = false;
            fetch('/plugin/enhance-prompt?session=' + encodeURIComponent(sessionId || '') + '&ui=1', { headers: { 'Accept': 'application/json' } })
              .then(function(r) { return r.text(); })
              .then(function(t) {
                if (stopped) return;
                try {
                  var data = JSON.parse(t);
                  var dict = data && data.ui ? data.ui[localeId()] : null;
                  if (dict && typeof dict['spark.tooltip'] === 'string') setUiStrings(dict);
                } catch (e) { /* embedded fallback */ }
              })
              .catch(function() { /* embedded fallback */ });
            return function() { stopped = true; };
          }, [sessionId]);

          bridgeRef.current = bridge;
          var bridged = !bridgeFailed && bridge !== null;
          var draftPresent = bridged ? bridge.draft.trim().length > 0 : hasDraft;
          // The editor is read-only while a message is being sent: do not rewrite it then.
          var canEnhance = draftPresent && !loading && (!bridged || bridge.phase === 'plain');

          // Apply a settled result with the LATEST draft state of this mount (the
          // same checks the old in-handler path did, moved here so a result that
          // survived a session switch is judged against the input the user sees now).
          consumeRef.current = function(result) {
            if (result.usage) setLastUsage(result.usage);
            if (!result.ok) {
              setError(result.message);
              if (inputActions && inputActions.notify) inputActions.notify('error', result.message);
              return;
            }
            var latest = bridgeRef.current;
            if (!bridgeFailed && latest) {
              if (latest.phase !== 'plain') {
                setError(uiText(uiStrings, 'error.draftBlocked', 'The draft was sent or blocked during the enhancement; result discarded.'));
                return;
              }
              if (latest.draft.trim() !== result.draft) {
                var okReplace = true;
                try {
                  okReplace = window.confirm(uiText(uiStrings, 'confirm.replace', 'You edited the draft while the enhancement was running. Replace it with the enhanced text?'));
                  // S-3: non-destructive replace (the pre-enhance snapshot is one Ctrl+Z away),
                  // so a failed dialog proceeds instead of wedging the flow.
                } catch (e) { okReplace = true; }
                if (!okReplace) return;
              }
            }
            if (inputActions && inputActions.setDraft) {
              if (bridged) undoRef.current = result.draft; // BR-154: snapshot before applying
              inputActions.setDraft(result.enhanced);
            }
            if (result.truncated) {
              setWarn(uiText(uiStrings, 'warn.truncated', 'The model response was cut by maxOutputTokens: review the end of the prompt.'));
            }
          };

          // BR-154: one-shot Ctrl+Z (Cmd+Z on mac) restores the pre-enhance draft via
          // setDraft. Registered only in bridged mode — without setDraft there is no way
          // to write the editor. A new successful enhance replaces the snapshot.
          React.useEffect(function() {
            if (!bridged) return undefined;
            /* node:coverage ignore next */ // unreachable: bridged comes from the documented slot API, which provides inputActions.setDraft together with useInput
            if (!inputActions || !inputActions.setDraft) return undefined;
            // Only fields outside the composer keep their native Ctrl+Z (C5): a focused
            // input/textarea/contenteditable that is not the composer editor is not ours.
            function ownsUndo(ev) {
              var el = (ev && ev.target) || document.activeElement;
              if (!el) return true;
              var editable = el.closest('input, textarea, [contenteditable="true"], [role="textbox"]');
              if (!editable) return true;
              return !!editable.closest('[data-lexical-editor="true"], [class*="composer"]');
            }
            function onUndoKey(e) {
              if (!ownsUndo(e)) return;
              if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z') && undoRef.current !== null) {
                var snapshot = undoRef.current;
                undoRef.current = null;
                e.preventDefault();
                inputActions.setDraft(snapshot);
              }
            }
            document.addEventListener('keydown', onUndoKey);
            return function() { document.removeEventListener('keydown', onUndoKey); };
          }, [bridged]);

          async function handleEnhance() {
            if (!canEnhance) return;

            var draft = bridged ? bridge.draft.trim() : readDraftFromDOM();
            if (!draft) return;
            // setDraft replaces the document with plain text: reference chips (@file, sessions) become text.
            if (bridged && bridge.chips > 0) {
              var okChips = true;
              try {
                okChips = window.confirm(uiTemplate(uiStrings, 'confirm.chips', 'Your draft has {n} reference(s) (@). Enhancing turns them into plain text. Continue?', { n: bridge.chips }));
                // S-3: applying the enhancement is non-destructive (the original text is in
                // this message and undoable), so a failed dialog proceeds instead of wedging the flow.
              } catch (e) { okChips = true; }
              if (!okChips) return;
            }

            setLoading(true);
            setError(null);
            setWarn(null);

            var controller = new AbortController();
            abortRef.current = controller;
            enhanceRuns[sessionId] = { controller: controller };

            try {
              // Call the Host web route via fetch
              var response = await fetch('/plugin/enhance-prompt', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  text: draft,
                  sessionId: sessionId,
                  detailLevel: detailMode,
                  taskPlan: taskPlanOn,
                }),
                signal: controller.signal,
              });

              if (controller.signal.aborted) return;

              // Resilient JSON parsing: read text first, then parse
              var responseText = await response.text();
              var data;
              try {
                data = JSON.parse(responseText);
              } catch (parseErr) {
                deliverEnhanceResult(sessionId, {
                  ok: false,
                  message: uiTemplate(uiStrings, 'error.invalidResponse', 'Server returned invalid response (HTTP {status}): {body}', { status: response.status, body: responseText.substring(0, 200) }),
                });
                return;
              }

              if (response.ok && data.enhanced) {
                deliverEnhanceResult(sessionId, {
                  ok: true,
                  enhanced: data.enhanced,
                  draft: draft,
                  truncated: data.truncated,
                  usage: data.usage || null,
                });
              } else {
                deliverEnhanceResult(sessionId, {
                  ok: false,
                  message: data.error || ('HTTP ' + response.status),
                  usage: data.usage || null,
                });
              }
            } catch (err) {
              if (!controller.signal.aborted) {
                deliverEnhanceResult(sessionId, { ok: false, message: (err && err.message) || String(err) });
              }
            } finally {
              if (!controller.signal.aborted) {
                setLoading(false);
              }
              var run = enhanceRuns[sessionId];
              if (run && run.controller === controller) delete enhanceRuns[sessionId];
              // A late finally from an aborted request must not drop the newer request's
              // controller (C1): only clear the slot while it is still ours.
              if (abortRef.current === controller) abortRef.current = null;
            }
          }

          function handleClick() {
            if (loading) {
              if (abortRef.current) {
                abortRef.current.abort();
                delete enhanceRuns[sessionId];
                setLoading(false);
              }
              return;
            }
            handleEnhance();
          }

          // Sparkle/wand icon SVG — theme warn color with glow
          var icon = loading
            ? h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: 'var(--dsw-alias-state-warn-primary)',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: {
                  animation: 'enhance-spin 1s linear infinite',
                  filter: 'drop-shadow(0 0 4px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 80%, transparent))',
                },
              },
                h('path', { d: 'M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83' }),
              )
            : h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: 'var(--dsw-alias-state-warn-primary)',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: {
                  filter: 'drop-shadow(0 0 4px color-mix(in srgb, var(--dsw-alias-state-warn-primary) 60%, transparent))',
                },
              },
                h('path', { d: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z', fill: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 30%, transparent)' }),
                h('path', { d: 'M19 3l0.5 1.5L21 5l-1.5 0.5L19 7l-0.5-1.5L17 5l1.5-0.5L19 3z', fill: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 20%, transparent)' }),
                h('path', { d: 'M5 17l0.5 1.5L7 19l-1.5 0.5L5 21l-0.5-1.5L3 19l1.5-0.5L5 17z', fill: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 20%, transparent)' }),
              );

          // BR-156: the served 'spark.tooltip' replaces the Deep/Quick base of the
          // tooltip; the loading title and the usage/call suffixes stay composed here.
          var tooltipBase = detailMode === 'deep'
            ? uiText(uiStrings, 'spark.tooltip', 'Enhance prompt (Deep: full context grounding)')
            : uiText(uiStrings, 'spark.tooltipQuick', 'Enhance prompt (Quick: fast expansion)');

          // Theme-driven neon card (follows the applied DSH theme)
          var neonColor = detailMode === 'deep'
            ? 'var(--dsw-alias-brand-primary)'
            : 'color-mix(in srgb, var(--dsw-alias-brand-primary) 62%, transparent)';
          var neonGlow = detailMode === 'deep'
            ? '0 0 6px color-mix(in srgb, var(--dsw-alias-brand-primary) 50%, transparent), 0 0 12px color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent), inset 0 0 6px color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent)'
            : '0 0 6px color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, transparent), 0 0 12px color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent), inset 0 0 6px color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent)';

          return h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              position: 'relative',
              padding: '3px 5px',
              borderRadius: 8,
              border: '1px solid ' + neonColor,
              background: 'color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, transparent)',
              boxShadow: neonGlow,
              transition: 'box-shadow 0.3s, border-color 0.3s',
            },
          },
            typeof props.useInput === 'function' && !bridgeFailed
              ? h(DraftBoundary, { onFail: function() { setBridgeFailed(true); } },
                  h(DraftBridge, {
                    useInput: props.useInput,
                    onInput: function(d, c, ph) { setBridge(function(prev) {
                      return prev && prev.draft === d && prev.chips === c && prev.phase === ph ? prev : { draft: d, chips: c, phase: ph };
                    }); },
                  }))
              : null,

            (error || warn) ? h('div', {
              style: {
                position: 'absolute',
                bottom: '100%',
                right: 0,
                marginBottom: 8,
                padding: '4px 10px',
                borderRadius: 6,
                fontSize: 11,
                whiteSpace: 'nowrap',
                background: 'color-mix(in srgb, var(--dsw-alias-bg-overlay) 95%, transparent)',
                color: 'var(--dsw-alias-state-error-primary)',
                border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent)',
                boxShadow: '0 0 8px color-mix(in srgb, var(--dsw-alias-state-error-primary) 30%, transparent)',
                zIndex: 10,
                pointerEvents: 'none',
              },
            }, error || warn) : null,

            // Detail level toggle: D (deep) / Q (quick)
            h('button', {
              onClick: function() {
                setDetailMode(detailMode === 'deep' ? 'quick' : 'deep');
              },
              title: detailMode === 'deep'
                ? uiText(uiStrings, 'detail.deep', 'Mode: Deep (full context grounding). Click to switch to Quick.')
                : uiText(uiStrings, 'detail.quick', 'Mode: Quick (fast, no context). Click to switch to Deep.'),
              'aria-label': uiText(uiStrings, 'detail.aria', 'Toggle enhancement detail level'),
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 20,
                height: 20,
                borderRadius: 5,
                border: '1px solid ' + neonColor,
                background: 'color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent)',
                color: neonColor,
                cursor: 'pointer',
                fontSize: 10,
                fontWeight: 700,
                fontFamily: 'monospace',
                padding: 0,
                lineHeight: 1,
                transition: 'all 0.2s',
                boxShadow: '0 0 4px color-mix(in srgb, var(--dsw-alias-brand-primary) 40%, transparent)',
              },
            }, detailMode === 'deep' ? 'D' : 'Q'),

            // Enhance button
            h('button', {
              onClick: handleClick,
              disabled: !canEnhance && !loading,
              title: (loading
                ? uiText(uiStrings, 'button.cancel', 'Cancel enhancement')
                : tooltipBase) +
                (lastUsage ? uiTemplate(uiStrings, 'button.lastCall', ' — last call: in {in} / out {out} tokens', { in: fmtTokens(lastUsage.inputTokens), out: fmtTokens(lastUsage.outputTokens) }) : '') +
                (!loading ? uiText(uiStrings, 'button.extraCall', ' — uses one extra model call') : ''),
              'aria-label': loading ? uiText(uiStrings, 'button.cancel', 'Cancel enhancement') : uiText(uiStrings, 'button.label', 'Enhance prompt'),
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 24,
                height: 24,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-state-warn-primary)',
                cursor: canEnhance || loading ? 'pointer' : 'default',
                opacity: canEnhance || loading ? 1 : 0.4,
                transition: 'opacity 0.15s, transform 0.15s',
                padding: 0,
              },
              onMouseEnter: function(e) {
                if (canEnhance || loading) {
                  e.currentTarget.style.background = 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent)';
                  e.currentTarget.style.transform = 'scale(1.1)';
                }
              },
              onMouseLeave: function(e) {
                e.currentTarget.style.background = 'transparent';
                e.currentTarget.style.transform = 'scale(1)';
              },
            }, icon),

            // Task Plan toggle: ON (green) / OFF (gray)
            h('button', {
              onClick: function() {
                var next = !taskPlanOn;
                setTaskPlanOn(next);
                setTaskPlanEnabled(next);
                reportTaskPlanPref(sessionId, next);
              },
              title: taskPlanOn
                ? uiText(uiStrings, 'button.taskPlanOn', 'Task Plan: ON — enhancements create/update a live task list; substantial prompts may also get a small background plan (extra tokens). Click to disable.')
                : uiText(uiStrings, 'button.taskPlanOff', 'Task Plan: OFF — enhancements only rewrite the prompt. Click to enable.'),
              'aria-label': uiText(uiStrings, 'taskPlan.aria', 'Toggle Task Plan'),
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 20,
                height: 20,
                borderRadius: 5,
                border: '1px solid ' + (taskPlanOn ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-idle-primary)'),
                background: taskPlanOn
                  ? 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent)'
                  : 'color-mix(in srgb, var(--dsw-alias-state-idle-primary) 12%, transparent)',
                color: taskPlanOn ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
                cursor: 'pointer',
                padding: 0,
                transition: 'all 0.2s',
                boxShadow: taskPlanOn ? '0 0 4px color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, transparent)' : 'none',
              },
            },
              // Task/checklist glyph
              h('svg', {
                viewBox: '0 0 12 12',
                width: 12,
                height: 12,
                fill: 'none',
                stroke: taskPlanOn ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
                strokeWidth: 1.2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              },
                h('rect', { x: 0.6, y: 0.6, width: 3.2, height: 3.2, rx: 0.7 }),
                h('path', { d: 'M5.6 2.2h5.8' }),
                h('rect', { x: 0.6, y: 4.4, width: 3.2, height: 3.2, rx: 0.7 }),
                h('path', { d: 'M5.6 6h5.8' }),
                h('rect', { x: 0.6, y: 8.2, width: 3.2, height: 3.2, rx: 0.7 }),
                h('path', { d: 'M5.6 9.8h5.8' }),
                taskPlanOn ? h('path', { d: 'M1.3 2.3l0.8 0.8 1.5-1.6' }) : null,
              ),
            ),

            h('style', null,
              '@keyframes enhance-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }'
            ),
          );
        }

        var dispose = ctx.slots.inject('conversation.input.right', function() {
          return ctx.slots.register({
            name: 'conversation.input.right',
            id: 'enhance-prompt',
            order: 5,
            label: 'Enhance prompt',
            inject: function(sessionId) { return { sessionId: sessionId }; },
          }, EnhancePromptButton);
        });

        var disposeDock = ctx.slots.inject('conversation.composer.dock', function() {
          return ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'enhance-prompt-task-panel',
            order: 30,
            label: 'Task Plan panel',
            inject: function(sessionId) { return { sessionId: sessionId }; },
          }, TaskPanel);
        });

        // The card shadow follows the Task Plan toggle for as long as the plugin is alive.
        syncTodoCardShadow();
        window.addEventListener(TASKPLAN_EVENT, syncTodoCardShadow);

        return function() {
          window.removeEventListener(TASKPLAN_EVENT, syncTodoCardShadow);
          todoViewOn = false;
          if (typeof disposeTodoView === 'function') disposeTodoView();
          disposeTodoView = null;
          if (typeof dispose === 'function') dispose();
          if (typeof disposeDock === 'function') disposeDock();
        };
      },
    };
  },
});
