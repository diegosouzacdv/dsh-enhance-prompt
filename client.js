window.__ModuleLoader__.load({
  id: '@diegosouzacdv/dsh-enhance-prompt',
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
