import test from 'node:test';
import assert from 'node:assert/strict';
import { observeTrackedExit } from './trackExitObservation.mjs';

function fixture() {
  let time = 0;
  let reads = 0;
  let requests = 0;
  const listeners = {
    preUpdate: new Set(),
    postRender: new Set(),
    renderError: new Set(),
  };
  const timers = new Map();
  const entity = {};
  const model = {};
  const state = {
    id: 'aaa097',
    entity,
    model,
    cameraHeight: 9000,
    snapshot: { h: 441.5, models: { rendering: 0 } },
  };
  const scene = {
    frameState: { frameNumber: 0 },
    requestRender() {
      requests++;
    },
  };
  for (const [event, handlers] of Object.entries(listeners))
    scene[event] = {
      addEventListener(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };
  const observation = observeTrackedExit({
    scene,
    trackedId: 'aaa097',
    trackedEntity: entity,
    trackedModel: model,
    getTrackedEntity: () => state.entity,
    getTrackedModel: () => state.model,
    getTrackedId: () => state.id,
    getCameraHeight: () => {
      if (state.invalid) throw new Error('invalid camera');
      return state.cameraHeight;
    },
    exitHeight: 3600,
    settleMs: 260,
    read: () => {
      reads++;
      if (state.readError) throw new Error('read failed');
      return state.snapshot;
    },
    now: () => time,
    setTimer(callback, delay) {
      const handle = {};
      timers.set(handle, { callback, at: time + delay });
      return handle;
    },
    clearTimer(handle) {
      timers.delete(handle);
    },
  });
  const emit = (event) => {
    for (const handler of [...listeners[event]]) handler();
  };
  return {
    observation,
    state,
    frame(at, number, complete = true) {
      time = at;
      scene.frameState.frameNumber = number;
      emit('preUpdate');
      if (complete) scene.frameState.frameNumber++;
      emit('postRender');
    },
    expire(at) {
      time = at;
      for (const timer of [...timers.values()])
        if (timer.at <= at) timer.callback();
    },
    renderError: () => emit('renderError'),
    get reads() {
      return reads;
    },
    get requests() {
      return requests;
    },
    assertReleased() {
      assert.equal(timers.size, 0);
      for (const handlers of Object.values(listeners))
        assert.equal(handlers.size, 0);
    },
  };
}

test('settles from the first completed new-camera frame, not the earlier wall-clock delay', async () => {
  const f = fixture();
  f.frame(2000, 1);
  f.frame(2259, 2);
  assert.equal(f.reads, 0);
  assert.ok(f.requests >= 3, 'pending observation requests more frames');
  f.frame(2260, 3);
  assert.deepEqual(await f.observation, {
    h: 441.5,
    models: { rendering: 0 },
    observationFrame: 4,
  });
  assert.equal(f.reads, 1);
  f.assertReleased();
});

test('reads an incorrect visual once after settling instead of waiting for it to pass', async () => {
  const f = fixture();
  f.state.snapshot = { h: -26.8, models: { rendering: 1 } };
  f.frame(0, 1);
  f.frame(260, 2);
  assert.equal((await f.observation).models.rendering, 1);
  assert.equal(f.reads, 1);
  f.assertReleased();
});

for (const [name, change, error] of [
  ['subject changes', { id: 'aaa098' }, 'fixture identity changed'],
  ['entity changes', { entity: {} }, 'fixture identity changed'],
  ['model changes', { model: {} }, 'model identity changed'],
  ['model disappears', { model: null }, 'model identity changed'],
  ['camera leaves', { cameraHeight: 3500 }, 'camera left the exit regime'],
  ['validation throws', { invalid: true }, 'fixture validation failed'],
]) {
  test(`${name} during settling fails without taking a snapshot`, async () => {
    const f = fixture();
    f.frame(0, 1);
    Object.assign(f.state, change);
    f.frame(260, 2);
    assert.match((await f.observation).error, new RegExp(error));
    assert.equal(f.reads, 0);
    f.assertReleased();
  });
}

test('a render error fails and releases the observer', async () => {
  const f = fixture();
  f.renderError();
  assert.match((await f.observation).error, /render failed/);
  f.assertReleased();
});

test('an unchanged frame is rejected rather than read as the exit', async () => {
  const f = fixture();
  f.frame(0, 1, false);
  assert.match((await f.observation).error, /no new rendered frame/);
  f.assertReleased();
});

test('the same completed frame cannot satisfy the post-dissolve observation', async () => {
  const f = fixture();
  f.frame(0, 1);
  f.frame(260, 1);
  assert.equal(f.reads, 0);
  f.frame(261, 2);
  assert.equal((await f.observation).observationFrame, 3);
  f.assertReleased();
});

for (const [name, change, error] of [
  ['missing snapshot', { snapshot: null }, 'snapshot missing'],
  ['throwing snapshot', { readError: true }, 'snapshot failed'],
]) {
  test(`${name} fails rather than passing an empty observation`, async () => {
    const f = fixture();
    Object.assign(f.state, change);
    f.frame(0, 1);
    f.frame(260, 2);
    assert.match((await f.observation).error, new RegExp(error));
    f.assertReleased();
  });
}

test('a stalled renderer still fails at the original five-second deadline', async () => {
  const f = fixture();
  f.expire(5000);
  assert.match((await f.observation).error, /within 5000 ms/);
  assert.equal(f.reads, 0);
  f.assertReleased();
});

test('a frame after the original deadline fails without reading a result', async () => {
  const f = fixture();
  f.frame(5001, 1);
  assert.match((await f.observation).error, /exceeded its 5000 ms deadline/);
  assert.equal(f.reads, 0);
  f.assertReleased();
});
