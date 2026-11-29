// Public part-extraction facade.

import { extractParts, ExtractedParts, TrackSummary } from './roles';
import { buildBeatGridFromTracks } from './score';
import { trimMonophonic } from './voices';
import { InTrack, Options } from './types';

export type { ExtractedParts, TrackSummary };
export { trimMonophonic as trimLine };

export function extractAll(tracks: InTrack[], opts: Options): ExtractedParts {
  const grid = buildBeatGridFromTracks(tracks, opts);
  return extractParts(tracks, grid, opts);
}
