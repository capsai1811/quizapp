// Plain helpers for solving a problem: which ones can be solved, which comes next, and the symbol keys.
import { insertBracket } from '@codemirror/autocomplete';

/** A problem with tests can be solved here; one without cannot be sent until faculty add tests. */
export const canSolve = (item) => Boolean(item.codeCheck) && !item.auto && item.status !== 'solved' && item.status !== 'waiting';

/** The next problem to solve after `item`: one in the same topic first, then any other. */
export function nextUp(items, item) {
  const rest = items.filter((other) => other.id !== item.id && canSolve(other));
  return rest.find((other) => other.topicId === item.topicId) ?? rest[0] ?? null;
}

/** The three rows of big keys shown over a phone's keyboard: the symbols beginners type most. */
export const KEYS = [['Tab', '(', ')', ':', '"', '=', '[', ']'], [',', '.', '+', '-', '*', '%', '<', '>'], ['{', '}', "'", '#', '_', '/', '!', '\\']];

/** What tapping a key does: brackets and quotes close themselves (or step over a closing one), Tab is 4 spaces. */
export function keyPress(state, key) {
  const text = key === 'Tab' ? '    ' : key;
  return insertBracket(state, text) ?? state.update({ ...state.replaceSelection(text), scrollIntoView: true, userEvent: 'input.type' });
}
