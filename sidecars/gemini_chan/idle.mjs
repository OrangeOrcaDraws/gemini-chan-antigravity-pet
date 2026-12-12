import { evaluateRoutine, pickRoutineAmbient, resolveSleepEdgeClip } from '../../scripts/routine.mjs';

export const oneShotMs = 5500;
// Covers a cold asset load, a full five-second clip and the receipt round trip.
export const clipTimeoutMs = 12_000;
export const hookClipStates = ['wave', 'spin', 'done', 'proud'];

export function createClipPlayback() {
  let active;
  let sequence = 0;
  function finish(token, now) {
    if (!active || token !== active.token) return false;
    const { complete } = active;
    active = undefined;
    complete?.(now);
    return true;
  }

  return {
    get active() { return active; },
    finish,
    cancel(now) { return finish(active?.token, now); },
    expire(now) {
      if (active && now >= active.deadline) finish(active.token, now);
    },
    resolve(candidate, now, { interrupt = false, ready = true } = {}) {
      if (active && (interrupt || now >= active.deadline)) {
        const sameClip = active.key === candidate?.key;
        finish(active.token, now);
        if (sameClip) return;
      }
      if (!active && candidate && ready) {
        active = { ...candidate, token: ++sequence, deadline: now + clipTimeoutMs };
      }
      return active;
    }
  };
}
export const quietPeriod = random => 6_000 + random() * 5_000;
const napAfterMs = 5 * 60_000;
const playsOnce = action => Boolean(action?.video || action?.oneShot);

export function createIdleCycle(actions, random = Math.random) {
  let vibes = actions.filter(action => action.idleAmbient);
  let lastActivity;
  let nextVibe;
  let vibeUntil = 0;
  let vibe;
  let sequence = 0;
  let previousVibe;

  function idleState(now, activityAt, ambientChatter, {
    routine = evaluateRoutine(new Date(now)), quotaTier
  } = {}) {
    if (now - activityAt >= napAfterMs) return 'sleeping';
    if (!ambientChatter || !vibes.length) return 'idle';

    if (lastActivity !== activityAt) {
      lastActivity = activityAt;
      nextVibe = activityAt + quietPeriod(random);
      vibeUntil = 0;
    }
    if (now >= nextVibe) {
      vibe = pickRoutineAmbient(vibes, { routine, quotaTier, lastActionId: previousVibe }, random);
      if (!vibe) {
        nextVibe = now + quietPeriod(random);
        return 'idle';
      }
      previousVibe = vibe.id;
      sequence++;
      vibeUntil = now + (vibe.video ? clipTimeoutMs : vibe.oneShot ? oneShotMs : 8_000 + random() * 4_000);
      nextVibe = vibeUntil + quietPeriod(random);
    }
    return now < vibeUntil ? vibe.id : 'idle';
  }

  idleState.setActions = actions => {
    vibes = actions.filter(action => action.idleAmbient);
    if (vibe) {
      vibe = vibes.find(action => action.id === vibe.id);
      if (!vibe) vibeUntil = 0;
    }
  };
  idleState.clipKey = id => vibe?.id === id && playsOnce(vibe) ? sequence : undefined;
  idleState.isVideo = id => Boolean(vibe?.video && vibe.id === id);
  idleState.finish = (id, now, key = sequence) => {
    if (key !== undefined && key === idleState.clipKey(id)) {
      vibeUntil = now;
      nextVibe = now + quietPeriod(random);
    }
  };
  return idleState;
}

// Track base poses independently of one-shots so a transition is offered only once.
export function createSleepEdges() {
  let previous;
  return (state, { eligible = true, ...context }) => {
    const clip = eligible && previous !== undefined ? resolveSleepEdgeClip(previous, state, context) : null;
    previous = eligible ? state : undefined;
    return clip;
  };
}

// Hook one-shots have stable event IDs. An ended receipt cannot consume a newer event.
export function createHookOneShots() {
  const finished = new Map();
  const offered = new Map();
  return {
    resolve(hook, now) {
      for (const [token, until] of finished) if (until <= now) finished.delete(token);
      for (const [token, until] of offered) if (until <= now) offered.delete(token);
      if (!hookClipStates.includes(hook?.state) || !(hook.until > now)) return null;
      const token = hook.eventId ?? hook.state + ':' + hook.updatedAt;
      if (finished.has(token)) return { state: 'idle' };
      offered.set(token, hook.until);
      return { state: hook.state, token };
    },
    finish(token) {
      if (offered.has(token)) {
        finished.set(token, offered.get(token));
        offered.delete(token);
      }
    }
  };
}
