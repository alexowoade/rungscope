# Design Document

## Overview

Five additions on top of the existing engine (`src/plc`, `src/verifier`, `src/presets`), none of
which change `verifyProgramBFS`'s signature, the Verification_Receipt field names, or any
existing test:

1. **Live ladder editor** — contact click-to-cycle, bypass ghost wires, rung reorder, Reset —
   implemented as new pure reducer transitions in `src/ui/session.ts` plus DOM wiring in
   `src/ui/app.ts` / `src/ui/ladderRenderer.ts` / `src/ui/ladderLayout.ts`.
2. **IL codec** — `src/plc/iecIl.ts`, a new pure module, plus an IL Drawer panel in `src/ui/app.ts`.
3. **FMEA sweep** — `src/verifier/fmea.ts`, a new pure module, plus a panel in
   `src/ui/diagnosticStrip.ts`.
4. **Plant mimic + blame cross-highlight** — `src/ui/plantMimic.ts` (new, pure SVG string
   builder) wired into `src/ui/plantPanel.ts`; cross-highlight state in `src/ui/app.ts` /
   `src/ui/ladderRenderer.ts` / `src/crt/renderer.ts`.
5. **Share link** — `src/ui/shareUrl.ts`, a new pure module, wired into `src/ui/app.ts` /
   `src/ui/bezel.ts`.

The only new files are `src/plc/iecIl.ts`, `src/verifier/fmea.ts`, `src/ui/plantMimic.ts`, and
`src/ui/shareUrl.ts`. Everything else is an extension of an existing module. `iecIl.ts` and
`fmea.ts` fall under the existing purity guards (`tests/purity.test.ts` globs `src/plc/**` and
`src/verifier/**`), so they get the zero-DOM / zero-nondeterminism check for free.

## Architecture

```
                         ┌─────────────────────────┐
                         │   src/ui/session.ts      │  pure reducer (extended)
                         │  activeCircuit, bypass    │
                         │  overlay, new commands    │
                         └────────────┬─────────────┘
                                      │ reads/writes via commands
        ┌─────────────────────────────┼──────────────────────────────┐
        │                             │                              │
┌───────▼────────┐          ┌─────────▼─────────┐          ┌─────────▼─────────┐
│ src/ui/app.ts    │          │ src/plc/iecIl.ts   │          │ src/verifier/fmea.ts│
│ (shell, wiring)  │◄────────►│ serialize/parse IL │          │ sweep engine        │
└───────┬─────────┘  calls   └────────────────────┘          └──────────┬──────────┘
        │                                                               │ calls
        │ renders                                                      ▼
┌───────▼─────────┐   ┌──────────────────┐   ┌───────────────┐  verifyProgramBFS (unchanged)
│ ladderLayout.ts  │   │ ladderRenderer.ts │   │ diagnosticStrip│
│ (+ ghost wires)  │   │ (+ click, hi-lite)│   │ (+ FMEA panel) │
└──────────────────┘   └──────────────────┘   └───────────────┘
        │                                                │
┌───────▼─────────┐                              ┌───────▼────────┐
│ plantPanel.ts     │──► src/ui/plantMimic.ts      │ crt/renderer.ts│ (+ channel highlight)
└──────────────────┘                              └────────────────┘
                                                            ▲
                                                 src/ui/shareUrl.ts ──► src/plc/iecIl.ts
```

`iecIl.ts` is the single choke point both the IL Drawer and the Share_Codec use, so the two
features cannot drift into two different textual encodings of the same Circuit.

## Components and Interfaces

### 1. `src/plc/iecIl.ts` (new, pure)

```typescript
export interface IlError {
  readonly line: number;   // 1-based
  readonly message: string; // names the offending token, or "<CODE>: <validator message>"
}

export type IlResult =
  | { readonly ok: true; readonly program: Program; readonly invariant: Invariant }
  | { readonly ok: false; readonly errors: readonly IlError[] };

/** Deterministic: same Circuit -> byte-identical text (Req 3.6, 3.7). */
export function serializeCircuitToIl(program: Program, invariant: Invariant): string;

/** Trust boundary. Runs validateProgram/validateInvariant before returning ok:true. */
export function parseIlToCircuit(text: string): IlResult;
```

