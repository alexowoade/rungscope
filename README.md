# RungScope — 1970s Relays. Modern Proof.

> **A wrong wire in factory code can start a machine that should stay stopped.**

**Live Workbench:** https://rungscope.pages.dev  
**Category:** Kiroween 2026 — Resurrection  
**License:** MIT

RungScope resurrects 1970s PLC relay ladder logic inside a zero-backend CRT oscilloscope workbench powered by deterministic bounded model checking, causal blame diagnostics, and stuck-sensor FMEA sweeps—plus an installable **Kiro Power** so Kiro can run the exact same verifier directly over MCP.

---

## Why This Matters

Industrial factories, conveyors, heaters, and interlocks still run on scan-cycle ladder logic invented in the 1970s. Because rungs execute top-to-bottom on every scan ("one heartbeat of the machine"), a single misordered rung, duplicate output coil, or bypassed interlock can leave hazardous machinery energized during a fault.

RungScope proves these multi-scan race conditions in milliseconds in the browser—no login, no backend, no API keys.

## Built-In Industrial Hazard Presets

| Preset ID | Safety Invariant | Failure Mode |
| :--- | :--- | :--- |
| `thermal-interlock-race` *(default)* | `IMPLIES(Over_Temp, NOT(Heater))` | Heater latch scans before the thermal trip latch, energizing the heater for a full scan during over-temp (5-cycle counterexample, 11 states explored). |
| `dual-coil-conveyor-hazard` | `IMPLIES(NOT(Guard_Closed), NOT(Conveyor_Motor))` | A second `ST` jog coil overwrites the guarded run rung and starts the conveyor with the safety guard open. |
| `estop-timer-trap` | `IMPLIES(E_Stop, NOT(Motor))` | Emergency stop is wired only into the timer rung, allowing the motor to keep running or restart unexpectedly. |

## Key Features

* **Deterministic Bounded BFS Verifier:** Explores reachable PLC scan states up to configurable bounds (default `maxDepth: 15`, `maxStates: 10000`) and produces tamper-evident proof receipts (`circuitDigest`, `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, `truncated`) exportable as JSON or Markdown.
* **Causal Blame & Interactive CRT Workbench:** Scrubs cycle-by-cycle across the shortest counterexample with live SVG plant mimics, phosphor CRT waveforms, and clickable Causal Blame lines that scroll to and highlight the offending rung and channel.
* **Live Ladder Editor & IEC 61131-3 IL Drawer:** Click contacts to toggle/bypass live, reorder rungs, or edit IEC 61131-3 Instruction List source directly and watch the proof verdict update in real time.
* **FMEA Stuck-Sensor Sweep:** Systematically tests every input stuck at `0` and stuck at `1` to uncover single-point sensor failures.
* **Zero-Backend Proof Links (`#rung=`):** Share any edited circuit and hazard trace via a self-contained base64url hash link.

---

## Kiro Power (`powers/rungscope-verifier/`)

RungScope ships an Agent Plugins 1.0.0 **Kiro Power** bundling a standalone, zero-dependency stdio MCP server (`scripts/mcp-server.mjs`) and the `plc-safety-audit` Agent Skill. It produces byte-identical SHA-256 `circuitDigest` hashes and receipts to the browser workbench.

**Exposed MCP Tools:**
* `verify_plc_il` — Parses IEC 61131-3 IL, runs bounded BFS verification, and returns verdict, receipt, causal blame, and shortest counterexample trace.
* `fmea_sweep_il` — Runs the stuck-at-0 / stuck-at-1 sensor fault matrix on IEC 61131-3 IL.
* `list_presets` — Returns all 3 industrial hazard presets with faulty and fixed IL source.

### Install in Kiro IDE
1. Open the **Powers** panel → **Add Custom Power** → **Import power from a repository URL**.
2. Paste:
~~~text
https://github.com/alexowoade/rungscope/tree/master/powers/rungscope-verifier
~~~

### Install in Kiro CLI
~~~bash
git clone https://github.com/alexowoade/rungscope.git
kiro-cli powers install ./rungscope/powers/rungscope-verifier
~~~

---

## Local Setup & Development

Requires **Node.js 20+** and **npm**.

~~~bash
git clone https://github.com/alexowoade/rungscope.git
cd rungscope
npm install

# Run local dev server
npm run dev

# Run full test suite (933 tests across 59 files, including property-based tests)
npm test

# Type-check & build production static bundle (dist/)
npm run build

# Rebuild standalone Kiro Power MCP bundle
npm run build:power
~~~

---

## Built 100% with Kiro

* **Spec-Driven Development:** Complete requirements, design, and task lineage lives in `.kiro/specs/` at the repository root.
* **Property-Based Testing (PBT):** Automated suites replay every counterexample through the scan evaluator and verify deterministic `circuitDigest` preservation across randomized edits and resets.
* **Kiro Power + MCP:** Extends Kiro itself with deterministic formal PLC verification and FMEA auditing.

## Verification Scope & Safety Notice

RungScope verifies circuits against declared invariants under a discrete PLC scan-cycle model within configured depth and state bounds (`BOUNDED_SAFE` indicates the search bound was reached without finding a violation). It is an educational and engineering analysis tool, not a certified safety validation replacement for physical industrial machinery.
