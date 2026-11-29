---
inclusion: fileMatch
fileMatchPattern: "src/{crt,ui,workers}/**/*.{ts,css}"
---
# RungScope CRT & Industrial Instrument UI Rules

- **Aesthetic:** 1970s industrial bench instrument (Tektronix 465B oscilloscope + Allen-Bradley relay rack). Brushed charcoal/gunmetal bezel (`#14171a`, `#1c2126`), recessed CRT glass (`#06110a`), P31 phosphor green traces (`#39ff14`, `#1f8f3a` dim graticule), amber warnings (`#ffb000`), and fault red (`#ff3b30`). Zero glassmorphism, zero purple SaaS gradients, zero bloated sidebars.
- **Single-Viewport Density:** Keep the full workflow (preset selector, Plant Status Panel, synchronized Ladder Rung diagram, CRT oscilloscope with cycle scrubber, and Causal Blame / Proof Delta readout) visible on a desktop viewport (1280x720+) without awkward scrolling.
- **Plain-English Accessibility:** Always pair classic PLC mnemonics (`XIC`, `XIO`, `OTE`, `OTL`, `OTU`, `TON`) with plain-English tooltips or compact labels, and surface physical equipment states in the Plant Status Panel so non-PLC users grasp the danger in under 5 seconds.
- **60fps Canvas & Off-Thread Fuzzing:** Render the CRT oscilloscope on HTML5 2D Canvas with `devicePixelRatio` scaling, graticule lines, subtle scanlines, and phosphor glow. Run `fuzzProgram` inside a Vite module Web Worker (`new Worker(new URL(..., import.meta.url), { type: 'module' })`) so the UI never freezes during adversarial fuzzing/shrinking.
- **Tactile Audio (Opt-In/Mutable):** Synthesize subtle relay clicks (cycle step) and low alarm buzz (violation) with Web Audio API only after user interaction, controlled by a clear mute toggle button.
- **Zero Engine Mutation:** Never duplicate PLC evaluation or BFS logic inside UI files—consume exported functions and `RungTraceSnapshot` / `VerificationReceipt` types directly from `src/plc/`, `src/verifier/`, and `src/presets/`.