#### IL_Text grammar

Declaration headers (each line present only if the list is non-empty, in this fixed order),
then one `RUNG <id>` block per rung in program order, then exactly one `INVARIANT` line:

```
INPUTS Start_PB, Stop_PB, Guard_Closed
BITS Run_Seal, Conveyor_Motor
TIMERS Jam_TMR=3, Preheat_TMR=3
RUNG run_seal
LD Start_PB
OR Run_Seal
ANDN Stop_PB
AND Guard_Closed
ST Run_Seal
RUNG jam_timer
LD Jam_Eye
AND Conveyor_Motor
TON Jam_TMR
INVARIANT IMPLIES(NOT(Guard_Closed), NOT(Conveyor_Motor))
```

A rung block runs from its `RUNG <id>` line to the next `RUNG`/`INVARIANT` line or end of file.
The instruction grammar resolves the two open decisions from the requirements phase —
**how a Contact_Network becomes an instruction sequence**, **how a nested Branch stays
textually distinct from a plain contact**, and **how Constant_TRUE / Constant_FALSE are
spelled** — with one uniform, fully compositional rule (no implicit/empty-text cases, so no
two distinct AST shapes can ever collide on the same text):

- **LOAD position** (the first thing establishing a fresh accumulator — the start of a rung
  body, or immediately inside a freshly opened `AND(` / `OR(`): a `Contact` emits `LD <ref>` /
  `LDN <ref>`; a `Branch` **always** emits `AND(<branch body>)`, with no exception for a
  single-path branch, so `LD Start_PB` (a bare contact) and `AND(LD Start_PB)` (a one-path
  branch wrapping that same contact) are never textually equal — resolving the
  branch-vs-plain-contact ambiguity.
- **CONTINUE position** (every later element of the same series, AND'd onto the existing
  accumulator): a `Contact` emits `AND <ref>` / `ANDN <ref>`; a `Branch` emits the same
  `AND(<branch body>)` as in LOAD position (branches are wrapped identically regardless of
  position, which is what makes the branch/contact distinction position-independent).
