# dsh-dafeiyu-home 1.3.4

Source: fixed reference copy in dsh-plugins/dsh-dafeiyu-home/client.js.

Card/Field (2412–2460), PanelHeader navigation (6841–6899), and PersonaTab name/description grid and save row (5294–5363) are retained in HomeCard.tsx and the local CSS. Existing owner/Store callbacks replace all IO; keyboard tab semantics are added without replacing the reference visual structure.

Also adapted PersonaTab (5090 onward), PersonaEvoCard (4478–4647), SafetyTab's global-memory editor (5551–5564, 5609–5624, 5871–5920), and LearnTab per-entry actions (744–824). Retained input drafts, explicit save/cancel, and trait entry management; replaced all HTTP/config mutation calls with the existing Avenlo owners and official DSH controls. Whole-library replacement, reset/baseline actions and a second evolution model are not included.

Adapted MoodCard.bar (4682–4693) and BodyTab.vBar/grouping (1039–1088): labeled percentage rows, tracks and values, and separate state groups. JSX, DSH theme tokens, accessible meter semantics, official Tag/Button/Checkbox/SegmentedTabs, and existing Avenlo Host data replace the reference renderer, colors and API. No reference HTTP endpoints, chat/model generation, physiology coupling, hormones or cycles are included.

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
