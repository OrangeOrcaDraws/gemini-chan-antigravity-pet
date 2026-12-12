export const workPoseMs = 5000;
export const minPoseDwellMs = workPoseMs;
export const workToIdleHoldMs = 2200;
export const workLeaseMs = 90_000;
const terminalWorkLeaseMs = 180_000;

const immediatePoses = new Set(['error', 'done', 'proud', 'spin', 'wave', 'reset_hype']);
// The work clips return to their resting pose after five seconds.
const workPools = {
  thinking: ['thinking', 'brainstorm', 'notes', 'holo_panels'],
  coding: ['coding', 'holo_desk', 'holo_panels', 'thinking'],
  wrench: ['wrench', 'holo_panels', 'coding', 'notes'],
  reading: ['reading', 'notes', 'thinking', 'holo_panels'],
  searching: ['searching', 'reading', 'notes', 'holo_panels'],
  holo_desk: ['holo_desk'],
  holo_panels: ['holo_panels']
};

export const isWorkPhase = id => Object.hasOwn(workPools, id);

export function toolWorkPhase(tool) {
  if (/write|edit|patch|^(?:replace_file_content|multi_replace_file_content|create_file|delete_files?)$/.test(tool)) return 'coding';
  if (/^(?:exec|run_|command_|shell|terminal|send_command_input$)/.test(tool)) return 'wrench';
  if (/^(?:view_file$|read_|list_|view_code_item$|lookup_skills$|get_skill_resources$|quick_outline$|open_(?:url|page))|browse|webfetch/.test(tool)) return 'reading';
  if (/search|grep|find|glob|query|^call_mcp_tool$/.test(tool)) return 'searching';
  return 'thinking';
}

export function hookWorkPhase(hook) {
  const storedPhase = hook?.resumeState ?? hook?.state;
  if (storedPhase === 'running') return 'wrench';
  // Older hooks could store Crunching as work for the rest of the turn.
  if (storedPhase === 'sweat') return toolWorkPhase(hook.tool ?? hook.errorTool ?? '');
  return isWorkPhase(storedPhase) ? storedPhase : null;
}

export function leasedWork(hook, now) {
  const phase = hookWorkPhase(hook);
  // Older state files may predate turn tracking.
  if (hook?.event !== 'Stop' && hook?.turnId !== null && phase &&
      now - hook.updatedAt < (phase === 'wrench' ? terminalWorkLeaseMs : workLeaseMs)) return phase;
  return null;
}

export function isWorkRecovering(hook, now) {
  return hook?.recoveryUntil > now && !(hook.errorUntil > now);
}

export function createPoseScheduler() {
  let pose = 'idle';
  let phase;
  let shownAt = -Infinity;
  let rotateAt;
  let idleAt;

  function show(next, now) {
    if (pose !== next) shownAt = now;
    pose = next;
    return pose;
  }

  function enter(next, now) {
    phase = next;
    rotateAt = now + workPoseMs;
    shownAt = now;
    return show(next, now);
  }

  return (next, now, {
    work = isWorkPhase(next) ? next : null, immediate = false, recovering = false, covered = false
  } = {}) => {
    if (covered) {
      // Start a fresh work cycle when the foreground clip clears.
      phase = idleAt = undefined;
      return next;
    }
    if (immediate || (!work && immediatePoses.has(next))) {
      phase = idleAt = undefined;
      return show(next, now);
    }
    if (!work) {
      if (phase) {
        idleAt ??= now;
        if (now - idleAt < workToIdleHoldMs || now - shownAt < minPoseDwellMs) return pose;
        phase = idleAt = undefined;
      }
      return show(next, now);
    }
    idleAt = undefined;
    if (recovering) {
      phase = undefined;
      return show('sweat', now);
    }
    if (!phase) return enter(work, now);
    if (work !== phase) return now - shownAt >= minPoseDwellMs ? enter(work, now) : pose;
    if (now >= rotateAt && now - shownAt >= minPoseDwellMs) {
      const pool = workPools[phase];
      rotateAt = now + workPoseMs;
      return show(pool[(pool.indexOf(pose) + 1) % pool.length], now);
    }
    return pose;
  };
}
