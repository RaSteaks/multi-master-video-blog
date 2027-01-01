# Synthetic Dolby Vision fixture

Keep the three MP4 files described below in this directory on the machine running
the Dolby Vision tests. Git ignores these local inputs. A fresh checkout needs
a local copy to run those tests. Production builds and startup do not use them.

`dolby-p8.mp4` is a 160x90, 24 fps, 12-frame FFmpeg `testsrc2` pattern encoded
with x265 4.3 as Main10/PQ/BT.2020. It contains one valid Profile 8 RPU per frame
and an explicit `dvvC` Profile 8.1 / Level 1 / BL+RPU configuration box.
It tests parsing, remux preservation and filter execution, not creative fidelity
or Dolby certification. No commercial video imagery is included.

The RPU bytes come from `assets/tests/profile8.bin` in
https://github.com/quietvoid/dovi_tool (MIT; see `dovi-LICENSE.txt`). The same RPU
was repeated for the 12 synthetic frames. The MP4 configuration box is explicitly
set because raw HEVC does not carry a container's Dolby configuration record.

`dolby-p5.mp4` uses the same synthetic pattern with x265 Profile 5, full range,
the upstream `assets/tests/profile5.bin` RPU repeated per frame, and a `dvh1`
sample entry with `dvcC` Profile 5 / Level 1 / compatibility ID 0. It exercises
RPU-based color reconstruction and proves the filter does not use a PQ base-layer
fallback for Profile 5. The pattern is not a calibrated artistic reference.

Production never injects configuration boxes or sidecar RPU into uploads; this
construction is exclusively a test fixture. Its decoded frames expose actual
Dolby Vision Metadata, and the integrity tests compare the full RPU NAL sequence.

The legacy P5 and P8.1 synthetic MP4 wrappers assign presentation times in
decode order and hide two pictures with an edit list. The lifecycle tests
derive the intended 24 fps presentation order from the decoder in a temporary
copy and check every encoded packet digest against the fixture. This step
is limited to these test inputs. Uploads retain their original edit lists and
reject copies that would expose discarded pictures.

`dolby-p84-amve.mp4` is a synthetic 12-frame, 160×90 testsrc2 pattern at 24 fps
encoded with x265 4.3, Main10, BT.2020/HLG, limited range. Each access unit
contains one type-62 NAL with the MIT-licensed `assets/tests/profile84.bin` RPU
from the same upstream project (SHA-256
`21ff68089a1c168e4d6931078d46a566fd906f2c25f157b7171e03129989ecfb`).
Its hvc1 sample entry has a P8.4/level-1 dvvC, nclx 9/18/9, and an amve
with 314 lux and chromaticity (0.3127, 0.3290). The fixture exercises
container metadata, decoded samples and presentation timestamps. Its imagery
is generated; camera captures and calibrated display measurements are separate
acceptance evidence. Fixture SHA-256:
`29be579ab665fe8d5cfb0591dde521454a550b5c728692601e7bf1ffdd153e4e`.
