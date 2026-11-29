// Channel-Locked Auditory Stream Assignment + Transient Chiptune Drum Ducking.

import { selectBest } from './flow';
import { DRUM_MS, DrumHit, NoteShape, Role, VNote } from './types';

export interface SchedItem {
  start: number; // seconds
  end: number;   // seconds
  midi: number;
  vel: number;   // 0..127 (mapped to 1..15 nibble by encode.ts)
  role: Role;
  shape?: NoteShape;
}

const ROLE_PRIORITY: Record<Role, number> = {
  melody: 1000,
  bass: 320,
  counter: 95,
  inner: 45,
  arp: 38,
  drum: 60,
};

function nibbleToMidiVel(nibble: number): number {
  return Math.max(1, Math.min(127, Math.round((Math.max(1, Math.min(15, nibble)) / 15) * 127)));
}

export function drumMidiVel(drumId: number, rawVel: number): number {
  // Frequency-equalized drum loudness for passive buzzers (Kick full 15; Snare/Hat tamed near 2.4 kHz peak)
  const base = [15, 10, 8, 13, 9, 10][drumId] ?? 10;
  const scale = 0.85 + 0.18 * Math.max(0, Math.min(1, rawVel));
  return nibbleToMidiVel(Math.round(base * scale));
}

export function selectBestItems(
  items: SchedItem[],
  K: number,
): { kept: SchedItem[]; dropped: Record<Role, number> } {
  const dropped: Record<Role, number> = { melody: 0, bass: 0, counter: 0, inner: 0, arp: 0, drum: 0 };
  const valid = items
    .filter((it) => Math.round(it.end * 1000) > Math.round(it.start * 1000))
    .sort(
      (a, b) =>
        Math.round(a.start * 1000) - Math.round(b.start * 1000) ||
        ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role] ||
        b.midi - a.midi,
    );

  // Use exact Arkin-Silverberg min-cost flow solver for mathematically optimal global polyphony selection!
  const intervals = valid.map((it) => ({
    start: Math.round(it.start * 1000),
    end: Math.round(it.end * 1000),
    weight: ROLE_PRIORITY[it.role] * (0.85 + 0.3 * Math.min(1, (it.end - it.start) / 0.25)),
  }));
  const mask = selectBest(intervals, K);
  const kept: SchedItem[] = [];
  for (let i = 0; i < valid.length; i++) {
    if (mask[i]) kept.push(valid[i]);
    else dropped[valid[i].role]++;
  }
  return { kept, dropped };
}

export function assignPitchedChannels(
  items: SchedItem[],
  K: 3 | 4,
): { voices: VNote[][]; unplaced: number } {
  const voices: VNote[][] = [[], [], [], []];
  const sorted = [...items].sort(
    (a, b) =>
      Math.round(a.start * 1000) - Math.round(b.start * 1000) ||
      ROLE_PRIORITY[b.role] - ROLE_PRIORITY[a.role] ||
      b.midi - a.midi,
  );

  const freeMs = [0, 0, 0, 0];
  const lastPitch = [72, 48, 64, 57];
  let unplaced = 0;

  const pushNote = (ch: number, sMs: number, eMs: number, it: SchedItem) => {
    if (eMs <= sMs) return;
    voices[ch].push({
      start: sMs / 1000,
      end: eMs / 1000,
      midi: it.midi,
      vel: it.vel,
      role: it.role,
      ...(it.shape ? { shape: it.shape } : {}),
    });
    freeMs[ch] = eMs;
    lastPitch[ch] = it.midi;
  };

  const reclaimDedicatedChannel = (ch: number, sMs: number, minPriorityToProtect: number): boolean => {
    if (freeMs[ch] <= sMs) return true;
    const chNotes = voices[ch];
    if (chNotes.length === 0) return true;
    const prev = chNotes[chNotes.length - 1];
    const prevPrio = ROLE_PRIORITY[prev.role || 'inner'];
    if (prevPrio >= minPriorityToProtect) return false;

    const prevStartMs = Math.round(prev.start * 1000);
    const prevEndMs = Math.round(prev.end * 1000);
    if (sMs - prevStartMs >= 20) {
      prev.end = sMs / 1000;
    } else {
      chNotes.pop();
    }
    freeMs[ch] = chNotes.length > 0 ? Math.round(chNotes[chNotes.length - 1].end * 1000) : 0;

    if (prevEndMs - sMs >= 40) {
      const altOrder = K === 4 ? [3, 2, 1, 0] : [2, 1, 0];
      for (const alt of altOrder) {
        if (alt !== ch && freeMs[alt] <= sMs) {
          voices[alt].push({
            start: sMs / 1000,
            end: prevEndMs / 1000,
            midi: prev.midi,
            vel: prev.vel,
            role: prev.role,
            ...(prev.shape ? { shape: prev.shape } : {}),
          });
          freeMs[alt] = prevEndMs;
          lastPitch[alt] = prev.midi;
          break;
        }
      }
    }
    return true;
  };

  for (const it of sorted) {
    const sMs = Math.round(it.start * 1000);
    const eMs = Math.max(sMs + 1, Math.round(it.end * 1000));

    if (it.role === 'melody') {
      if (reclaimDedicatedChannel(0, sMs, ROLE_PRIORITY.melody)) {
        pushNote(0, sMs, eMs, it);
        continue;
      }
    }

    if (it.role === 'bass' && K >= 3) {
      if (reclaimDedicatedChannel(1, sMs, ROLE_PRIORITY.bass)) {
        pushNote(1, sMs, eMs, it);
        continue;
      }
    }

    let prefOrder: number[];
    if (K === 3) {
      prefOrder = it.role === 'melody' ? [0, 2, 1] : it.role === 'bass' ? [1, 2, 0] : [2, 1, 0];
    } else {
      if (it.role === 'counter') {
        prefOrder = [2, 3, 1, 0];
      } else if (it.role === 'arp') {
        prefOrder = [3, 2, 1, 0];
      } else {
        prefOrder = Math.abs(it.midi - lastPitch[2]) <= Math.abs(it.midi - lastPitch[3]) ? [2, 3, 1, 0] : [3, 2, 1, 0];
      }
    }

    let chosen = -1;
    for (const ch of prefOrder) {
      if (freeMs[ch] <= sMs) {
        chosen = ch;
        break;
      }
    }

    if (chosen >= 0) {
      pushNote(chosen, sMs, eMs, it);
    } else {
      unplaced++;
    }
  }

  return { voices, unplaced };
}