- **Branch body** (`branch.paths`, OR'd together): `paths[0]` in LOAD position, then
  `OR(<paths[i] in LOAD position>)` for each further path. A path whose alternative is exactly
  one plain `Contact` collapses to the bare instruction `OR <ref>` / `ORN <ref>` (safe: this
  bare form is only ever produced by that one trigger, never by a branch or a multi-element
  path, so it cannot collide with anything else); a path with zero elements collapses to bare
  `OR TRUE` for the same reason.
- **Empty SeriesPath** (`Constant_TRUE`, Req 9/Glossary): in LOAD position emits the explicit
  instruction `LD TRUE` — never silent/empty text, so it can never be confused with "no path at
  all". A rung whose entire network is empty therefore serializes with `LD TRUE` right after the
  `RUNG` line, before its outputs.
- **Zero-path Branch** (`Constant_FALSE`): its branch body is the single instruction
  `LD FALSE`, so a zero-path branch used as a series element always reads `AND(LD FALSE)`.
  `TRUE` and `FALSE` are reserved words: `INPUTS`/`BITS`/`TIMERS` declarations and rung ids that
  spell `TRUE` or `FALSE` are rejected as a `RESERVED_NAME` syntax error, so these tokens can
  never be mistaken for a real tag reference.
- Timer refs serialize as `Name.STATUS` (reusing `formatTagRef`); `TON <timer>` / `ST <target>`
  / `S <target>` (OTL) / `R <target>` (OTU) are the output instructions, one per line, in
  `Rung.outputs` order.
- The `INVARIANT` line is exactly `INVARIANT ` followed by `renderInvariant(invariant)` — the
  parser is a small recursive-descent reader for that same prefix-call grammar
  (`AND(a, b)`, `OR(...)`, `MUTEX(...)`, `NOT(x)`, `IMPLIES(a, b)`, leaf = `Tag` or
  `Timer.STATUS`), so it accepts exactly what `renderInvariant` produces.

#### Error reporting

`parseIlToCircuit` tokenizes line by line and reports every syntax problem it finds (unknown
mnemonic, unbalanced `AND(`/`OR(`/`)`, malformed declaration line, reserved name) as an `IlError`
with the 1-based source line and the offending token (Req 3.8, 3.9). Once a structurally valid
`{ program, invariant }` is built, `validateProgram`/`validateInvariant` run; any resulting
`ValidationError`s are mapped to `IlError`s at the line of the `RUNG` header that owns the error
(or line 1 for program-wide errors such as `DUPLICATE_TAG`), per Req 3.10. No partial circuit is
ever returned — only `ok: true` with a validated Circuit or `ok: false` with every error found.

### 2. `src/verifier/fmea.ts` (new, pure)

```typescript
export interface FaultCase {
  readonly input: string;
  readonly stuck: 0 | 1;
}

export interface FaultMatrixRow extends FaultCase {
  readonly verdict: Verdict;
  readonly depthReached: number;
  readonly exploredStates: number;
  readonly boundHit: BoundHit;
  readonly truncated: boolean;
  readonly elapsedMs: number;                     // excluded from determinism comparisons
  readonly counterexample?: CounterexampleTrace; // present iff verdict === 'VIOLATION'
  readonly faultedProgram?: Program;              // present iff verdict === 'VIOLATION'
  readonly wiringGuidance: string;
}

/** Pure AST transform; never mutates `program`. */
export function buildFaultedProgram(program: Program, fault: FaultCase): Program;

export type FmeaResult =
  | { readonly ok: true; readonly rows: readonly FaultMatrixRow[] }
  | { readonly ok: false; readonly errors: readonly ValidationError[] };

/** One row per (input, stuck) pair, in Req 5.1 order. Calls verifyProgramBFS unchanged. */
export function runFmeaSweep(
  program: Program,
  invariant: Invariant,
  bounds?: Partial<BfsBounds>,
): FmeaResult;
```

#### Fault injection (`buildFaultedProgram`)

This is the design's answer to **how Constant_TRUE/Constant_FALSE encode a stuck sensor** while
the Invariant stays untouched: the transform rewrites only `rung.network.path` of every rung,
recursively, for every `ContactElement` whose `contact.ref` is `{ sort: 'tag', name: fault.input
}`. A contact is "TRUE at the stuck value" when `(contact.kind === 'XIC') === (fault.stuck ===
1)`:

- **TRUE** → the `ContactElement` is **removed** from its enclosing `SeriesPath.elements` array.
  Dropping a TRUE operand out of an AND series does not change the series' value — if it was the
  array's only element, the array becomes empty, which is exactly `Constant_TRUE` per
  `scan.ts`/`kernel.ts`.
- **FALSE** → the `ContactElement` is **replaced in place** with `{ type: 'branch', branch: {
  paths: [] } }`. A zero-path Branch evaluates FALSE in every evaluator (`scan.ts`'s
  `evaluateElement` returns `any = false` for no paths; `kernel.ts`'s `compileBranch` returns
  `FALSE_COND`), which forces the whole enclosing series FALSE regardless of its other operands —
  the correct AND semantics for a permanently open/closed contact.

Everything else — `inputs`, `bits`, `timers`, `rungs[].id`, `rungs[].outputs`, rung order, and the
Invariant object itself — is copied by reference, unchanged (Req 5.3): the Invariant is never
rewritten, because the fault only ever touches `Program.rungs`, and `Invariant` only ever
references `Program.inputs`/`bits`/`timers`, none of which the transform renames or removes.

`runFmeaSweep` builds the 2×`inputs.length` `FaultCase`s in declaration order (stuck 0 before 1),
calls `buildFaultedProgram` then `verifyProgramBFS(faulted, invariant, bounds ?? DEFAULT_BOUNDS)`
for each, and fills one `FaultMatrixRow`. `wiringGuidance` is a fixed template per Verdict:

- `VIOLATION`: `` `Stuck-at-${stuck} on "${input}" defeats the invariant. Wire ${input} as a
  ${stuck === 0 ? 'normally-closed' : 'normally-open'} contact (so a broken wire reads the safe
  value) or add a redundant, diversely-wired sensor.` ``
- `SAFE` / `BOUNDED_SAFE`: the fixed string `"No wiring change required: the invariant holds
  under this fault."`

### 3. `src/ui/shareUrl.ts` (new, pure — no DOM, no `location`, no clipboard)

```typescript
export interface ShareDecodeError { readonly line: number; readonly message: string }
export type ShareDecodeResult =
  | { readonly ok: true; readonly program: Program; readonly invariant: Invariant }
  | { readonly ok: false; readonly errors: readonly ShareDecodeError[] };

/** `#rung=<unpadded base64url of utf8(serializeCircuitToIl(program, invariant))>`. */
export function encodeShareHash(program: Program, invariant: Invariant): string;

/** Base64url-decodes `hash`'s `rung` value and parses it with iecIl. */
export function decodeShareHash(hash: string): ShareDecodeResult;
```

Base64url encode/decode are hand-rolled table lookups (same style as `src/plc/sha256.ts` /
`utf8.ts`) rather than `btoa`/`atob`, so the module stays a plain pure function pair that is
trivial to property-test without a DOM. `app.ts` owns the only two impure steps: reading
`location.hash` on startup / writing it via `history.replaceState` on "Copy Proof Link", and the
clipboard write (falling back to a selectable text field per Req 9.5).

**Bad-hash fallback** (Req 9.7): on startup, `app.ts` calls `decodeShareHash(location.hash)` only
when the hash matches `#rung=...`. On `ok: false` (bad base64url *or* an `iecIl` parse failure —
both collapse to the same `ShareDecodeResult` shape), `app.ts` ignores the hash, proceeds with the
normal `DEFAULT_PRESET_ID` startup, and dispatches a new `SHARE_LINK_ERROR` session command
carrying `` `${errors[0].message} (line ${errors[0].line})` ``; this reuses the existing
`lastVerifyError` display slot in the BFS panel (`diagnosticStrip.ts` already renders
`session.lastVerifyError.message`), so no new DOM is needed for the error path. On `ok: true`,
`app.ts` dispatches `LOAD_CIRCUIT` with `markModified` set to `false` only when the decoded
Circuit deep-equals some Preset's Circuit (checked via `circuitDigest`), `true` otherwise (Req
9.6), before the first `RUN_VERIFY`.

