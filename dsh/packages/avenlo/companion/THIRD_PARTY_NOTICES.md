# dsh-dafeiyu-home 1.3.4

Source: fixed reference copy in dsh-plugins/dsh-dafeiyu-home.

Adapted pure field normalization, trait ranking and numerical mood updates from lib/persona.mjs, lib/persona-evolve.mjs and lib/sc/mood.mjs. Removed IO, private model calls, keyword detection, relationship defaults and mood history. No assets or audio are copied.

Settings growth adapts the single-candidate filters and punctuation-insensitive duplicate key from lib/persona-evolve.mjs parseTraits. The selected DSH main model calls the original Avenlo growth tool with structured input; the Host applies its existing retention checks and reports the committed event source and trait revision.

Adapted lib/vitals.mjs: follow (line 103), nightLevel (106–112), initial hunger/thirst/adenosine values, hunger/thirst and awake-adenosine rates (174–193), explicit food/drink magnitudes (435, 446), staying-up magnitude (453), and descriptive thresholds (538–548). Avenlo names the third public axis sleepiness; it combines awake accumulation and the source melatonin target with a 0.7-hour half-life. Sleep recovery uses the night-waking decrease of .35 (241), because the source text handler increases adenosine by .05 for both sleep and staying up. These mappings, 07:00–09:59 morning recovery, and hunger/thirst comfort recovery after six hours are Avenlo adaptations. No keyword list, automatic sleep state machine, energy coupling, background heartbeat or body module is included. Descriptions omit source instructions to shorten replies or lose focus.

Additional adaptations retain cycle phases and hormone interpolation from lib/body.mjs, numerical neurotransmitter/derived-state fragments from lib/vitals.mjs, and diary/review, promise, schedule and day-plan fields and deterministic operations from lib/sc/diary.mjs, lib/sc/promise.mjs, lib/schedule.mjs and lib/dayplan.mjs. Reference IO, global caches and private model calls are replaced by the existing CompanionStore, official Session/Loop and typed Remotes. No QQ/NapCat SDK, assets or audio are copied.

```text
MIT License

Copyright (c) 2026 xingzhu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
