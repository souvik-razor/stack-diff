import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateControl } from '../../src/core/shared-state';

describe('validateControl', () => {
  it('splits a valid request into sets, unsets, action and request id', () => {
    const control = validateControl({
      baseRef: 'origin/main',
      scope: 'stack',
      gutter: null,
      action: 'refresh',
      requestId: 'r1',
    });
    assert.deepEqual(control, {
      set: { baseRef: 'origin/main', scope: 'stack' },
      unset: ['gutter'],
      action: 'refresh',
      requestId: 'r1',
      errors: [],
    });
  });

  it('leaves action and request id undefined when absent', () => {
    const control = validateControl({ paused: true });
    assert.equal(control.action, undefined);
    assert.equal(control.requestId, undefined);
  });

  for (const [what, raw] of [
    ['an unknown scope', { scope: 'all' }],
    ['a non-boolean flag', { paused: 'yes' }],
    ['an unknown key', { evil: 1 }],
    ['an unknown action', { action: 'rm' }],
    ['an array', []],
    ['a non-object', 'x'],
  ] as const) {
    it(`rejects ${what}`, () => {
      assert.equal(validateControl(raw).errors.length, 1);
    });
  }
});