### 4. `src/ui/plantMimic.ts` (new, pure)

```typescript
export interface MimicView {
  readonly presetId: string;
  readonly state: PlcState;
  readonly violating: boolean;
}

/** True when `program` declares every tag the named preset's mimic diagram reads. */
export function mimicSupported(program: Program, presetId: string): boolean;

/** Pure: identical `view` -> identical SVG string (Req 7.9). */
export function renderMimicSvg(view: MimicView): string;
```

**Mimic fallback** (Req 7.8): a small table `MIMIC_REQUIRED_TAGS: Record<string, readonly
string[]>` (one entry per preset id, reusing the tag names already in `PLANT_MAPPINGS`) lists the
tags each diagram reads. `mimicSupported` is `MIMIC_REQUIRED_TAGS[presetId]?.every(tag =>
program.inputs.includes(tag) || program.bits.includes(tag)) ?? false`. Contact
cycling/bypass/reorder never touch `Program.inputs`/`bits` (only `rungs`), so the mimic keeps
rendering through every live edit; only an IL apply or a Share_Link load that drops a required tag
falls back to the existing plain indicator list. `plantPanel.ts` calls `mimicSupported` once per
render and swaps between a `<div class="rs-plant__mimic">` (its `innerHTML` set to
`renderMimicSvg`'s self-generated, non-user-controlled SVG string) and the existing
`<ul class="rs-plant__list">`.

### 5. `src/ui/session.ts` (extended)

```typescript
export interface BypassEntry {
  /** Canonical ordinal — see "Bypass overlay addressing" below. */
  readonly contactIndex: number;
  readonly ref: TagRef;
}

export interface SessionState {
  // ...existing fields unchanged...
  /** Present once the user has edited, applied IL, or loaded a Share_Link. */
  readonly activeCircuit?: { readonly program: Program; readonly invariant: Invariant };
  /** Keyed by rung id, so it is untouched by MOVE_RUNG (Req 2.6). */
  readonly bypassOverlay: ReadonlyMap<string, readonly BypassEntry[]>;
}

export type SessionCommand =
  | /* ...existing members... */
  | { readonly type: 'CYCLE_CONTACT'; readonly rungId: string; readonly contactIndex: number }
  | { readonly type: 'RESTORE_BYPASS'; readonly rungId: string; readonly contactIndex: number }
  | { readonly type: 'MOVE_RUNG'; readonly rungId: string; readonly direction: 'UP' | 'DOWN' }
  | { readonly type: 'APPLY_IL'; readonly text: string }
  | { readonly type: 'RESET_EDITS' }
  | {
      readonly type: 'LOAD_CIRCUIT';
      readonly program: Program;
      readonly invariant: Invariant;
      readonly markModified: boolean;
    }
  | { readonly type: 'SHARE_LINK_ERROR'; readonly message: string }
  | {
      readonly type: 'LOAD_FMEA_TRACE';
      readonly trace: CounterexampleTrace;
      readonly label: string;
    };

/** The Program/Invariant every panel renders: `activeCircuit` if present, else the Preset's. */
export function activeProgram(state: SessionState, preset: Preset): Program;
export function activeInvariant(state: SessionState, preset: Preset): Invariant;
/** "MODIFIED" iff `activeCircuit` is present, else `preset.meta.title`. */
export function presetBadgeText(state: SessionState, preset: Preset): string;
```

`activeProgram`/`activeInvariant` are the single integration seam: every existing call site that
currently reads `preset.faulty`/`preset.fixed`/`preset.invariant` directly (`app.ts`, `bezel.ts`,
`plantPanel.ts`) switches to these two selectors so a live edit, an applied IL, or a loaded
Share_Link is visible everywhere without each panel re-deriving "what's active" itself.
`TimelineSource` gains one member, `'FMEA'`, handled by `selectBlameReadout` exactly like
`'FUZZ'` (`analyzeBlame(timeline.steps, invariant)`).

Every one of the new commands above funnels into `RUN_VERIFY`-equivalent behavior: after
computing the new `activeCircuit` (and, for `CYCLE_CONTACT`/`RESTORE_BYPASS`/`MOVE_RUNG`/
`APPLY_IL`, setting `activeCircuit` and clearing it only on `RESET_EDITS`/`SELECT_PRESET`), the
reducer runs `verifyProgramBFS` on the result exactly as `RUN_VERIFY` does today and stores the
receipt/trace the same way, satisfying Req 1.6/1.9/2.7/4.5. `RESET_EDITS` clears `activeCircuit`
and `bypassOverlay` and restores the Preset's own stored result if one exists (same approach
`applyToggleFix` already uses for `ensureResult`).

