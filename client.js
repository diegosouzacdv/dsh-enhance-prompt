window.__ModuleLoader__.load({
  id: '@local/enhance-prompt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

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
        function EnhancePromptButton(props) {
          const inputActions = props.inputActions;

          // Session ID for the web route call
          var sessionId = props.sessionId
            || (props.session && props.session.id)
            || null;

          // Fallback: extract sessionId from the URL path
          if (!sessionId) {
            var urlMatch = window.location.pathname.match(/session\/([^/?#]+)/);
            if (urlMatch) sessionId = urlMatch[1];
          }

          const [loading, setLoading] = React.useState(false);
          const [error, setError] = React.useState(null);
          const [hasDraft, setHasDraft] = React.useState(false);
          const [detailMode, setDetailMode] = React.useState('deep'); // 'quick' or 'deep'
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

          // Sparkle/wand icon SVG
          var icon = loading
            ? h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
                style: { animation: 'enhance-spin 1s linear infinite' },
              },
                h('path', { d: 'M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83' }),
              )
            : h('svg', {
                viewBox: '0 0 24 24',
                width: 16,
                height: 16,
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 2,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              },
                h('path', { d: 'M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3z' }),
                h('path', { d: 'M19 3l0.5 1.5L21 5l-1.5 0.5L19 7l-0.5-1.5L17 5l1.5-0.5L19 3z' }),
                h('path', { d: 'M5 17l0.5 1.5L7 19l-1.5 0.5L5 21l-0.5-1.5L3 19l1.5-0.5L5 17z' }),
              );

          return h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 2,
              position: 'relative',
            },
          },
            error ? h('div', {
              style: {
                position: 'absolute',
                bottom: '100%',
                right: 0,
                marginBottom: 6,
                padding: '4px 8px',
                borderRadius: 4,
                fontSize: 12,
                whiteSpace: 'nowrap',
                background: 'var(--dsw-alias-danger-bg, #3d1f1f)',
                color: 'var(--dsw-alias-danger-fg, #f87171)',
                border: '1px solid var(--dsw-alias-danger-border, #7f1d1d)',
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
                ? 'Modo: Profundo (contexto completo). Clique para modo Rápido.'
                : 'Modo: Rápido (sem contexto). Clique para modo Profundo.',
              'aria-label': 'Toggle enhancement detail level',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 20,
                height: 20,
                borderRadius: 4,
                border: '1px solid ' + (detailMode === 'deep'
                  ? 'var(--dsw-alias-accent-fg, #60a5fa)'
                  : 'var(--dsw-alias-border, #444)'),
                background: detailMode === 'deep'
                  ? 'var(--dsw-alias-accent-bg, rgba(96,165,250,0.15))'
                  : 'transparent',
                color: detailMode === 'deep'
                  ? 'var(--dsw-alias-accent-fg, #60a5fa)'
                  : 'var(--dsw-alias-fg-muted, #888)',
                cursor: 'pointer',
                fontSize: 10,
                fontWeight: 700,
                fontFamily: 'monospace',
                padding: 0,
                lineHeight: 1,
                transition: 'all 0.15s',
              },
            }, detailMode === 'deep' ? 'D' : 'Q'),

            h('button', {
              onClick: handleClick,
              disabled: !canEnhance && !loading,
              title: loading ? 'Cancel enhancement' : 'Enhance prompt with additional context',
              'aria-label': loading ? 'Cancel enhancement' : 'Enhance prompt with additional context',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 28,
                height: 28,
                borderRadius: 6,
                border: 'none',
                background: 'transparent',
                color: loading
                  ? 'var(--dsw-alias-accent-fg, #60a5fa)'
                  : canEnhance
                    ? 'var(--dsw-alias-fg, #e5e5e5)'
                    : 'var(--dsw-alias-fg-muted, #666)',
                cursor: canEnhance || loading ? 'pointer' : 'default',
                opacity: canEnhance || loading ? 1 : 0.5,
                transition: 'opacity 0.15s, color 0.15s',
                padding: 0,
              },
              onMouseEnter: function(e) {
                if (canEnhance || loading) {
                  e.currentTarget.style.background = 'var(--dsw-alias-hover-bg, rgba(255,255,255,0.08))';
                }
              },
              onMouseLeave: function(e) {
                e.currentTarget.style.background = 'transparent';
              },
            }, icon),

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

        return dispose;
      },
    };
  },
});
