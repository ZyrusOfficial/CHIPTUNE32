# Analysis scripts (for studying real MIDI files)

Run from the converter folder, for example `node tools/analysis/dump.js "song.mid"`. They only read; they change nothing.

| script | what it shows |
|---|---|
| `dump.js a.mid b.mid` | every track: name, channel, instrument, notes, pitch range |
| `dup.js a.mid` | tracks that play the same notes (layered instruments) |
| `mel.js a.mid` | the melody line the finder extracts: range, leaps, first 40 notes, notes below G3 |
| `sky.js a.mid` | how often the melody line equals the highest note of each group of notes (skyline check) |
| `view.js a.mid 54 60` | note groups between two times in seconds with the chosen melody notes in [brackets] |
| `jumps.js a.mid` | where octave jumps were added to the melody by placement |
| `chordreal.js a.mid 8` | the chords found (second argument: first span to list) |
| `theory.js a.mid` | bass notes per second, chord notes under the bass, chord notes above the melody |