#### Bypass overlay addressing

A bypassed contact is not drawn as a normal contact box, so toggling it (BYPASS → XIC) is a
different click target (a ghost wire) than cycling it (XIC → XIO → BYPASS), which is why there
are two commands. The overlay stores, per rung id, a list of `{ contactIndex, ref }` where
`contactIndex` is a **canonical** ordinal: the left-to-right, depth-first position the contact
would have if every bypass currently active on that rung were undone. This is the same ordinal
convention `ladderLayout.ts` already assigns via its `ctx.nextContact` counter, just computed
against the fully-restored tree instead of the currently-displayed one, so multiple simultaneous
bypasses on one rung restore to the right slot regardless of the order they are undone in:

- **Bypass** (`CYCLE_CONTACT` reaching the BYPASS step): the click reports the contact's
  *displayed* ordinal `d` (today's `ladderLayout` numbering, which already excludes other
  bypassed contacts on the rung). Its canonical ordinal `c` is found by repeatedly adding back
  the already-bypassed entries at or below the running estimate: `c₀ = d`; `cᵢ₊₁ = d +
  |{entries with contactIndex ≤ cᵢ}|`, iterated to a fixed point (bypass counts per rung are
  single digits, so this converges in at most a few steps). Store `{ contactIndex: c, ref }` and
  remove the contact from the tree at displayed ordinal `d`.
