# Real MIDI examples (the owner's own files)

Numbers match the numbers used in HANDOFF.md and in the analysis tables. Names are made ASCII-safe; the original names are listed here.

The files are examples to measure problems with, not songs to hard-code for. 01 and 02 are byte-identical.


| file | original name | what it is |
|---|---|---|
| 01_Chainsaw_Man_Reze_Arc_OST_in_the_pool_Piano_Kensuke_Ushio.mid | Chainsaw_Man__Reze_Arc_OST_in_the_pool_Piano___Kensuke_Ushio.mid | single-track piano |
| 02_Chainsaw_Man_Reze_Arc_OST_in_the_pool_Piano_Kensuke_Ushio_1_.mid | Chainsaw_Man__Reze_Arc_OST_in_the_pool_Piano___Kensuke_Ushio__1_.mid | single-track piano (identical copy of 01) |
| 03_Dawn_And_Fireflies_mid.mid | Dawn_And_Fireflies_mid.mid | single-track piano |
| 04_Full_II_Make_Heroine_ga_Oosugiru_Makeine_Ending_LOVE.mid | Full_II_Make_Heroine_ga_Oosugiru__負けヒロインが多すぎる__Makeine_Ending_LOVE.mid | band arrangement (many tracks, drums) |
| 05_Imawanokiwa_-_Iyowa.mid | Imawanokiwa_-_Iyowa.mid | band arrangement |
| 06_Larping_The_Rooms_Looping_The_Rooms_-_The_Larping_Tombstone.mid | Larping_The_Rooms_Looping_The_Rooms_-_The_Larping_Tombstone.mid | band arrangement (layered duplicate tracks, "synth bass" patch on high notes) |
| 07_Shannon_-_Shibetsu_.mid | Shannon_-_Shibetsu__死別_.mid | single-track piano (slow ballad) |
| 08_TETORIS_MIDI_.mid | TETORIS__MIDI_.mid | single-track piano (very fast left hand) |
| 09_Yorushika_-_Matasaburo.mid | Yorushika_-_Matasaburo.mid | single-track piano (fast) |
| 10_Yorushika_n-buna_-_Hitchcock_-_Piano_mid.mid | Yorushika__n-buna_-_Hitchcock_-_Piano_mid.mid | single-track piano |
| 11_Senbonsakura_.mid | 千本桜_Senbonsakura_.mid | single-track piano |

Measure everything: `python3 tools/measure_examples.py` (converts every file here in four-buzzer mode and prints the table used in HANDOFF.md).
Study one file: `node tools/analysis/dump.js midi_examples/07_*.mid`.
