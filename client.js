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
      apply(ctx) {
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
          var tp = React.useState(isTaskPlanEnabled());
          var taskPlanOn = tp[0], setTaskPlanOn = tp[1];
          var cw = React.useState(null);
          var cardWidth = cw[0], setCardWidth = cw[1];

          // Follow the Task Plan toggle from the composer card.
          React.useEffect(function() {
            function onToggle() { setTaskPlanOn(isTaskPlanEnabled()); }
            window.addEventListener(TASKPLAN_EVENT, onToggle);
            return function() { window.removeEventListener(TASKPLAN_EVENT, onToggle); };
          }, []);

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
            var stopped = false;
            function poll() {
              fetch('/plugin/enhance-prompt?session=' + encodeURIComponent(sessionId || ''), {
                headers: { 'Accept': 'application/json' },
              })
                .then(function(r) { return r.text(); })
                .then(function(t) {
                  if (stopped) return;
                  try {
                    var data = JSON.parse(t);
                    if (data && data.planId && ((data.tasks && data.tasks.length) || (data.todos && data.todos.length))) {
                      setState(data);
                    }
                  } catch (e) { /* ignore malformed */ }
                })
                .catch(function() { /* keep last state */ });
            }
            poll();
            var id = setInterval(poll, 1500);
            return function() { stopped = true; clearInterval(id); };
          }, [sessionId]);

          function cycleLayout() {
            var idx = LAYOUTS.indexOf(layout);
            var next = LAYOUTS[(idx + 1) % LAYOUTS.length];
            saveLayout(next);
            setLayoutState(next);
          }

          if (!taskPlanOn) return null;
          if (!state || dismissedRev === state.rev) return null;

          var planTasks = state.tasks || [];
          var liveTodos = (state.todos && state.todos.length) ? state.todos : null;
          var isLive = !!liveTodos;

          // Merge live todos with plan metadata (weights + dependencies).
          var rows;
          if (isLive) {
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
          var accent = state.mode === 'quick' ? '#a78bfa' : '#60a5fa';

          function statusIcon(s) {
            if (s === 'completed') {
              return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, style: { flexShrink: 0, filter: 'drop-shadow(0 0 3px rgba(74,222,128,0.6))' } },
                h('circle', { cx: 8, cy: 8, r: 7, fill: 'rgba(74,222,128,0.18)', stroke: '#4ade80', strokeWidth: 1.5 }),
                h('path', { d: 'M4.8 8.2l2.2 2.2 4.2-4.6', fill: 'none', stroke: '#4ade80', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }));
            }
            if (s === 'in_progress') {
              return h('span', {
                style: {
                  width: 14, height: 14, flexShrink: 0, borderRadius: '50%',
                  background: 'rgba(250,204,21,0.35)', border: '1.5px solid #facc15',
                  boxShadow: '0 0 5px rgba(250,204,21,0.7)',
                  animation: 'enhance-pulse 1.2s ease-in-out infinite',
                  display: 'inline-block',
                },
              });
            }
            return h('span', {
              style: { width: 14, height: 14, flexShrink: 0, borderRadius: '50%', border: '1.5px solid #64748b', display: 'inline-block' },
            });
          }

          function clearAll() {
            fetch('/plugin/enhance-prompt?session=' + encodeURIComponent(sessionId || ''), { method: 'DELETE' })
              .catch(function() { /* ignore */ });
            setState(null);
          }

          function exportMd() {
            var lines = ['# Task Plan', '', '- Mode: ' + (state.mode || 'deep'), '- Session: ' + (sessionId || '?'), '- Exported: ' + new Date().toISOString(), '- Progress: ' + doneCount + '/' + rows.length + ' tasks, ' + pct + '% weighted', ''];
            for (var i = 0; i < rows.length; i++) {
              var row = rows[i];
              var box = row.status === 'completed' ? '[x]' : row.status === 'in_progress' ? '[~]' : '[ ]';
              var deps = row.dependsOn && row.dependsOn.length ? ' _(after ' + row.dependsOn.join(', ') + ')_' : '';
              var est = row.estimate ? ' `~' + row.estimate + 'm`' : '';
              var auto = row.auto ? ' _[auto-debug]_' : '';
              lines.push('- ' + box + ' **' + row.id + '** ' + row.content + deps + ' `w' + row.weight + '`' + est + auto);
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

          function iconBtn(label, title, onClick, child, color) {
            return h('button', {
              onClick: function(e) { e.stopPropagation(); onClick(e); },
              title: title,
              'aria-label': label,
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                height: 20, minWidth: 20, padding: '0 4px', borderRadius: 5,
                border: '1px solid rgba(148,163,184,0.3)', background: 'rgba(148,163,184,0.07)',
                color: color || '#94a3b8', cursor: 'pointer', fontSize: 10, fontWeight: 700,
                fontFamily: 'monospace', lineHeight: 1, transition: 'all 0.15s', flexShrink: 0,
              },
              onMouseEnter: function(e) { e.currentTarget.style.borderColor = accent; e.currentTarget.style.color = accent; },
              onMouseLeave: function(e) { e.currentTarget.style.borderColor = 'rgba(148,163,184,0.3)'; e.currentTarget.style.color = color || '#94a3b8'; },
            }, child);
          }

          // ----- Panel geometry per layout -----
          var panelStyle = {
            borderRadius: 10,
            border: '1px solid ' + accent,
            background: 'rgba(15,15,25,0.94)',
            boxShadow: '0 0 8px ' + (state.mode === 'quick' ? 'rgba(167,139,250,0.3)' : 'rgba(96,165,250,0.3)'),
            fontSize: 12,
            color: '#e2e8f0',
            overflow: 'hidden',
          };
          if (isSide) {
            panelStyle.position = 'fixed';
            panelStyle.width = 280;
            panelStyle.maxHeight = 'min(62vh, 520px)';
            panelStyle.zIndex = 2147483000;
            panelStyle.display = 'flex';
            panelStyle.flexDirection = 'column';
            if (layout === 'right-bottom') { panelStyle.right = 14; panelStyle.bottom = 14; }
            if (layout === 'right-top') { panelStyle.right = 14; panelStyle.top = 56; }
            if (layout === 'left-bottom') { panelStyle.left = 14; panelStyle.bottom = 14; }
            if (layout === 'left-top') { panelStyle.left = 14; panelStyle.top = 56; }
          } else {
            panelStyle.margin = '6px 0 2px';
            panelStyle.width = '100%';
          }

          var listMaxHeight = isSide ? 'calc(min(62vh, 520px) - 36px)' : 220;

          var panel = h('div', { style: panelStyle },
            // Header
            h('div', {
              style: { display: 'flex', alignItems: 'center', gap: 7, padding: '7px 10px', cursor: 'pointer', flexShrink: 0 },
              onClick: function() { setExpandedOverride(!expanded); },
            },
              h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', stroke: '#facc15', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', style: { filter: 'drop-shadow(0 0 3px rgba(250,204,21,0.6))', flexShrink: 0 } },
                h('path', { d: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z', fill: 'rgba(250,204,21,0.3)' })),
              h('span', { style: { fontWeight: 700, fontSize: 11, letterSpacing: 0.2, whiteSpace: 'nowrap' } }, 'Task Plan'),
              isLive
                ? h('span', { style: { display: 'flex', alignItems: 'center', gap: 3, fontSize: 9, fontWeight: 700, color: '#4ade80', fontFamily: 'monospace', flexShrink: 0 } },
                    h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: '#4ade80', boxShadow: '0 0 4px rgba(74,222,128,0.9)', animation: 'enhance-pulse 1.2s ease-in-out infinite', display: 'inline-block' } }),
                    'LIVE')
                : h('span', { style: { fontSize: 9, fontWeight: 700, color: '#64748b', fontFamily: 'monospace', flexShrink: 0 } }, 'PLAN'),
              // Expand/collapse — alone on the left side
              iconBtn('toggle', expanded ? 'Collapse task list' : 'Expand task list', function() { setExpandedOverride(!expanded); }, expanded ? '▾' : '▸'),
              // Weighted progress bar
              h('div', { style: { flex: 1, height: 7, borderRadius: 4, background: 'rgba(148,163,184,0.15)', overflow: 'hidden', minWidth: 40 } },
                h('div', { style: {
                  width: pct + '%', height: '100%', borderRadius: 4,
                  background: allDone ? 'linear-gradient(90deg,#4ade80,#22c55e)' : 'linear-gradient(90deg,' + accent + ',#facc15)',
                  boxShadow: allDone ? '0 0 5px rgba(74,222,128,0.7)' : '0 0 5px rgba(250,204,21,0.5)',
                  transition: 'width 0.5s ease',
                } })),
              h('span', { style: { fontFamily: 'monospace', fontSize: 10, color: '#94a3b8', whiteSpace: 'nowrap', flexShrink: 0 } },
                doneCount + '/' + rows.length + (inProgress ? '+' + inProgress : '') + ' · ' + pct + '%' + (totalEst ? ' · ~' + totalEst + 'm' : '')),
              iconBtn('layout', 'Panel position: ' + LAYOUT_LABEL[layout] + '. Click to change.', cycleLayout, LAYOUT_GLYPH[layout], accent),
              iconBtn('clear', 'Clear all tasks (cancel this development)', clearAll, '⌫', '#f87171'),
              iconBtn('export-md', 'Export task log as Markdown', exportMd, 'MD'),
              iconBtn('export-json', 'Export task log as JSON', exportJson, '{}'),
              iconBtn('close', 'Dismiss this task plan', function() { setDismissedRev(state.rev); }, '×'),
            ),

            // Rows
            expanded ? h('div', { style: { maxHeight: listMaxHeight, overflowY: 'auto', padding: '4px 10px 8px', borderTop: '1px solid rgba(148,163,184,0.1)' } },
              rows.map(function(row, idx) {
                var deps = row.dependsOn || [];
                var isAuto = !!row.auto;
                var blocked = deps.some(function(d) {
                  for (var i = 0; i < rows.length; i++) {
                    if (rows[i].id === d && rows[i].status !== 'completed') return true;
                  }
                  return false;
                });
                return h('div', {
                  key: row.id + '-' + idx,
                  style: {
                    display: 'flex', alignItems: 'flex-start', gap: 7,
                    padding: '4px 0',
                    marginLeft: deps.length ? 8 : 0,
                    borderLeft: deps.length ? '2px solid rgba(96,165,250,0.3)' : isAuto ? '2px solid rgba(251,146,60,0.5)' : '2px solid transparent',
                    opacity: row.status === 'pending' && blocked ? 0.5 : 1,
                    transition: 'opacity 0.3s',
                  },
                },
                  h('span', { style: { display: 'flex', paddingTop: 2 } }, statusIcon(row.status)),
                  h('span', {
                    style: {
                      flex: 1, lineHeight: 1.5, fontSize: 12,
                      textDecoration: row.status === 'completed' ? 'line-through' : 'none',
                      color: row.status === 'completed' ? '#64748b' : isAuto ? '#fdba74' : row.status === 'in_progress' ? '#fde68a' : '#e2e8f0',
                    },
                  },
                    h('span', { style: { fontFamily: 'monospace', fontSize: 9, color: isAuto ? '#fb923c' : accent, marginRight: 5 } }, row.id),
                    row.content,
                    isAuto ? h('span', {
                      title: 'Auto-injected by error detection',
                      style: { fontFamily: 'monospace', fontSize: 8, color: '#fb923c', background: 'rgba(251,146,60,0.12)', border: '1px solid rgba(251,146,60,0.3)', borderRadius: 3, padding: '0 3px', marginLeft: 5, whiteSpace: 'nowrap' },
                    }, 'auto') : null),
                  deps.length ? h('span', {
                    title: 'Depends on: ' + deps.join(', '),
                    style: { fontFamily: 'monospace', fontSize: 8, color: '#7dd3fc', background: 'rgba(125,211,252,0.1)', border: '1px solid rgba(125,211,252,0.2)', borderRadius: 3, padding: '0 3px', whiteSpace: 'nowrap', flexShrink: 0, marginTop: 1 },
                  }, '⇠' + deps.join(',')) : null,
                  row.estimate ? h('span', {
                    title: 'Estimated ~' + row.estimate + ' min',
                    style: { fontFamily: 'monospace', fontSize: 8, color: '#94a3b8', flexShrink: 0, marginTop: 2 },
                  }, '~' + row.estimate + 'm') : null,
                  h('span', {
                    title: 'Effort weight ' + row.weight + '/5',
                    style: { fontFamily: 'monospace', fontSize: 8, color: '#475569', flexShrink: 0, marginTop: 2, letterSpacing: '-1px' },
                  }, '●'.repeat(row.weight)),
                );
              })) : null,

            h('style', null,
              '@keyframes enhance-pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.5; transform: scale(0.85); } }' +
              '[data-composer-dock]{flex-wrap:wrap !important;}'),
          );

          // Floating layouts portal to body when react-dom is available
          // (fixed overlays inside the docked composer can be contained).
          if (isSide && ReactDOM && ReactDOM.createPortal) {
            return ReactDOM.createPortal(panel, document.body);
          }
          if (isSide) return panel;
          // Bottom layout: own row below the composer info row, width measured
          // live from the prompt input card (follows any screen size).
          return h('div', {
            style: {
              width: cardWidth ? cardWidth + 'px' : '100%',
              margin: '6px auto 2px',
              order: 99,
              display: 'flex',
            },
          }, panel);
        }

        function EnhancePromptButton(props) {
          const inputActions = props.inputActions;

          // Session ID for the web route call
          var sessionId = resolveSessionId(props);

          const [loading, setLoading] = React.useState(false);
          const [error, setError] = React.useState(null);
          const [hasDraft, setHasDraft] = React.useState(false);
          const [detailMode, setDetailMode] = React.useState('deep'); // 'quick' or 'deep'
          const [taskPlanOn, setTaskPlanOn] = React.useState(isTaskPlanEnabled());
          const abortRef = React.useRef(null);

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

          // Clean up on unmount
          React.useEffect(function() {
            return function() {
              if (abortRef.current) {
                abortRef.current.abort();
              }
            };
          }, []);

          // Clear error after 5 seconds
          React.useEffect(function() {
            if (error) {
              var timer = setTimeout(function() { setError(null); }, 5000);
              return function() { clearTimeout(timer); };
            }
          }, [error]);

          var canEnhance = hasDraft && !loading;

          async function handleEnhance() {
            if (!canEnhance) return;

            var draft = readDraftFromDOM();
            if (!draft) return;

            setLoading(true);
            setError(null);

            var controller = new AbortController();
            abortRef.current = controller;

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
                var errMsg = 'Server returned invalid response (HTTP ' + response.status + '): ' + responseText.substring(0, 200);
                setError(errMsg);
                if (inputActions && inputActions.notify) {
                  inputActions.notify('error', errMsg);
                }
                return;
              }

              if (response.ok && data.enhanced) {
                // Replace the draft with the enhanced text
                if (inputActions && inputActions.setDraft) {
                  inputActions.setDraft(data.enhanced);
                }
              } else {
                var errMsg = data.error || ('HTTP ' + response.status);
                setError(errMsg);
                if (inputActions && inputActions.notify) {
                  inputActions.notify('error', errMsg);
                }
              }
            } catch (err) {
              if (!controller.signal.aborted) {
                var errMsg2 = (err && err.message) || String(err);
                setError(errMsg2);
                if (inputActions && inputActions.notify) {
                  inputActions.notify('error', errMsg2);
                }
              }
            } finally {
              if (!controller.signal.aborted) {
                setLoading(false);
              }
              abortRef.current = null;
            }
          }

          function handleClick() {
            if (loading) {
              if (abortRef.current) {
                abortRef.current.abort();
                setLoading(false);
              }
              return;
            }
            handleEnhance();
          }

          // Sparkle/wand icon SVG — yellow with glow
          var icon = loading
            ? h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: '#facc15',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: {
                  animation: 'enhance-spin 1s linear infinite',
                  filter: 'drop-shadow(0 0 4px rgba(250,204,21,0.8))',
                },
              },
                h('path', { d: 'M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83' }),
              )
            : h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: '#facc15',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: {
                  filter: 'drop-shadow(0 0 4px rgba(250,204,21,0.6))',
                },
              },
                h('path', { d: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z', fill: 'rgba(250,204,21,0.3)' }),
                h('path', { d: 'M19 3l0.5 1.5L21 5l-1.5 0.5L19 7l-0.5-1.5L17 5l1.5-0.5L19 3z', fill: 'rgba(250,204,21,0.2)' }),
                h('path', { d: 'M5 17l0.5 1.5L7 19l-1.5 0.5L5 21l-0.5-1.5L3 19l1.5-0.5L5 17z', fill: 'rgba(250,204,21,0.2)' }),
              );

          // Neon glow color based on mode
          var neonColor = detailMode === 'deep' ? '#60a5fa' : '#a78bfa';
          var neonGlow = detailMode === 'deep'
            ? '0 0 6px rgba(96,165,250,0.5), 0 0 12px rgba(96,165,250,0.2), inset 0 0 6px rgba(96,165,250,0.1)'
            : '0 0 6px rgba(167,139,250,0.5), 0 0 12px rgba(167,139,250,0.2), inset 0 0 6px rgba(167,139,250,0.1)';

          return h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              position: 'relative',
              padding: '3px 5px',
              borderRadius: 8,
              border: '1px solid ' + neonColor,
              background: 'rgba(15,15,25,0.85)',
              boxShadow: neonGlow,
              transition: 'box-shadow 0.3s, border-color 0.3s',
            },
          },
            error ? h('div', {
              style: {
                position: 'absolute',
                bottom: '100%',
                right: 0,
                marginBottom: 8,
                padding: '4px 10px',
                borderRadius: 6,
                fontSize: 11,
                whiteSpace: 'nowrap',
                background: 'rgba(30,10,10,0.95)',
                color: '#f87171',
                border: '1px solid rgba(248,113,113,0.4)',
                boxShadow: '0 0 8px rgba(248,113,113,0.3)',
                zIndex: 10,
                pointerEvents: 'none',
              },
            }, error) : null,

            // Detail level toggle: D (deep) / Q (quick)
            h('button', {
              onClick: function() {
                setDetailMode(detailMode === 'deep' ? 'quick' : 'deep');
              },
              title: detailMode === 'deep'
                ? 'Mode: Deep (full context grounding). Click to switch to Quick.'
                : 'Mode: Quick (fast, no context). Click to switch to Deep.',
              'aria-label': 'Toggle enhancement detail level',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 20,
                height: 20,
                borderRadius: 5,
                border: '1px solid ' + (detailMode === 'deep' ? '#60a5fa' : '#a78bfa'),
                background: detailMode === 'deep'
                  ? 'rgba(96,165,250,0.15)'
                  : 'rgba(167,139,250,0.15)',
                color: detailMode === 'deep' ? '#60a5fa' : '#a78bfa',
                cursor: 'pointer',
                fontSize: 10,
                fontWeight: 700,
                fontFamily: 'monospace',
                padding: 0,
                lineHeight: 1,
                transition: 'all 0.2s',
                boxShadow: detailMode === 'deep'
                  ? '0 0 4px rgba(96,165,250,0.4)'
                  : '0 0 4px rgba(167,139,250,0.4)',
              },
            }, detailMode === 'deep' ? 'D' : 'Q'),

            // Enhance button
            h('button', {
              onClick: handleClick,
              disabled: !canEnhance && !loading,
              title: loading
                ? 'Cancel enhancement'
                : detailMode === 'deep'
                  ? 'Enhance prompt (Deep: full context grounding)'
                  : 'Enhance prompt (Quick: fast expansion)',
              'aria-label': loading ? 'Cancel enhancement' : 'Enhance prompt',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 24,
                height: 24,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: '#facc15',
                cursor: canEnhance || loading ? 'pointer' : 'default',
                opacity: canEnhance || loading ? 1 : 0.4,
                transition: 'opacity 0.15s, transform 0.15s',
                padding: 0,
              },
              onMouseEnter: function(e) {
                if (canEnhance || loading) {
                  e.currentTarget.style.background = 'rgba(250,204,21,0.1)';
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
              },
              title: taskPlanOn
                ? 'Task Plan: ON — enhancements create/update a live task list. Click to disable.'
                : 'Task Plan: OFF — enhancements only rewrite the prompt. Click to enable.',
              'aria-label': 'Toggle Task Plan',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 20,
                height: 20,
                borderRadius: 5,
                border: '1px solid ' + (taskPlanOn ? '#4ade80' : '#475569'),
                background: taskPlanOn ? 'rgba(74,222,128,0.12)' : 'rgba(71,85,105,0.12)',
                color: taskPlanOn ? '#4ade80' : '#64748b',
                cursor: 'pointer',
                padding: 0,
                transition: 'all 0.2s',
                boxShadow: taskPlanOn ? '0 0 4px rgba(74,222,128,0.4)' : 'none',
              },
            },
              // Task/checklist glyph
              h('svg', {
                viewBox: '0 0 12 12',
                width: 12,
                height: 12,
                fill: 'none',
                stroke: taskPlanOn ? '#4ade80' : '#64748b',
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

        return function() {
          if (typeof dispose === 'function') dispose();
          if (typeof disposeDock === 'function') disposeDock();
        };
      },
    };
  },
});