- **Restore** (`RESTORE_BYPASS`): given the entry's canonical ordinal `c`, the displayed
  insertion ordinal is `c - |{other entries on this rung with contactIndex < c}|` (the other
  still-bypassed entries are not in the displayed tree, so they do not count). Walk the rung's
  current network left to right, depth-first, and splice a fresh `{ type: 'contact', contact: {
  kind: 'XIC', ref } }` into whichever `SeriesPath.elements` array holds that displayed position
  (append at the end of that array if the position is past its last element).

`MOVE_RUNG` only swaps two entries of `Program.rungs`; because the overlay map is keyed by
`rung.id`, not by array index, it needs no bookkeeping at all to "survive" a reorder.

### 6. `src/ui/ladderLayout.ts` / `src/ui/ladderRenderer.ts` (extended)

- `computeLadderLayout` takes an optional `bypassOverlay: ReadonlyMap<string, readonly
  BypassEntry[]>`. For each rung with overlay entries it splices a `kind: 'ghost'` `SymbolBox`
  (same box metrics as a contact box) at each entry's current displayed ordinal, carrying the
  entry's `ref` so the renderer can label it.
- `drawLadder` draws `ghost` boxes as a dashed outline with the tag label and no mnemonic glyph
  (Req 1.4); `drawLadder` also takes an optional `highlightedRungIndex` (distinct from `blame`)
  for the blame-click outline (Req 8.1).
- A new `wireLadderClick` (sibling of the existing `wireLadderHover`, reusing its pointer→layout
  coordinate mapping and an extended `hitTestSymbolBox` that also matches ghost boxes) reports
  `{ kind: 'contact' | 'ghost'; rungId; contactIndex }` on click, which `app.ts` turns into
  `CYCLE_CONTACT` or `RESTORE_BYPASS`.
- Two small `<button>` elements per rung (▲/▼, Req 2.1), built and positioned by `app.ts` in the
  ladder panel's label gutter (plain DOM, not canvas-drawn, so no new hit-testing geometry is
  needed), dispatch `MOVE_RUNG`; `app.ts` disables the top rung's ▲ and the bottom rung's ▼ (Req
  2.4, 2.5).

### 7. `src/ui/diagnosticStrip.ts` (extended)

- A fifth compact panel, "SENSOR FAULT SWEEP (FMEA)": a button that calls `runFmeaSweep` with the
  active Program/Invariant and renders one row per `FaultMatrixRow` (input, stuck, verdict,
  depth; `wiringGuidance` shown under VIOLATION rows, Req 6.3). A click on a VIOLATION row invokes
  an `onLoadFmeaTrace` callback (`app.ts` dispatches `LOAD_FMEA_TRACE`); SAFE/BOUNDED_SAFE rows
  are not clickable (Req 6.5). The panel keeps its last results but adds a `stale` class when the
  active Circuit changes after a sweep (Req 6.6), compared by `activeCircuit`/`preset`/`variant`
  identity, not by re-running the sweep.
