// The student's Python editor: line numbers, colours, indent kept on Enter, brackets closed, Tab indents.
// Paste, drop, copying out and the right-click menu are off, and a big jump of text (a paste by some other
// way) is refused. Only a speed bump: the server judges the code whatever happens here.
import { indentWithTab } from '@codemirror/commands';
import { python } from '@codemirror/lang-python';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';
import { basicSetup, EditorView } from 'codemirror';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { keyPress } from './solve.js';

const BIG = 40; // more characters at once than any keyboard gives

const colours = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.operatorKeyword, t.bool, t.null], color: 'var(--cd-kw, #c792ea)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--cd-str, #a5e075)' },
  { tag: t.comment, color: 'var(--cd-com, #7d78a8)', fontStyle: 'italic' },
  { tag: [t.number], color: 'var(--cd-num, #f78c6c)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.standard(t.variableName)], color: 'var(--cd-fn, #82aaff)' },
  { tag: [t.className, t.definition(t.variableName)], color: '#ffcb6b' },
]);

const look = EditorView.theme({
  // Colours and height come from CSS variables, so the phone's focus mode can change them.
  '&': { backgroundColor: 'var(--cd-bg, #1e1b2e)', color: 'var(--cd-ink, #e8e4ff)', borderRadius: '12px', fontSize: 'var(--cd-size, 14px)', minHeight: 'var(--cd-min, 260px)', maxHeight: 'var(--cd-max, 60vh)', height: 'var(--cd-h, auto)' },
  '&.cm-focused': { outline: '2px solid var(--acc, #6c5ce7)', outlineOffset: '2px' },
  '.cm-scroller': { fontFamily: 'var(--fm, ui-monospace, Consolas, monospace)', lineHeight: '1.6', minHeight: 'var(--cd-min, 260px)' },
  '.cm-content': { caretColor: '#fff', padding: '10px 0' },
  '.cm-gutters': { backgroundColor: 'var(--cd-bg, #1e1b2e)', color: 'var(--cd-gut, #6d6894)', border: 'none', borderRadius: '12px 0 0 12px' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,.05)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(255,255,255,.05)', color: '#cfc9f5' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#fff' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: '#4a4470 !important' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(130,170,255,.25)', outline: 'none' },
  '.cm-tooltip': { backgroundColor: '#2b2745', color: '#e8e4ff', border: '1px solid #4a4470' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: '#6c5ce7', color: '#fff' },
}, { dark: true });

/**
 * `onBlocked(kind)` is told of each paste ('paste') or copy ('copy') that was stopped, `onFocus(yes)` when
 * the editor gains or loses focus. The ref's `type(key)` types one of the phone's symbol keys.
 */
export default forwardRef(function CodeEditor({ value, onChange, onBlocked, onFocus, disabled = false, label }, ref) {
  const host = useRef(null);
  const view = useRef(null);
  const told = useRef({ onChange, onBlocked, onFocus });
  told.current = { onChange, onBlocked, onFocus };
  const lock = useRef(new Compartment());

  useEffect(() => {
    const stop = (kind) => (event) => {
      event.preventDefault();
      if (kind) told.current.onBlocked(kind);
      return true;
    };
    // Inside a shadow root CodeMirror styles itself with constructed style sheets, which the site's
    // Content Security Policy allows; in the page itself it would need an inline <style>, which it blocks.
    const shadow = host.current.shadowRoot ?? host.current.attachShadow({ mode: 'open' });
    const editor = new EditorView({
      root: shadow,
      parent: shadow,
      state: EditorState.create({
        doc: value,
        extensions: [
          basicSetup,
          python(),
          syntaxHighlighting(colours),
          indentUnit.of('    '),
          EditorState.tabSize.of(4),
          keymap.of([indentWithTab]),
          EditorView.lineWrapping, // a long line wraps, so a phone never scrolls sideways
          look,
          EditorView.contentAttributes.of({ 'aria-label': label, autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', translate: 'no' }),
          EditorView.domEventHandlers({ paste: stop('paste'), drop: stop('paste'), copy: stop('copy'), cut: stop('copy'), dragstart: stop(null), contextmenu: stop(null) }),
          // A keyboard on a phone or an extension can still insert a block of text: refuse it.
          EditorState.transactionFilter.of((tr) => {
            if (!tr.docChanged || !tr.isUserEvent('input') || tr.isUserEvent('input.complete')) return tr;
            let big = false;
            tr.changes.iterChanges((_a, _b, _c, _d, text) => { big ||= text.length > BIG; });
            if (!big) return tr;
            queueMicrotask(() => told.current.onBlocked('paste'));
            return [];
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) told.current.onChange(update.state.doc.toString());
            if (update.focusChanged) told.current.onFocus?.(update.view.hasFocus);
          }),
          lock.current.of(EditorView.editable.of(!disabled)),
        ],
      }),
    });
    view.current = editor;
    return () => editor.destroy();
    // Made once; later values come in through the effects below.
  }, []);

  // A value changed from outside (Reset code) replaces the text.
  useEffect(() => {
    const editor = view.current;
    if (editor && editor.state.doc.toString() !== value) editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  }, [value]);

  useEffect(() => {
    view.current?.dispatch({ effects: lock.current.reconfigure(EditorView.editable.of(!disabled)) });
  }, [disabled]);

  useImperativeHandle(ref, () => ({
    type(key) {
      const editor = view.current;
      if (!editor?.state.facet(EditorView.editable)) return;
      editor.dispatch(keyPress(editor.state, key));
      editor.focus();
    },
    blur() {
      view.current?.contentDOM.blur();
    },
  }), []);

  return <div ref={host} className="cd-cm" />;
});
