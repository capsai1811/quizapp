// Faculty: a problem's test cases for the auto-check. Students see only those marked as examples.
import { Plus, X } from 'lucide-react';

const MAX = 20;
export const EMPTY_TEST = { input: '', output: '', example: false };
/** Rows left wholly empty are not sent. */
export const filledTests = (tests) => tests.filter((test) => test.input.trim() || test.output.trim());

export function TestCases({ tests, onChange, disabled = false }) {
  const set = (at, part) => onChange(tests.map((test, i) => (i === at ? { ...test, ...part } : test)));
  return (
    <fieldset className="tm-box cd-tests" disabled={disabled}>
      <legend>Test cases <small>for the auto-check (Python)</small></legend>
      {tests.map((test, i) => (
        <div key={i} className="cd-test">
          <label className="field">Input {i + 1}<textarea className="area neu-in" rows={1} value={test.input} onChange={(e) => set(i, { input: e.target.value })} maxLength={2000} /></label>
          <label className="field">Output {i + 1}<textarea className="area neu-in" rows={1} value={test.output} onChange={(e) => set(i, { output: e.target.value })} maxLength={2000} /></label>
          <label className="check cd-example"><input type="checkbox" checked={Boolean(test.example)} onChange={(e) => set(i, { example: e.target.checked })} />Example</label>
          <button type="button" className="icon-btn" onClick={() => onChange(tests.filter((_, at) => at !== i))} aria-label={`Remove test case ${i + 1}`}><X /></button>
        </div>
      ))}
      {tests.length < MAX && (
        <button type="button" className="btn btn-soft btn-sm self-start" onClick={() => onChange([...tests, EMPTY_TEST])}><Plus aria-hidden="true" />Add a test case</button>
      )}
      <small className="ex-note">For programs that read input and print. Only the last line(s) printed are compared. Tick Example to show a test to students; the others stay hidden. With none, the Input and Output example in a problem you wrote is used.</small>
    </fieldset>
  );
}