- The existing Blame_Readout `<li>` lines gain `data-rung-index`/`data-tag` and a click handler
  that calls a new `onBlameRungClick(rungIndex, tag)` prop (only when `readout.kind === 'BLAME'`
  and the entry's `rungIndex >= 0`); the currently-clicked line gets a `--selected` class driven
  by a new `clickedRungIndex` prop on `DiagnosticStripView`.

### 8. `src/crt/renderer.ts` (extended)

- `CrtView` gains an optional `highlightedChannelTag?: string`; the channel-label and waveform
  draw step outlines/glows that one row distinctly (Req 8.2) when its `tag` matches.
- The FMEA trace label (Req 6.4, "input name and stuck value") is plain text in the existing
  scrubber readout area (`app.ts`), not a canvas change.

### 9. `src/ui/app.ts` (extended)

Owns all new DOM wiring and orchestration that does not belong in a pure module:

- The IL Drawer: a collapsible `<section>` with a `<textarea>` seeded from
  `serializeCircuitToIl(activeProgram(...), activeInvariant(...))`, refreshed whenever
  `session.activeCircuit` (or the Preset/variant) changes, and an Apply button that calls
  `parseIlToCircuit` and dispatches `APPLY_IL` on success or shows every `IlError` (line + message)
  inline on failure without touching the session (Req 4.6).
- Reorder buttons, contact/ghost click dispatch, and the Reset button (shown exactly while
  `session.activeCircuit !== undefined`, Req 1.8).
- "Copy Proof Link": builds `encodeShareHash(activeProgram, activeInvariant)`, writes it via
  `history.replaceState` and `navigator.clipboard.writeText`, falling back to a selectable
  `<input readonly>` on rejection or absence of the Clipboard API (Req 9.5).
- Startup Share_Link decode and the bad-hash fallback described under `shareUrl.ts` above.
- Blame-click cross-highlight: a local `clickedRungIndex` (and the CRT's `highlightedChannelTag`
  derived from that rung's output target) toggled by `onBlameRungClick`, cleared automatically
  whenever `session.activeTimeline` changes identity (the same subscription branch that already
  resets the Timeline_Controller on every Circuit/counterexample/Preset change, Req 8.5).

### 10. `src/ui/plantPanel.ts` (extended)

Calls `mimicSupported`/`renderMimicSvg` as described under `plantMimic.ts`; otherwise unchanged.

## Data Models

No changes to `src/plc/types.ts` or `src/verifier/invariant.ts` — `Program`, `Rung`,
`ContactElement`, `SeriesPath`, `Branch`, and `Invariant` are reused exactly as they already
exist. The feature's only new data types are the ones listed in each component above
(`IlResult`, `FaultMatrixRow`, `ShareDecodeResult`, `MimicView`, `BypassEntry`, and the new
`SessionState`/`SessionCommand` members).

## Error Handling

- `iecIl.parseIlToCircuit` and `shareUrl.decodeShareHash` never throw; both return a discriminated
  `ok: false` result with every error found, each carrying a 1-based line number.
- The IL Drawer and the Share_Link startup path each show the parse errors without ever installing
  a partially-built Circuit (the old `activeCircuit`/Preset stays active on failure, Req 4.6, 9.7).
- `fmea.runFmeaSweep` propagates `verifyProgramBFS`'s own `ok: false` (a malformed Invariant/
  Program) by surfacing it the same way `applyRunVerify` already does for `RUN_VERIFY`; this can
  only happen if the caller passes an invalid Circuit, which the UI never does (the active Circuit
  is validated before it is ever installed).
- Every new pure function (`iecIl`, `fmea`, `shareUrl`, `plantMimic`) takes and returns plain,
  readonly data — no exceptions are part of their contracts except `parseIlToCircuit`'s own
  `JSON`-free hand-written tokenizer, which is designed to classify every malformed input as an
  `ok: false` result rather than throw.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of
a system. The five properties below cover the three modules in PBT scope (`iecIl.ts`, `fmea.ts`,
`shareUrl.ts`); the editor, drawer, FMEA panel, mimic, and cross-highlight UI are exercised by
targeted unit tests instead, per the no-heavy-jsdom / PBT-scope constraint for this feature.*

### Property 1: IL round trip

For any valid Program and Invariant (drawn from `validProgramArbitrary` and `invariantArbitrary`,
including nested branches to any depth, empty series paths, and zero-path branches),
`parseIlToCircuit(serializeCircuitToIl(program, invariant))` returns `{ ok: true, program: p2,
invariant: i2 }` where `p2` is deep-equal to `program` and `i2` is deep-equal to `invariant`.

**Validates: Requirements 3.2, 3.3, 3.4, 3.5**

### Property 2: IL serialization determinism

For any valid Program and Invariant, serializing the same Circuit twice — directly, or by parsing
the first serialization and serializing the parsed result again — produces byte-identical
IL_Text.

**Validates: Requirements 3.6, 3.7**

### Property 3: Fault case cardinality and order

For any valid Program with `n` declared inputs, `runFmeaSweep` returns exactly `2n` rows, one per
`(input, stuck)` pair with every declared input appearing exactly twice (stuck-at-0 then
stuck-at-1), in `Program.inputs` declaration order.

**Validates: Requirements 5.1**

### Property 4: Faulted program is a safe, local rewrite

For any valid Program and any Fault_Case naming one of its inputs, `buildFaultedProgram` returns
a Program whose `inputs`, `bits`, `timers`, rung ids, rung order, and every rung's `outputs` are
deep-equal to the original, and in which every remaining contact referencing the faulted input
evaluates to the fixed stuck value — TRUE for every such contact when `stuck === 1` and the
contact is `XIC` (or `stuck === 0` and `XIO`), and the contact is absent or forced FALSE
otherwise — under `stepScanCycle` for any reachable state.

**Validates: Requirements 5.2, 5.3**

### Property 5: Share link round trip

For any valid Program and Invariant, `decodeShareHash(encodeShareHash(program, invariant))`
returns `{ ok: true, program: p2, invariant: i2 }` where `p2` is deep-equal to `program` and `i2`
is deep-equal to `invariant`.

**Validates: Requirements 9.1, 9.2, 9.3**

## Testing Strategy

- **Property tests** (`fast-check`, ≥100 runs, tagged `Feature: live-editor-fmea, Property N: ...`)
  cover the five properties above, reusing `tests/arbitraries.ts`'s existing `validProgramArbitrary`
  / `invariantArbitrary` / `networkArbitrary` (already generating nested branches, empty series
  paths, and zero-path branches) plus one new small arbitrary for `FaultCase` (an input name
  drawn from the Program's own `inputs` list, paired with `0 | 1`).
- **Unit/example tests** cover: IL syntax errors with their exact line numbers (Req 3.8, 3.9),
  validation-error forwarding (Req 3.10), `wiringGuidance` text content (Req 5.7, 5.8), the FMEA
  500 ms-per-case budget (reusing the existing `perf` project pattern from
  `tests/presets/presets.test.ts`), the session reducer transitions for contact cycling, bypass
  overlay bookkeeping (including the multi-bypass canonical-ordinal math), rung reorder, Reset,
  `LOAD_CIRCUIT`/`LOAD_FMEA_TRACE`, `mimicSupported`'s per-preset fallback, and
  `renderMimicSvg`'s own determinism (identical view → identical string, Req 7.9) as a plain
  example assertion rather than a design Correctness Property.
- No new jsdom-heavy DOM test files: `app.ts`/`ladderRenderer.ts`/`diagnosticStrip.ts`/
  `plantPanel.ts` wiring is covered by extending existing lightweight DOM fixtures only where a
  current test file already does so (`tests/ui/*.test.ts`), not by new full-page integration
  suites.

## Implementation Notes

Deviations from the sections above, made while implementing and kept deliberately small:

- **Bypass bookkeeping.** `SessionState.activeCircuit` is `{ program, shadow, bypassed, invariant }`.
  `shadow` is the Program with bypassed contacts still in place, `bypassed` maps rung id to a set of
  canonical contact ordinals, and `program` is `shadow` with those contacts removed (what the
  Verifier, IL, and panels use). This replaces the canonical-ordinal fixed-point math and the
  separate `RESTORE_BYPASS` command: `CYCLE_CONTACT` on a ghost returns it to XIC, and
  `computeLadderLayout` takes the shadow plus `bypassed` to draw the ghost boxes.
- **`LOAD_CIRCUIT`** has no `markModified` flag. The reducer selects the matching Preset Variant
  when the circuit digest and rendered Invariant equal one, and installs an edited Circuit otherwise.
- **FMEA results** are `FmeaResult` (`ok: true` with rows, or `ok: false` with validator errors),
  and rows carry `elapsedMs`. The FMEA timeline stores the faulted Program and a label
  (`ActiveTimeline.program` / `label`) so the ladder, CRT, and mimic show the circuit the
  counterexample came from.
- **Badge, Reset, and Copy Proof Link** live in the Bezel (`BezelEditCallbacks`), the IL drawer in
  the Ladder panel, and the ▲/▼ buttons are DOM overlays positioned from the layout.
- **Edited-circuit results** are stored under `<preset>:<variant>:MODIFIED` (`activeResultKey`).
