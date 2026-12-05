/**
 * Observe a completed model exit after the new camera has rendered and the
 * fleet's update interval plus dissolve has elapsed, without waiting for a
 * passing visibility or height. A wall-clock delay before a frame is not enough
 * when software rendering has not consumed the camera change yet.
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function observeTrackedExit({
  scene,
  trackedId,
  trackedEntity,
  trackedModel,
  getTrackedModel,
  getTrackedEntity,
  getTrackedId,
  getCameraHeight,
  exitHeight,
  settleMs,
  read,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const deadline = now() + 5000;
  let removePre, removePost, removeError, timer;
  let preFrame = null;
  let firstCompletedFrame = null;
  let observeAt = null;
  try {
    return await new Promise((resolve) => {
      let finished = false;
      const finish = (result) => {
        if (!finished) {
          finished = true;
          resolve(result);
        }
      };
      const valid = () => {
        try {
          if (now() > deadline)
            return 'tracked exit observation exceeded its 5000 ms deadline';
          if (
            getTrackedEntity() !== trackedEntity ||
            getTrackedId() !== trackedId
          )
            return 'tracked exit fixture identity changed';
          if (!trackedModel || getTrackedModel() !== trackedModel)
            return 'tracked exit model identity changed';
          if (!(getCameraHeight() > exitHeight))
            return 'tracked exit camera left the exit regime';
          return null;
        } catch {
          return 'tracked exit fixture validation failed';
        }
      };
      removePre = scene.preUpdate.addEventListener(() => {
        if (finished) return;
        const error = valid();
        if (error) {
          finish({ error });
          return;
        }
        if (preFrame == null) preFrame = scene.frameState.frameNumber;
      });
      removePost = scene.postRender.addEventListener(() => {
        if (finished || preFrame == null) return;
        const error = valid();
        if (error) {
          finish({ error });
          return;
        }
        const frame = scene.frameState.frameNumber;
        if (frame === preFrame) {
          finish({
            error: 'tracked exit observation has no new rendered frame',
          });
          return;
        }
        if (firstCompletedFrame == null) {
          firstCompletedFrame = frame;
          observeAt = now() + settleMs;
        }
        if (frame === firstCompletedFrame || now() < observeAt) {
          scene.requestRender();
          return;
        }
        try {
          const snapshot = read();
          finish(
            snapshot
              ? { ...snapshot, observationFrame: frame }
              : { error: 'tracked exit snapshot missing' },
          );
        } catch {
          finish({ error: 'tracked exit snapshot failed' });
        }
      });
      removeError = scene.renderError.addEventListener(() =>
        finish({ error: 'tracked exit render failed' }),
      );
      timer = setTimer(
        () =>
          finish({
            error: 'tracked exit update did not complete within 5000 ms',
          }),
        5000,
      );
      scene.requestRender();
    });
  } finally {
    clearTimer(timer);
    removePre?.();
    removePost?.();
    removeError?.();
  }
}