export function scheduleDrumsWithDucking(
  voices: VNote[][],
  drums: DrumHit[],
  K: 3 | 4,
): { keptDrums: number; duckedNotes: number } {
  if (drums.length === 0) return { keptDrums: 0, duckedNotes: 0 };

  if (K === 3) {
    let lastEnd = 0;
    let kept = 0;
    for (const d of drums) {
      const sMs = Math.round(d.time * 1000);
      if (sMs < lastEnd) continue;
      const dur = DRUM_MS[d.drum] ?? 40;
      voices[3].push({
        start: sMs / 1000,
        end: (sMs + dur) / 1000,
        midi: 0,
        vel: drumMidiVel(d.drum, d.vel),
        drum: d.drum,
        role: 'drum',
      });
      lastEnd = sMs + dur;
      kept++;
    }
    return { keptDrums: kept, duckedNotes: 0 };
  }

  // K === 4: Route drums onto Buzzer 4 (voices[3]) with Transient Harmony Ducking!
  const drumEvents: Array<{ sMs: number; eMs: number; drum: number; vel: number }> = [];
  for (const d of drums) {
    const sMs = Math.round(d.time * 1000);
    const dur = DRUM_MS[d.drum] ?? 40;
    if (drumEvents.length > 0) {
      const prev = drumEvents[drumEvents.length - 1];
      if (sMs < prev.eMs) {
        if (prev.drum === 4 && (d.drum === 0 || d.drum === 1) && sMs - prev.sMs >= 90) {
          prev.eMs = sMs;
        } else {
          continue;
        }
      }
    }
    drumEvents.push({
      sMs,
      eMs: sMs + dur,
      drum: d.drum,
      vel: drumMidiVel(d.drum, d.vel),
    });
  }

  if (drumEvents.length === 0) return { keptDrums: 0, duckedNotes: 0 };

  let currentNotes = [...voices[3]];
  const acceptedDrums: VNote[] = [];
  let duckedCount = 0;

  for (const dr of drumEvents) {
    const cutStart = dr.sMs;
    const cutEnd = dr.eMs + 2; // +2ms guard after drum completion silence

    const hitsProtected = currentNotes.some((n) => {
      if (n.drum !== undefined) return false;
      if (n.role !== 'melody' && n.role !== 'bass') return false;
      return Math.round(n.end * 1000) > cutStart && Math.round(n.start * 1000) < cutEnd;
    });
    if (hitsProtected) continue;

    const nextNotes: VNote[] = [];
    let touched = false;
    for (const n of currentNotes) {
      const nStart = Math.round(n.start * 1000);
      const nEnd = Math.round(n.end * 1000);
      if (nEnd <= cutStart || nStart >= cutEnd) {
        nextNotes.push(n);
        continue;
      }
      touched = true;
      if (cutStart - nStart >= 28) {
        nextNotes.push({ ...n, end: cutStart / 1000 });
      }
      if (nEnd - cutEnd >= 45) {
        nextNotes.push({ ...n, start: cutEnd / 1000 });
      }
    }
    if (touched) duckedCount++;
    currentNotes = nextNotes;
    acceptedDrums.push({
      start: dr.sMs / 1000,
      end: dr.eMs / 1000,
      midi: 0,
      vel: dr.vel,
      drum: dr.drum,
      role: 'drum',
    });
  }

  voices[3] = [...currentNotes, ...acceptedDrums].sort(
    (a, b) => Math.round(a.start * 1000) - Math.round(b.start * 1000) || Math.round(a.end * 1000) - Math.round(b.end * 1000),
  );
  return { keptDrums: acceptedDrums.length, duckedNotes: duckedCount };
}
