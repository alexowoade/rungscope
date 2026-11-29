---
name: plc-safety-audit
description: Audit, patch, re-verify, and FMEA-check PLC ladder logic written as IEC 61131-3 Instruction List using the rungscope-verifier MCP tools. Use when the user asks whether a PLC program, interlock, e-stop, seal-in, latch, or timer circuit is safe, or wants a PLC safety bug found and fixed.
---

# PLC Safety Audit

Tools (MCP server `rungscope-verifier`): `verify_plc_il`, `fmea_sweep_il`, `list_presets`.
Both verifier tools take `il` (IL text) and optional `maxDepth` (default 15) and `maxStates` (default 10000).
Results are deterministic: the same IL and bounds always return the same output.

## IL format

```
INPUTS Start_PB, Stop_PB, E_Stop
BITS Motor
RUNG motor_run
  AND(
    LD Start_PB
    OR Motor
  )
  ANDN Stop_PB
  ST Motor
INVARIANT IMPLIES(E_Stop, NOT(Motor))
```

- Declarations `INPUTS`, `BITS`, `TIMERS Name=preset` come first. Timer presets are integer scans.
- Each `RUNG <id>` holds contacts, then outputs: `ST` (OTE), `S` (OTL), `R` (OTU), `TON <timer>`.
- Contacts: `LD/LDN` start a series, `AND/ANDN` continue it. A parallel branch is always wrapped as `AND(` ... `)`; inside it, the first path is followed by `OR <tag>`, `ORN <tag>`, or `OR(` ... `)` for further paths. `OR` is invalid outside a branch. Timer bits are `T.EN`, `T.TT`, `T.DN`.
- Exactly one `INVARIANT` line using `AND(..)`, `OR(..)`, `NOT(x)`, `IMPLIES(a, b)`, `MUTEX(..)`. State the safety property in terms of real plant conditions (e.g. motor off whenever E-stop is pressed).
- Rungs execute top to bottom each scan; the last writer of a coil wins. Rung order matters.

## Workflow

1. **Get the circuit as IL.** If the user supplies ladder diagrams or other PLC code, translate it to IL and write down the invariant with the user. If they have no circuit, call `list_presets` for worked faulty/fixed examples.
2. **Audit.** Call `verify_plc_il` with the IL.
   - `SAFE`: the invariant holds in every reachable state within the explored space.
   - `VIOLATION`: read `blame.entries` (the rung and instruction that caused it, with contact states) and `counterexample` (scan-by-scan inputs, bits, timers, energized rungs). The trace is the shortest one.
   - `BOUNDED_SAFE`: no violation found, but `truncated` is `true` and `boundHit` says which bound stopped the search. This is not a proof. Raise `maxDepth` (timers need depth of at least their preset plus a few scans) or `maxStates` and re-run, or report the limit.
   - `ok: false`: fix `errors` (`line` plus message) and re-run. Do not guess the verdict.
3. **Patch.** Explain the failure from the blame and trace in plain terms. Make the smallest fix that targets the blamed rung. Common fixes: one coil per tag (merge duplicate `ST`), put trips and e-stops in series with the final output, move latch/trip rungs above the rungs that read them, add the raw input contact to a latch rung, and unlatch last. Do not weaken the invariant to make it pass.
4. **Re-verify.** Call `verify_plc_il` on the patched IL. Require `SAFE`, with `truncated: false`. If a new `VIOLATION` appears, repeat from step 3.
5. **FMEA check.** Call `fmea_sweep_il` on the fixed IL. Each `matrix` row is one input stuck at 0 (open wire) or 1 (welded switch).
   - `violations: 0`: the circuit tolerates every single sensor fault.
   - Rows with `VIOLATION`: report `input`, `stuck`, `wiringGuidance`, and the counterexample. These are wiring or sensing weaknesses and are usually not fixable by logic alone. Recommend the normally-closed wiring or redundant sensors from `wiringGuidance`, and ask the user before changing the invariant.
6. **Report.** Give the final IL, the before/after verdicts, and the receipt fields (`circuitDigest`, `exploredStates`, `depthReached`, `maxDepth`, `boundHit`, `truncated`) so the result can be reproduced. State any FMEA rows that remain.

## Rules

- Never claim a program is safe from reading it. Use the tools and quote their verdict.
- A `BOUNDED_SAFE` result or a truncated FMEA row is not a pass.
- The verifier covers only the declared invariant and this scan model. Say so, and recommend independent safety review (and certified safety PLC hardware) for real machinery.
