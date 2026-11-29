/** Collects every TagRef in a series path, left to right, depth first. */
function collectRefs(path, out) {
	for (const element of path.elements) collectElementRefs(element, out);
}
function collectElementRefs(element, out) {
	if (element.type === "contact") {
		out.push(element.contact.ref);
		return;
	}
	for (const path of element.branch.paths) collectRefs(path, out);
}
function formatRef(ref) {
	return ref.sort === "tag" ? ref.name : `${ref.name}.${ref.status}`;
}
/**
* Validates a Program. Returns `{ valid: true }` or `{ valid: false, errors }` with a
* non-empty error list. Multiple Rungs writing the same bit tag (dual coils) are accepted.
*/
function validateProgram(program) {
	const errors = [];
	const inputCount = program.inputs.length;
	if (inputCount > 8) errors.push({
		code: "TOO_MANY_INPUTS",
		message: `Program declares ${inputCount} input tags; the limit is 8.`
	});
	const declared = /* @__PURE__ */ new Set();
	const reportedDuplicates = /* @__PURE__ */ new Set();
	const allNames = [
		...program.inputs,
		...program.bits,
		...program.timers.map((t) => t.name)
	];
	for (const name of allNames) if (declared.has(name)) {
		if (!reportedDuplicates.has(name)) {
			reportedDuplicates.add(name);
			errors.push({
				code: "DUPLICATE_TAG",
				tag: name,
				message: `Tag "${name}" is declared more than once.`
			});
		}
	} else declared.add(name);
	for (const timer of program.timers) if (!Number.isInteger(timer.preset) || timer.preset <= 0) errors.push({
		code: "INVALID_TIMER_PRESET",
		tag: timer.name,
		message: `Timer "${timer.name}" has preset ${String(timer.preset)}; the preset must be a positive integer.`
	});
	const inputSet = new Set(program.inputs);
	const bitSet = new Set(program.bits);
	const timerSet = new Set(program.timers.map((t) => t.name));
	const seenRungIds = /* @__PURE__ */ new Set();
	const reportedRungIds = /* @__PURE__ */ new Set();
	for (const rung of program.rungs) {
		if (seenRungIds.has(rung.id)) {
			if (!reportedRungIds.has(rung.id)) {
				reportedRungIds.add(rung.id);
				errors.push({
					code: "DUPLICATE_RUNG_ID",
					rungId: rung.id,
					message: `Rung id "${rung.id}" is used by more than one rung.`
				});
			}
		} else seenRungIds.add(rung.id);
		const refs = [];
		collectRefs(rung.network.path, refs);
		for (const ref of refs) if (!(ref.sort === "tag" ? inputSet.has(ref.name) || bitSet.has(ref.name) : timerSet.has(ref.name))) errors.push({
			code: "UNKNOWN_TAG",
			rungId: rung.id,
			tag: ref.name,
			message: `Rung "${rung.id}" contact references undeclared tag "${formatRef(ref)}".`
		});
		if (rung.outputs.length === 0) errors.push({
			code: "EMPTY_OUTPUT",
			rungId: rung.id,
			message: `Rung "${rung.id}" has no output instructions.`
		});
		for (const output of rung.outputs) {
			if (output.op === "TON") {
				if (!timerSet.has(output.timer)) errors.push({
					code: "UNKNOWN_TAG",
					rungId: rung.id,
					tag: output.timer,
					message: `Rung "${rung.id}" TON references undeclared timer "${output.timer}".`
				});
				continue;
			}
			const target = output.target;
			if (inputSet.has(target) || timerSet.has(target)) {
				const kind = inputSet.has(target) ? "input tag" : "timer";
				errors.push({
					code: "WRITE_TO_READONLY",
					rungId: rung.id,
					tag: target,
					message: `Rung "${rung.id}" ${output.op} writes read-only ${kind} "${target}".`
				});
			} else if (!bitSet.has(target)) errors.push({
				code: "UNKNOWN_TAG",
				rungId: rung.id,
				tag: target,
				message: `Rung "${rung.id}" ${output.op} references undeclared tag "${target}".`
			});
		}
	}
	return errors.length === 0 ? { valid: true } : {
		valid: false,
		errors
	};
}
// src/verifier/invariant.ts
function hasOwn$1(record, key) {
	return Object.prototype.hasOwnProperty.call(record, key);
}
/** Display name of a TagRef: `Tag` or `Timer.STATUS`. */
function formatTagRef(ref) {
	return ref.sort === "tag" ? ref.name : `${ref.name}.${ref.status}`;
}
/**
* Reads a TagRef from a PLC_State. Plain tags resolve against the input image first,
* then the bit tags, matching the scan-cycle evaluator. Throws naming the tag if absent.
*/
function readRef$1(state, ref) {
	if (ref.sort === "timer") {
		if (!hasOwn$1(state.timers, ref.name)) throw new Error(`Invariant references unknown timer "${ref.name}".`);
		const timer = state.timers[ref.name];
		if (timer === void 0) throw new Error(`Invariant references unknown timer "${ref.name}".`);
		return timer[ref.status];
	}
	if (hasOwn$1(state.inputImage, ref.name)) {
		const v = state.inputImage[ref.name];
		if (v !== void 0) return v;
	}
	if (hasOwn$1(state.bits, ref.name)) {
		const v = state.bits[ref.name];
		if (v !== void 0) return v;
	}
	throw new Error(`Invariant references unknown tag "${ref.name}".`);
}
/** Evaluates an Invariant against a PLC_State with standard boolean semantics (Req 7.2, 7.5). */
function evaluateInvariant(inv, state) {
	switch (inv.node) {
		case "ref": return readRef$1(state, inv.ref) === 1;
		case "and":
			for (const op of inv.operands) if (!evaluateInvariant(op, state)) return false;
			return true;
		case "or":
			for (const op of inv.operands) if (evaluateInvariant(op, state)) return true;
			return false;
		case "mutex": {
			let trueCount = 0;
			for (const op of inv.operands) if (evaluateInvariant(op, state)) {
				trueCount += 1;
				if (trueCount > 1) return false;
			}
			return true;
		}
		case "not": return !evaluateInvariant(inv.operand, state);
		case "implies": return !evaluateInvariant(inv.left, state) || evaluateInvariant(inv.right, state);
	}
}
/**
* Renders an Invariant as a human-readable string using tag names and the operator
* names AND, OR, NOT, IMPLIES, MUTEX (Req 7.4). Operators use prefix call syntax,
* e.g. `NOT(AND(Motor_Fwd, Motor_Rev))`, so the rendering is unambiguous for any arity.
*/
function renderInvariant(inv) {
	switch (inv.node) {
		case "ref": return formatTagRef(inv.ref);
		case "and": return `AND(${inv.operands.map(renderInvariant).join(", ")})`;
		case "or": return `OR(${inv.operands.map(renderInvariant).join(", ")})`;
		case "mutex": return `MUTEX(${inv.operands.map(renderInvariant).join(", ")})`;
		case "not": return `NOT(${renderInvariant(inv.operand)})`;
		case "implies": return `IMPLIES(${renderInvariant(inv.left)}, ${renderInvariant(inv.right)})`;
	}
}
function collectTagRefs(inv, out) {
	switch (inv.node) {
		case "ref":
			out.push(inv.ref);
			return;
		case "and":
		case "or":
		case "mutex":
			for (const op of inv.operands) collectTagRefs(op, out);
			return;
		case "not":
			collectTagRefs(inv.operand, out);
			return;
		case "implies":
			collectTagRefs(inv.left, out);
			collectTagRefs(inv.right, out);
			return;
	}
}
/**
* Distinct TagRefs referenced by an Invariant, in first-occurrence order
* (left to right, depth first). Used by the Blame_Analyzer.
*/
function invariantTagRefs(inv) {
	const all = [];
	collectTagRefs(inv, all);
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const ref of all) {
		const key = `${ref.sort}:${formatTagRef(ref)}`;
		if (!seen.has(key)) {
			seen.add(key);
			out.push(ref);
		}
	}
	return out;
}
/**
* Checks that every TagRef in the Invariant names a declared tag of the Program (Req 7.3).
* Plain refs must name an input or bit tag; timer refs must name a declared Timer.
* Each unknown reference is reported once as `UNKNOWN_TAG`, in first-occurrence order.
*/
function validateInvariant(program, inv) {
	const tagSet = /* @__PURE__ */ new Set([...program.inputs, ...program.bits]);
	const timerSet = new Set(program.timers.map((t) => t.name));
	const errors = [];
	for (const ref of invariantTagRefs(inv)) if (!(ref.sort === "tag" ? tagSet.has(ref.name) : timerSet.has(ref.name))) errors.push({
		code: "UNKNOWN_TAG",
		tag: ref.name,
		message: `Invariant references undeclared tag "${formatTagRef(ref)}".`
	});
	return errors.length === 0 ? { valid: true } : {
		valid: false,
		errors
	};
}
// src/plc/iecIl.ts
var INDENT = "  ";
function emitSeries(path, depth, out) {
	const pad = INDENT.repeat(depth);
	if (path.elements.length === 0) {
		out.push(`${pad}LD TRUE`);
		return;
	}
	path.elements.forEach((element, index) => {
		if (element.type === "contact") {
			const { kind, ref } = element.contact;
			const mnemonic = index === 0 ? kind === "XIC" ? "LD" : "LDN" : kind === "XIC" ? "AND" : "ANDN";
			out.push(`${pad}${mnemonic} ${formatTagRef(ref)}`);
		} else {
			out.push(`${pad}AND(`);
			emitBranchBody(element.branch.paths, depth + 1, out);
			out.push(`${pad})`);
		}
	});
}
function emitBranchBody(paths, depth, out) {
	const pad = INDENT.repeat(depth);
	const [first, ...rest] = paths;
	if (first === void 0) {
		out.push(`${pad}LD FALSE`);
		return;
	}
	emitSeries(first, depth, out);
	for (const path of rest) {
		const only = path.elements.length === 1 ? path.elements[0] : void 0;
		if (path.elements.length === 0) out.push(`${pad}OR TRUE`);
		else if (only !== void 0 && only.type === "contact") out.push(`${pad}${only.contact.kind === "XIC" ? "OR" : "ORN"} ${formatTagRef(only.contact.ref)}`);
		else {
			out.push(`${pad}OR(`);
			emitSeries(path, depth + 1, out);
			out.push(`${pad})`);
		}
	}
}
function emitOutput(output) {
	switch (output.op) {
		case "OTE": return `${INDENT}ST ${output.target}`;
		case "OTL": return `${INDENT}S ${output.target}`;
		case "OTU": return `${INDENT}R ${output.target}`;
		case "TON": return `${INDENT}TON ${output.timer}`;
	}
}
/** Serializes a Circuit to IL text. Deterministic; never fails (Req 3.1, 3.2, 3.6, 3.7). */
function serializeCircuitToIl(program, invariant) {
	const out = [];
	if (program.inputs.length > 0) out.push(`INPUTS ${program.inputs.join(", ")}`);
	if (program.bits.length > 0) out.push(`BITS ${program.bits.join(", ")}`);
	if (program.timers.length > 0) out.push(`TIMERS ${program.timers.map((t) => `${t.name}=${String(t.preset)}`).join(", ")}`);
	for (const rung of program.rungs) {
		out.push(`RUNG ${rung.id}`);
		emitSeries(rung.network.path, 1, out);
		for (const output of rung.outputs) out.push(emitOutput(output));
	}
	out.push(`INVARIANT ${renderInvariant(invariant)}`);
	return `${out.join("\n")}\n`;
}
var IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
var TIMER_REF = /^([A-Za-z_][A-Za-z0-9_]*)\.(EN|TT|DN)$/;
var PRESET = /^[+-]?\d+(?:\.\d+)?$/;
var MNEMONIC = /^(\)|[A-Za-z]+\(?)(?:\s+(.*))?$/;
var KNOWN_MNEMONICS = /* @__PURE__ */ new Set([
	"INPUTS",
	"BITS",
	"TIMERS",
	"RUNG",
	"INVARIANT",
	"LD",
	"LDN",
	"AND",
	"ANDN",
	"OR",
	"ORN",
	"AND(",
	"OR(",
	")",
	"ST",
	"S",
	"R",
	"TON"
]);
var Errors = class {
	list = [];
	add(line, message) {
		this.list.push({
			line,
			message
		});
	}
};
function lex(text, errors) {
	const toks = [];
	const lines = text.split(/\r\n|\r|\n/);
	lines.forEach((raw, i) => {
		const line = i + 1;
		const trimmed = raw.trim();
		if (trimmed === "") return;
		const m = MNEMONIC.exec(trimmed);
		const mn = m === null ? trimmed.split(/\s+/)[0] ?? trimmed : (m[1] ?? "").toUpperCase();
		if (m === null || !KNOWN_MNEMONICS.has(mn)) {
			errors.add(line, `Unknown instruction "${m === null ? mn : m[1] ?? mn}".`);
			return;
		}
		toks.push({
			line,
			mn,
			arg: (m[2] ?? "").trim()
		});
	});
	return {
		toks,
		lineCount: lines.length
	};
}
function parseRef(tok, errors) {
	const arg = tok.arg;
	if (arg === "TRUE" || arg === "FALSE") {
		errors.add(tok.line, `RESERVED_NAME: "${arg}" cannot be used as a tag in ${tok.mn}.`);
		return;
	}
	const timer = TIMER_REF.exec(arg);
	if (timer !== null) return {
		sort: "timer",
		name: timer[1] ?? "",
		status: timer[2] ?? "EN"
	};
	if (IDENT.test(arg)) return {
		sort: "tag",
		name: arg
	};
	errors.add(tok.line, arg === "" ? `${tok.mn} is missing its operand.` : `Malformed operand "${arg}" for ${tok.mn}.`);
}
function parseName(tok, what, errors) {
	if (tok.arg === "TRUE" || tok.arg === "FALSE") {
		errors.add(tok.line, `RESERVED_NAME: "${tok.arg}" cannot be used as ${what}.`);
		return;
	}
	if (!IDENT.test(tok.arg)) {
		errors.add(tok.line, tok.arg === "" ? `${tok.mn} is missing ${what}.` : `Malformed ${what} "${tok.arg}".`);
		return;
	}
	return tok.arg;
}
function parseNameList(tok, errors) {
	if (tok.arg === "") {
		errors.add(tok.line, `${tok.mn} declaration lists no names.`);
		return;
	}
	const names = [];
	let ok = true;
	for (const part of tok.arg.split(",")) {
		const name = part.trim();
		if (name === "TRUE" || name === "FALSE") {
			errors.add(tok.line, `RESERVED_NAME: "${name}" cannot be declared in ${tok.mn}.`);
			ok = false;
		} else if (!IDENT.test(name)) {
			errors.add(tok.line, `Malformed name "${name}" in ${tok.mn} declaration.`);
			ok = false;
		} else names.push(name);
	}
	return ok ? names : void 0;
}
function parseTimerList(tok, errors) {
	if (tok.arg === "") {
		errors.add(tok.line, "TIMERS declaration lists no timers.");
		return;
	}
	const timers = [];
	let ok = true;
	for (const part of tok.arg.split(",")) {
		const item = part.trim();
		const eq = item.indexOf("=");
		const name = (eq < 0 ? item : item.slice(0, eq)).trim();
		const preset = eq < 0 ? "" : item.slice(eq + 1).trim();
		if (name === "TRUE" || name === "FALSE") {
			errors.add(tok.line, `RESERVED_NAME: "${name}" cannot be declared in TIMERS.`);
			ok = false;
		} else if (!IDENT.test(name) || !PRESET.test(preset)) {
			errors.add(tok.line, `Malformed timer declaration "${item}"; expected Name=preset.`);
			ok = false;
		} else timers.push({
			name,
			preset: Number(preset)
		});
	}
	return ok ? timers : void 0;
}
var INVARIANT_OPERATORS = /* @__PURE__ */ new Set([
	"AND",
	"OR",
	"MUTEX",
	"NOT",
	"IMPLIES"
]);
/** Recursive-descent reader for exactly the `renderInvariant` prefix-call grammar. */
function parseInvariantText(tok, errors) {
	const src = tok.arg;
	let pos = 0;
	let failed = false;
	const fail = (message) => {
		if (!failed) errors.add(tok.line, message);
		failed = true;
	};
	const skipSpace = () => {
		while (pos < src.length && src[pos] === " ") pos += 1;
	};
	const readWord = () => {
		const start = pos;
		while (pos < src.length && /[A-Za-z0-9_.]/.test(src[pos] ?? "")) pos += 1;
		return src.slice(start, pos);
	};
	const parseExpr = () => {
		skipSpace();
		const word = readWord();
		if (word === "") return fail(`Invariant: unexpected "${src[pos] ?? "end of line"}" at column ${String(pos + 1)}.`);
		if (src[pos] === "(" && INVARIANT_OPERATORS.has(word)) {
			pos += 1;
			const args = [];
			skipSpace();
			if (src[pos] !== ")") for (;;) {
				const arg = parseExpr();
				if (arg === void 0) return void 0;
				args.push(arg);
				skipSpace();
				if (src[pos] === ",") {
					pos += 1;
					continue;
				}
				break;
			}
			skipSpace();
			if (src[pos] !== ")") return fail(`Invariant: expected ")" to close ${word}( at column ${String(pos + 1)}.`);
			pos += 1;
			if (word === "NOT") {
				const [operand] = args;
				if (args.length !== 1 || operand === void 0) return fail("Invariant: NOT takes exactly one operand.");
				return {
					node: "not",
					operand
				};
			}
			if (word === "IMPLIES") {
				const [left, right] = args;
				if (args.length !== 2 || left === void 0 || right === void 0) return fail("Invariant: IMPLIES takes exactly two operands.");
				return {
					node: "implies",
					left,
					right
				};
			}
			return {
				node: word === "AND" ? "and" : word === "OR" ? "or" : "mutex",
				operands: args
			};
		}
		const timer = TIMER_REF.exec(word);
		if (timer !== null) return {
			node: "ref",
			ref: {
				sort: "timer",
				name: timer[1] ?? "",
				status: timer[2] ?? "EN"
			}
		};
		if (!IDENT.test(word)) return fail(`Invariant: malformed tag "${word}".`);
		return {
			node: "ref",
			ref: {
				sort: "tag",
				name: word
			}
		};
	};
	const result = parseExpr();
	if (result === void 0) return void 0;
	skipSpace();
	if (pos < src.length) return fail(`Invariant: unexpected "${src.slice(pos)}" after expression.`);
	return result;
}
/** Cursor over the instruction tokens of one rung block. */
var Cursor = class {
	toks;
	endLine;
	i = 0;
	constructor(toks, endLine) {
		this.toks = toks;
		this.endLine = endLine;
	}
	peek() {
		return this.toks[this.i];
	}
	next() {
		const t = this.toks[this.i];
		if (t !== void 0) this.i += 1;
		return t;
	}
};
function noArg(tok, errors) {
	if (tok.arg !== "") errors.add(tok.line, `Unexpected text "${tok.arg}" after ${tok.mn}.`);
}
function contactElement(kind, ref) {
	return {
		type: "contact",
		contact: {
			kind,
			ref
		}
	};
}
/** Parses items until a token that cannot continue a series. */
function parseSeries(cur, errors) {
	const elements = [];
	let empty = false;
	let first = true;
	for (;;) {
		const tok = cur.peek();
		if (tok === void 0) break;
		const isLoad = tok.mn === "LD" || tok.mn === "LDN";
		const isAnd = tok.mn === "AND" || tok.mn === "ANDN";
		if (!isLoad && !isAnd && tok.mn !== "AND(") break;
		if (tok.mn === "LD" && tok.arg === "FALSE" && first) break;
		cur.next();
		if (empty) errors.add(tok.line, `${tok.mn} cannot follow "LD TRUE", which is a complete empty path.`);
		if (isLoad && !first) errors.add(tok.line, `${tok.mn} is only valid at the start of a series; use AND/ANDN here.`);
		if (isAnd && first) errors.add(tok.line, `${tok.mn} needs a preceding LD/LDN or AND( in this series.`);
		if (tok.mn === "AND(") {
			noArg(tok, errors);
			elements.push({
				type: "branch",
				branch: { paths: parseBranchBody(cur, tok, errors) }
			});
		} else if (tok.mn === "LD" && tok.arg === "TRUE") {
			if (!first) errors.add(tok.line, "LD TRUE is only valid as the first instruction of a series.");
			empty = true;
		} else {
			const ref = parseRef(tok, errors);
			if (ref !== void 0) elements.push(contactElement(tok.mn.endsWith("N") ? "XIO" : "XIC", ref));
		}
		first = false;
	}
	if (first && errors.list.length === 0) {
		const next = cur.peek();
		errors.add(next?.line ?? cur.endLine, "Expected LD, LDN or AND( to start a series.");
	}
	return { elements };
}
/** Parses a branch body after its `AND(` and consumes the closing `)`. */
function parseBranchBody(cur, open, errors) {
	const paths = [];
	const head = cur.peek();
	if (head !== void 0 && head.mn === "LD" && head.arg === "FALSE") cur.next();
	else {
		paths.push(parseSeries(cur, errors));
		for (;;) {
			const tok = cur.peek();
			if (tok === void 0) break;
			if (tok.mn === "OR" || tok.mn === "ORN") {
				cur.next();
				if (tok.arg === "TRUE") {
					if (tok.mn === "ORN") errors.add(tok.line, "ORN TRUE is not valid; use OR TRUE for an empty path.");
					paths.push({ elements: [] });
				} else {
					const ref = parseRef(tok, errors);
					paths.push({ elements: ref === void 0 ? [] : [contactElement(tok.mn === "OR" ? "XIC" : "XIO", ref)] });
				}
			} else if (tok.mn === "OR(") {
				cur.next();
				noArg(tok, errors);
				paths.push(parseSeries(cur, errors));
				const close = cur.peek();
				if (close !== void 0 && close.mn === ")") {
					cur.next();
					noArg(close, errors);
				} else errors.add(tok.line, "Unbalanced \"OR(\": missing closing \")\".");
			} else break;
		}
	}
	const close = cur.peek();
	if (close !== void 0 && close.mn === ")") {
		cur.next();
		noArg(close, errors);
	} else errors.add(open.line, "Unbalanced \"AND(\": missing closing \")\".");
	return paths;
}
function parseRungBody(id, headLine, toks, errors) {
	const cur = new Cursor(toks, headLine);
	const path = parseSeries(cur, errors);
	const outputs = [];
	for (let tok = cur.next(); tok !== void 0; tok = cur.next()) if (tok.mn === "ST" || tok.mn === "S" || tok.mn === "R") {
		const target = parseName(tok, "a target tag", errors);
		if (target !== void 0) outputs.push({
			op: tok.mn === "ST" ? "OTE" : tok.mn === "S" ? "OTL" : "OTU",
			target
		});
	} else if (tok.mn === "TON") {
		const timer = parseName(tok, "a timer name", errors);
		if (timer !== void 0) outputs.push({
			op: "TON",
			timer
		});
	} else if (tok.mn === ")") errors.add(tok.line, "Unbalanced \")\": no matching \"AND(\" or \"OR(\".");
	else if (tok.mn === "OR" || tok.mn === "ORN" || tok.mn === "OR(") errors.add(tok.line, `${tok.mn} is only valid inside an "AND(" ... ")" block.`);
	else errors.add(tok.line, `${tok.mn} is not allowed after the outputs of RUNG "${id}" (line ${String(headLine)}).`);
	return {
		id,
		network: { path },
		outputs
	};
}
/** Parses IL text. Trust boundary: validates before returning `ok: true` (Req 3.8-3.10). */
function parseIlToCircuit(text) {
	const errors = new Errors();
	const { toks, lineCount } = lex(text, errors);
	let inputs = [];
	let bits = [];
	let timers = [];
	const seenDecl = /* @__PURE__ */ new Set();
	const blocks = [];
	let current;
	let invariantTok;
	for (const tok of toks) switch (tok.mn) {
		case "INPUTS":
		case "BITS":
		case "TIMERS":
			current = void 0;
			if (blocks.length > 0) errors.add(tok.line, `${tok.mn} declaration must come before the first RUNG.`);
			else if (seenDecl.has(tok.mn)) errors.add(tok.line, `Duplicate ${tok.mn} declaration.`);
			seenDecl.add(tok.mn);
			if (tok.mn === "TIMERS") timers = parseTimerList(tok, errors) ?? timers;
			else {
				const names = parseNameList(tok, errors);
				if (names !== void 0) {
					if (tok.mn === "INPUTS") inputs = names;
					else bits = names;
				}
			}
			break;
		case "RUNG":
			current = {
				id: parseName(tok, "a rung id", errors) ?? "",
				line: tok.line,
				toks: []
			};
			blocks.push(current);
			break;
		case "INVARIANT":
			current = void 0;
			if (invariantTok !== void 0) errors.add(tok.line, "Duplicate INVARIANT line.");
			else invariantTok = tok;
			break;
		default: if (current === void 0) errors.add(tok.line, `${tok.mn} appears outside a RUNG block.`);
		else current.toks.push(tok);
	}
	const rungs = blocks.map((b) => parseRungBody(b.id, b.line, b.toks, errors));
	const invariant = invariantTok === void 0 ? void 0 : parseInvariantText(invariantTok, errors);
	if (invariantTok === void 0) errors.add(Math.max(1, lineCount), "Missing INVARIANT line.");
	if (errors.list.length === 0 && invariant !== void 0) {
		const program = {
			inputs,
			bits,
			timers,
			rungs
		};
		const rungLine = /* @__PURE__ */ new Map();
		for (const b of blocks) rungLine.set(b.id, b.line);
		const programCheck = validateProgram(program);
		if (!programCheck.valid) for (const e of programCheck.errors) {
			const line = e.rungId === void 0 ? 1 : rungLine.get(e.rungId) ?? 1;
			errors.add(line, `${e.code}: ${e.message}`);
		}
		const invariantCheck = validateInvariant(program, invariant);
		if (!invariantCheck.valid) for (const e of invariantCheck.errors) errors.add(invariantTok?.line ?? 1, `${e.code}: ${e.message}`);
		if (errors.list.length === 0) return {
			ok: true,
			program,
			invariant
		};
	}
	return {
		ok: false,
		errors: errors.list.map((error, order) => ({
			error,
			order
		})).sort((a, b) => a.error.line - b.error.line || a.order - b.order).map((entry) => entry.error)
	};
}
// src/presets/registry.ts
function xic(name) {
	return {
		type: "contact",
		contact: {
			kind: "XIC",
			ref: {
				sort: "tag",
				name
			}
		}
	};
}
function xio(name) {
	return {
		type: "contact",
		contact: {
			kind: "XIO",
			ref: {
				sort: "tag",
				name
			}
		}
	};
}
function xicTimer(name, status) {
	return {
		type: "contact",
		contact: {
			kind: "XIC",
			ref: {
				sort: "timer",
				name,
				status
			}
		}
	};
}
/** Parallel branch; each argument is one series path. */
function branch(...paths) {
	return {
		type: "branch",
		branch: { paths: paths.map((elements) => ({ elements })) }
	};
}
function ote(target) {
	return {
		op: "OTE",
		target
	};
}
function otl(target) {
	return {
		op: "OTL",
		target
	};
}
function otu(target) {
	return {
		op: "OTU",
		target
	};
}
function ton(timer) {
	return {
		op: "TON",
		timer
	};
}
function rung(id, elements, outputs) {
	return {
		id,
		network: { path: { elements } },
		outputs
	};
}
function ref(name) {
	return {
		node: "ref",
		ref: {
			sort: "tag",
			name
		}
	};
}
function not(operand) {
	return {
		node: "not",
		operand
	};
}
function implies(left, right) {
	return {
		node: "implies",
		left,
		right
	};
}
/** Recursively freezes plain data (objects and arrays). */
function deepFreeze(value) {
	if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}
var CONVEYOR_INPUTS = [
	"Start_PB",
	"Stop_PB",
	"Jog_PB",
	"Guard_Closed",
	"Jam_Eye"
];
var conveyorFaulty = {
	inputs: CONVEYOR_INPUTS,
	bits: [
		"Run_Seal",
		"Conveyor_Motor",
		"Jam_Alarm"
	],
	timers: [{
		name: "Jam_TMR",
		preset: 3
	}],
	rungs: [
		rung("run_seal", [
			branch([xic("Start_PB")], [xic("Run_Seal")]),
			xio("Stop_PB"),
			xic("Guard_Closed"),
			xio("Jam_Alarm")
		], [ote("Run_Seal")]),
		rung("motor_run", [xic("Run_Seal")], [ote("Conveyor_Motor")]),
		rung("jam_timer", [xic("Jam_Eye"), xic("Conveyor_Motor")], [ton("Jam_TMR")]),
		rung("jam_latch", [xicTimer("Jam_TMR", "DN")], [otl("Jam_Alarm")]),
		rung("jam_reset", [xic("Stop_PB"), xio("Jam_Eye")], [otu("Jam_Alarm")]),
		rung("jog", [xic("Jog_PB")], [ote("Conveyor_Motor")])
	]
};
var conveyorFixed = {
	inputs: CONVEYOR_INPUTS,
	bits: [
		"Run_Seal",
		"Jog_Cmd",
		"Conveyor_Motor",
		"Jam_Alarm"
	],
	timers: [{
		name: "Jam_TMR",
		preset: 3
	}],
	rungs: [
		rung("run_seal", [
			branch([xic("Start_PB")], [xic("Run_Seal")]),
			xio("Stop_PB"),
			xic("Guard_Closed"),
			xio("Jam_Alarm")
		], [ote("Run_Seal")]),
		rung("jog", [xic("Jog_PB"), xio("Run_Seal")], [ote("Jog_Cmd")]),
		rung("motor_run", [
			branch([xic("Run_Seal")], [xic("Jog_Cmd")]),
			xic("Guard_Closed"),
			xio("Jam_Alarm")
		], [ote("Conveyor_Motor")]),
		rung("jam_timer", [xic("Jam_Eye"), xic("Conveyor_Motor")], [ton("Jam_TMR")]),
		rung("jam_latch", [xicTimer("Jam_TMR", "DN")], [otl("Jam_Alarm")]),
		rung("jam_reset", [xic("Stop_PB"), xio("Jam_Eye")], [otu("Jam_Alarm")])
	]
};
/** The belt motor must be off whenever the safety gate is open. */
var conveyorInvariant = implies(not(ref("Guard_Closed")), not(ref("Conveyor_Motor")));
var THERMAL_INPUTS = [
	"Start_PB",
	"Stop_PB",
	"Over_Temp",
	"Trip_Reset"
];
var THERMAL_BITS = [
	"Heat_Seal",
	"Flow_Valve",
	"Heater",
	"Thermal_Trip"
];
var THERMAL_TIMERS = [{
	name: "Purge_TMR",
	preset: 3
}, {
	name: "Preheat_TMR",
	preset: 3
}];
var thermalFaulty = {
	inputs: THERMAL_INPUTS,
	bits: THERMAL_BITS,
	timers: THERMAL_TIMERS,
	rungs: [
		rung("heat_seal", [branch([xic("Start_PB")], [xic("Heat_Seal")]), xio("Stop_PB")], [ote("Heat_Seal")]),
		rung("purge_timer", [xic("Heat_Seal")], [ton("Purge_TMR")]),
		rung("valve_open", [xic("Heat_Seal"), xicTimer("Purge_TMR", "DN")], [ote("Flow_Valve")]),
		rung("preheat_timer", [xic("Flow_Valve")], [ton("Preheat_TMR")]),
		rung("heater_latch", [xicTimer("Preheat_TMR", "DN"), xio("Thermal_Trip")], [otl("Heater")]),
		rung("heater_unlatch", [branch([xic("Thermal_Trip")], [xio("Heat_Seal")])], [otu("Heater")]),
		rung("trip_latch", [xic("Over_Temp")], [otl("Thermal_Trip")]),
		rung("trip_reset", [xic("Trip_Reset"), xio("Over_Temp")], [otu("Thermal_Trip")])
	]
};
var thermalFixed = {
	inputs: THERMAL_INPUTS,
	bits: THERMAL_BITS,
	timers: THERMAL_TIMERS,
	rungs: [
		rung("trip_latch", [xic("Over_Temp")], [otl("Thermal_Trip")]),
		rung("trip_reset", [xic("Trip_Reset"), xio("Over_Temp")], [otu("Thermal_Trip")]),
		rung("heat_seal", [branch([xic("Start_PB")], [xic("Heat_Seal")]), xio("Stop_PB")], [ote("Heat_Seal")]),
		rung("purge_timer", [xic("Heat_Seal")], [ton("Purge_TMR")]),
		rung("valve_open", [xic("Heat_Seal"), xicTimer("Purge_TMR", "DN")], [ote("Flow_Valve")]),
		rung("preheat_timer", [xic("Flow_Valve")], [ton("Preheat_TMR")]),
		rung("heater_latch", [
			xicTimer("Preheat_TMR", "DN"),
			xio("Thermal_Trip"),
			xio("Over_Temp")
		], [otl("Heater")]),
		rung("heater_unlatch", [branch([xic("Over_Temp")], [xic("Thermal_Trip")], [xio("Heat_Seal")])], [otu("Heater")])
	]
};
/** The heater must be off in any scan where the over-temperature switch is closed. */
var thermalInvariant = implies(ref("Over_Temp"), not(ref("Heater")));
var ESTOP_INPUTS = [
	"Start_PB",
	"Stop_PB",
	"E_Stop"
];
var estopFaulty = {
	inputs: ESTOP_INPUTS,
	bits: [
		"Start_Req",
		"Warn_Horn",
		"Motor"
	],
	timers: [{
		name: "Start_TMR",
		preset: 2
	}],
	rungs: [
		rung("start_req", [xic("Start_PB"), xio("E_Stop")], [otl("Start_Req")]),
		rung("stop_req", [xic("Stop_PB")], [otu("Start_Req")]),
		rung("start_delay", [xic("Start_Req"), xio("E_Stop")], [ton("Start_TMR")]),
		rung("warn_horn", [xicTimer("Start_TMR", "TT")], [ote("Warn_Horn")]),
		rung("motor_run", [branch([xicTimer("Start_TMR", "DN")], [xic("Motor")]), xio("Stop_PB")], [ote("Motor")])
	]
};
var estopFixed = {
	inputs: ESTOP_INPUTS,
	bits: [
		"Start_Req",
		"Warn_Horn",
		"Motor"
	],
	timers: [{
		name: "Start_TMR",
		preset: 2
	}],
	rungs: [
		rung("start_req", [
			xic("Start_PB"),
			xio("E_Stop"),
			xio("Motor")
		], [otl("Start_Req")]),
		rung("stop_req", [branch([xic("Stop_PB")], [xic("E_Stop")])], [otu("Start_Req")]),
		rung("start_delay", [xic("Start_Req"), xio("E_Stop")], [ton("Start_TMR")]),
		rung("warn_horn", [xicTimer("Start_TMR", "TT")], [ote("Warn_Horn")]),
		rung("motor_run", [
			branch([xicTimer("Start_TMR", "DN")], [xic("Motor")]),
			xio("Stop_PB"),
			xio("E_Stop")
		], [ote("Motor")]),
		rung("req_consumed", [xic("Motor")], [otu("Start_Req")])
	]
};
/** The motor must be off in any scan where the emergency stop is pressed. */
var estopInvariant = implies(ref("E_Stop"), not(ref("Motor")));
/** Exactly three Presets in fixed order (Req 13.1). Deep-frozen. */
var PRESET_REGISTRY = deepFreeze([
	{
		meta: {
			id: "dual-coil-conveyor-hazard",
			title: "Dual-Coil Conveyor Hazard",
			hazard: "A maintenance jog rung writes a second OTE to the conveyor motor coil at the bottom of the program. Being the last writer each scan, it overrides the guarded run rung.",
			consequence: "Pressing jog with the safety gate open starts the belt, exposing a technician reaching into the conveyor to nip points and entanglement.",
			fix: "Jog sets a request bit that feeds a single Conveyor_Motor coil, which carries the guard-closed and jam permissives for both run and jog."
		},
		faulty: conveyorFaulty,
		fixed: conveyorFixed,
		invariant: conveyorInvariant
	},
	{
		meta: {
			id: "thermal-interlock-race",
			title: "Thermal Interlock Race",
			hazard: "After a seal-in, a 3-scan purge TON, an opened flow valve and a 3-scan preheat TON, the heater is latched ON by a rung scanned before the over-temperature trip latch. It reads last scan's trip bit and has no direct Over_Temp interlock.",
			consequence: "Once the start-up sequence completes (5 scans), the latched heater stays energized in the scan where the vessel goes over temperature, risking element burnout, fluid boiling, or a fire before the stale trip bit drops it out.",
			fix: "Move the trip latch and reset rungs above the start-up sequence, add the raw Over_Temp contact to the heater latch rung, and unlatch the heater on raw Over_Temp after the latch rung."
		},
		faulty: thermalFaulty,
		fixed: thermalFixed,
		invariant: thermalInvariant
	},
	{
		meta: {
			id: "estop-timer-trap",
			title: "E-Stop Timer Trap",
			hazard: "The emergency stop is wired only into the TON start-delay rung. The motor seal-in parallels the timer done contact, and the latched start request survives an E-stop.",
			consequence: "The crusher motor keeps running with the E-stop pressed, and after the E-stop is released it restarts on its own after the warning horn, without anyone pressing start.",
			fix: "Put E_Stop in series with the motor coil, unlatch the start request on E-stop, and consume the request once the motor is sealed in so a restart needs a new start press."
		},
		faulty: estopFaulty,
		fixed: estopFixed,
		invariant: estopInvariant
	}
]);
// src/plc/canonical.ts
/** Locale-independent code-unit comparison, so ordering is identical on every runtime. */
function compareStrings(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}
function isJsonArray(value) {
	return Array.isArray(value);
}
/** Serializes a JsonValue with object keys in sorted order and no whitespace. */
function stringifyCanonical(value) {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`Cannot serialize non-finite number ${String(value)}.`);
		return JSON.stringify(value);
	}
	if (isJsonArray(value)) return `[${value.map(stringifyCanonical).join(",")}]`;
	return `{${Object.keys(value).sort(compareStrings).map((key) => {
		const child = value[key];
		if (child === void 0) throw new Error(`Missing value for key "${key}".`);
		return `${JSON.stringify(key)}:${stringifyCanonical(child)}`;
	}).join(",")}}`;
}
function refToJson(ref) {
	return ref.sort === "tag" ? {
		sort: "tag",
		name: ref.name
	} : {
		sort: "timer",
		name: ref.name,
		status: ref.status
	};
}
function contactToJson(contact) {
	return {
		kind: contact.kind,
		ref: refToJson(contact.ref)
	};
}
function elementToJson(element) {
	return element.type === "contact" ? {
		type: "contact",
		contact: contactToJson(element.contact)
	} : {
		type: "branch",
		branch: { paths: element.branch.paths.map(pathToJson) }
	};
}
function pathToJson(path) {
	return { elements: path.elements.map(elementToJson) };
}
function outputToJson(output) {
	return output.op === "TON" ? {
		op: "TON",
		timer: output.timer
	} : {
		op: output.op,
		target: output.target
	};
}
function rungToJson(rung) {
	return {
		id: rung.id,
		network: { path: pathToJson(rung.network.path) },
		outputs: rung.outputs.map(outputToJson)
	};
}
function compareTimers(a, b) {
	const byName = compareStrings(a.name, b.name);
	return byName !== 0 ? byName : a.preset - b.preset;
}
function programToJson(program) {
	return {
		inputs: [...program.inputs].sort(compareStrings),
		bits: [...program.bits].sort(compareStrings),
		timers: [...program.timers].sort(compareTimers).map((t) => ({
			name: t.name,
			preset: t.preset
		})),
		rungs: program.rungs.map(rungToJson)
	};
}
/**
* Converts a Program to its canonical string. Never mutates the Program.
* Throws only if a Timer preset is not a finite number (not representable in JSON).
*/
function serializeProgram(program) {
	return stringifyCanonical(programToJson(program));
}
// src/plc/sha256.ts
/**
* Synchronous pure-TypeScript SHA-256 (FIPS 180-4).
* No Web Crypto, Node built-ins, or DOM APIs.
*/
var K = [
	0x428a2f98,
	0x71374491,
	0xb5c0fbcf,
	0xe9b5dba5,
	961987163,
	0x59f111f1,
	0x923f82a4,
	0xab1c5ed5,
	0xd807aa98,
	310598401,
	607225278,
	0x550c7dc3,
	0x72be5d74,
	0x80deb1fe,
	0x9bdc06a7,
	0xc19bf174,
	0xe49b69c1,
	0xefbe4786,
	0xfc19dc6,
	604807628,
	770255983,
	0x4a7484aa,
	0x5cb0a9dc,
	0x76f988da,
	0x983e5152,
	0xa831c66d,
	0xb00327c8,
	0xbf597fc7,
	0xc6e00bf3,
	0xd5a79147,
	0x6ca6351,
	338241895,
	666307205,
	773529912,
	0x4d2c6dfc,
	0x53380d13,
	0x650a7354,
	0x766a0abb,
	0x81c2c92e,
	0x92722c85,
	0xa2bfe8a1,
	0xa81a664b,
	0xc24b8b70,
	0xc76c51a3,
	0xd192e819,
	0xd6990624,
	0xf40e3585,
	275423344,
	430227734,
	506948616,
	659060556,
	883997877,
	958139571,
	0x4ed8aa4a,
	0x5b9cca4f,
	0x682e6ff3,
	0x748f82ee,
	0x78a5636f,
	0x84c87814,
	0x8cc70208,
	0x90befffa,
	0xa4506ceb,
	0xbef9a3f7,
	0xc67178f2
];
var H0 = [
	0x6a09e667,
	0xbb67ae85,
	0x3c6ef372,
	0xa54ff53a,
	0x510e527f,
	0x9b05688c,
	528734635,
	0x5be0cd19
];
function rotr(x, n) {
	return x >>> n | x << 32 - n;
}
/** Returns the SHA-256 digest of `bytes` as 64 lowercase hex characters. */
function sha256Hex(bytes) {
	const msgLen = bytes.length;
	const paddedLen = Math.ceil((msgLen + 9) / 64) * 64;
	const padded = new Uint8Array(paddedLen);
	padded.set(bytes);
	padded[msgLen] = 128;
	const bitLenHi = Math.floor(msgLen / 536870912);
	const bitLenLo = msgLen * 8 >>> 0;
	const view = new DataView(padded.buffer);
	view.setUint32(paddedLen - 8, bitLenHi >>> 0, false);
	view.setUint32(paddedLen - 4, bitLenLo, false);
	const h = H0.slice();
	const w = /* @__PURE__ */ new Uint32Array(64);
	for (let offset = 0; offset < paddedLen; offset += 64) {
		for (let t = 0; t < 16; t++) w[t] = view.getUint32(offset + t * 4, false);
		for (let t = 16; t < 64; t++) {
			const w15 = w[t - 15];
			const w2 = w[t - 2];
			const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ w15 >>> 3;
			const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ w2 >>> 10;
			w[t] = w[t - 16] + s0 + w[t - 7] + s1 >>> 0;
		}
		let a = h[0];
		let b = h[1];
		let c = h[2];
		let d = h[3];
		let e = h[4];
		let f = h[5];
		let g = h[6];
		let hh = h[7];
		for (let t = 0; t < 64; t++) {
			const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
			const ch = e & f ^ ~e & g;
			const t1 = hh + S1 + ch + K[t] + w[t] >>> 0;
			const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + (a & b ^ a & c ^ b & c) >>> 0;
			hh = g;
			g = f;
			f = e;
			e = d + t1 >>> 0;
			d = c;
			c = b;
			b = a;
			a = t1 + t2 >>> 0;
		}
		h[0] = h[0] + a >>> 0;
		h[1] = h[1] + b >>> 0;
		h[2] = h[2] + c >>> 0;
		h[3] = h[3] + d >>> 0;
		h[4] = h[4] + e >>> 0;
		h[5] = h[5] + f >>> 0;
		h[6] = h[6] + g >>> 0;
		h[7] = h[7] + hh >>> 0;
	}
	let hex = "";
	for (let i = 0; i < 8; i++) hex += h[i].toString(16).padStart(8, "0");
	return hex;
}
// src/plc/utf8.ts
/**
* Hand-written UTF-8 encoder (no TextEncoder, which is typed in lib.dom).
* Matches WHATWG TextEncoder output: well-formed surrogate pairs become one
* 4-byte sequence; lone surrogates are replaced with U+FFFD.
*/
function utf8Encode(text) {
	const out = [];
	const len = text.length;
	for (let i = 0; i < len; i++) {
		let cp = text.charCodeAt(i);
		if (cp >= 55296 && cp <= 56319) {
			const next = i + 1 < len ? text.charCodeAt(i + 1) : -1;
			if (next >= 56320 && next <= 57343) {
				cp = 65536 + (cp - 55296 << 10) + (next - 56320);
				i++;
			} else cp = 65533;
		} else if (cp >= 56320 && cp <= 57343) cp = 65533;
		if (cp < 128) out.push(cp);
		else if (cp < 2048) out.push(192 | cp >> 6, 128 | cp & 63);
		else if (cp < 65536) out.push(224 | cp >> 12, 128 | cp >> 6 & 63, 128 | cp & 63);
		else out.push(240 | cp >> 18, 128 | cp >> 12 & 63, 128 | cp >> 6 & 63, 128 | cp & 63);
	}
	return Uint8Array.from(out);
}
// src/plc/digest.ts
/**
* Circuit_Digest and per-Program memoization.
*
* `circuitDigest(program) = sha256Hex(utf8Encode(serializeProgram(program)))`.
*
* Programs are treated as immutable values. The validation result, canonical string,
* and digest are cached in a WeakMap keyed by the Program object, so repeated calls
* (for example `stepScanCycle` on every scan) do not re-validate or re-hash. The cache
* never mutates the Program, and entries are collected with the Program.
*
* Pure TypeScript, no DOM, no Node built-ins.
*
* Requirements: 6.5, 6.6, 2.8
*/
var cache = /* @__PURE__ */ new WeakMap();
function entryFor(program) {
	let entry = cache.get(program);
	if (entry === void 0) {
		entry = {};
		cache.set(program, entry);
	}
	return entry;
}
/** Cached `validateProgram` result for this Program object. */
function getValidation(program) {
	const entry = entryFor(program);
	if (entry.validation === void 0) entry.validation = validateProgram(program);
	return entry.validation;
}
/** Cached canonical serialization for this Program object. */
function getCanonical(program) {
	const entry = entryFor(program);
	if (entry.canonical === void 0) entry.canonical = serializeProgram(program);
	return entry.canonical;
}
/** SHA-256 of the UTF-8 canonical serialization, as 64 lowercase hex characters. Cached. */
function circuitDigest(program) {
	const entry = entryFor(program);
	if (entry.digest === void 0) entry.digest = sha256Hex(utf8Encode(getCanonical(program)));
	return entry.digest;
}
// src/plc/batch.ts
/** Lane patterns of input `i < 5` inside one 32-lane word. */
var LOW_INPUT_PATTERN = [
	-0x55555556,
	-858993460,
	-0xf0f0f10,
	-0xff0100,
	-65536
];
function buildSuccessorBatch(spec) {
	const { program, slotCount, inputCount, bitSlot, timerBase, resolve, multipliers } = spec;
	const laneCount = 2 ** inputCount;
	const W = Math.max(1, laneCount >>> 5);
	let nextRow = slotCount;
	const allocRow = () => nextRow++ * W;
	const presetOf = /* @__PURE__ */ new Map();
	for (const t of program.timers) presetOf.set(t.name, t.preset);
	const accRowsOf = /* @__PURE__ */ new Map();
	for (const [name, base] of timerBase) {
		const preset = presetOf.get(name);
		const rowsForTimer = [];
		for (let v = 0; v <= preset; v++) rowsForTimer.push(allocRow());
		accRowsOf.set(base, rowsForTimer);
	}
	const trueRow = allocRow();
	const falseRow = allocRow();
	const passThrough = (off) => () => ({
		off,
		run: null
	});
	/** Series of plain contacts: AND over rows, XIO rows inverted via XOR with -1. */
	const contactSeries = (slots, flips) => {
		if (slots.length === 1 && flips[0] === 0) return passThrough(slots[0] * W);
		const t = allocRow();
		const offs = slots.map((s) => s * W);
		const n = offs.length;
		if (n === 1) {
			const a = offs[0];
			return (rows) => ({
				off: t,
				run: () => {
					for (let w = 0; w < W; w++) rows[t + w] = ~rows[a + w];
				}
			});
		}
		if (n === 2) {
			const a = offs[0];
			const b = offs[1];
			const fa = flips[0];
			const fb = flips[1];
			return (rows) => ({
				off: t,
				run: () => {
					for (let w = 0; w < W; w++) rows[t + w] = (rows[a + w] ^ fa) & (rows[b + w] ^ fb);
				}
			});
		}
		const ol = Int32Array.from(offs);
		const fl = Int32Array.from(flips);
		return (rows) => ({
			off: t,
			run: () => {
				for (let w = 0; w < W; w++) {
					let x = -1;
					for (let i = 0; i < n; i++) x &= rows[ol[i] + w] ^ fl[i];
					rows[t + w] = x;
				}
			}
		});
	};
	/** AND (`isOr` false) or OR (`isOr` true) over child nodes, children run first in order. */
	const fold = (children, isOr) => {
		if (children.length === 1) return children[0];
		const t = allocRow();
		return (rows) => {
			const nodes = children.map((c) => c(rows));
			const runs = nodes.flatMap((nd) => nd.run === null ? [] : [nd.run]);
			const offs = Int32Array.from(nodes.map((nd) => nd.off));
			const n = offs.length;
			return {
				off: t,
				run: () => {
					for (const r of runs) r();
					for (let w = 0; w < W; w++) {
						let x = isOr ? 0 : -1;
						if (isOr) for (let i = 0; i < n; i++) x |= rows[offs[i] + w];
						else for (let i = 0; i < n; i++) x &= rows[offs[i] + w];
						rows[t + w] = x;
					}
				}
			};
		};
	};
	const compilePath = (path) => {
		if (path.elements.length === 0) return passThrough(trueRow);
		const parts = [];
		let slots = [];
		let flips = [];
		const flush = () => {
			if (slots.length > 0) parts.push(contactSeries(slots, flips));
			slots = [];
			flips = [];
		};
		for (const el of path.elements) if (el.type === "contact") {
			slots.push(resolve(el.contact.ref));
			flips.push(el.contact.kind === "XIC" ? 0 : -1);
		} else {
			flush();
			const paths = el.branch.paths;
			parts.push(paths.length === 0 ? passThrough(falseRow) : fold(paths.map(compilePath), true));
		}
		flush();
		return fold(parts, false);
	};
	const firstTempRow = slotCount * W;
	const rungBuilds = program.rungs.map((rung) => {
		const condBuild = compilePath(rung.network.path);
		const hasTon = rung.outputs.some((o) => o.op === "TON");
		const snapshot = rung.outputs.length > 1 || hasTon ? allocRow() : -1;
		const outs = rung.outputs.map((o) => o.op === "TON" ? {
			op: o.op,
			base: timerBase.get(o.timer)
		} : {
			op: o.op,
			base: bitSlot.get(o.target)
		});
		return (rows) => {
			const cond = condBuild(rows);
			let c = cond.off;
			const condRun = cond.run;
			const copyCond = snapshot >= 0 && c < firstTempRow;
			const src = c;
			if (copyCond) c = snapshot;
			const actions = outs.map((o) => {
				const a = o.base * W;
				switch (o.op) {
					case "OTE": return () => {
						for (let w = 0; w < W; w++) rows[a + w] = rows[c + w];
					};
					case "OTL": return () => {
						for (let w = 0; w < W; w++) rows[a + w] = rows[a + w] | rows[c + w];
					};
					case "OTU": return () => {
						for (let w = 0; w < W; w++) rows[a + w] = rows[a + w] & ~rows[c + w];
					};
					case "TON": {
						const tt = a + W;
						const dn = a + 2 * W;
						const acc = accRowsOf.get(o.base);
						const P = acc.length - 1;
						const accP = acc[P];
						const acc0 = acc[0];
						return () => {
							for (let w = 0; w < W; w++) {
								const on = rows[c + w];
								rows[accP + w] = on & (rows[acc[P - 1] + w] | rows[accP + w]);
								for (let v = P - 1; v >= 1; v--) rows[acc[v] + w] = on & rows[acc[v - 1] + w];
								rows[acc0 + w] = ~on;
								const done = on & rows[accP + w];
								rows[a + w] = on;
								rows[tt + w] = on & ~done;
								rows[dn + w] = done;
							}
						};
					}
				}
			});
			const single = actions.length === 1 ? actions[0] : null;
			return () => {
				if (condRun !== null) condRun();
				if (copyCond) for (let w = 0; w < W; w++) rows[c + w] = rows[src + w];
				if (single !== null) single();
				else for (const act of actions) act();
			};
		};
	});
	const rows = new Int32Array(nextRow * W);
	for (let w = 0; w < W; w++) {
		rows[trueRow + w] = -1;
		rows[falseRow + w] = 0;
	}
	for (let i = 0; i < inputCount; i++) for (let w = 0; w < W; w++) rows[i * W + w] = i < 5 ? LOW_INPUT_PATTERN[i] : (w >>> i - 5 & 1) === 1 ? -1 : 0;
	const rungRuns = rungBuilds.map((b) => b(rows));
	const rungCount = rungRuns.length;
	const plainSlots = [];
	const accSlots = [];
	const accRowList = [];
	for (let j = inputCount; j < slotCount; j++) plainSlots.push(j);
	for (const [base, accRows] of accRowsOf) {
		plainSlots.splice(plainSlots.indexOf(base + 3), 1);
		accSlots.push(base + 3);
		accRowList.push(accRows);
	}
	const plain = Int32Array.from(plainSlots);
	const keys = multipliers === null ? null : new Float64Array(W * 32);
	const contribOff = [];
	const contribWeight = [];
	if (multipliers !== null) {
		for (const j of plainSlots) {
			contribOff.push(j * W);
			contribWeight.push(multipliers[j]);
		}
		accSlots.forEach((slot, k) => {
			const accRows = accRowList[k];
			for (let v = 1; v < accRows.length; v++) {
				contribOff.push(accRows[v]);
				contribWeight.push(multipliers[slot] * v);
			}
		});
	}
	const cOff = Int32Array.from(contribOff);
	const cWeight = Float64Array.from(contribWeight);
	const cCount = cOff.length;
	const wordBase = new Float64Array(W);
	function computeKeys(k) {
		k.fill(0);
		wordBase.fill(0);
		for (let c = 0; c < cCount; c++) {
			const off = cOff[c];
			const weight = cWeight[c];
			for (let w = 0; w < W; w++) {
				let x = rows[off + w];
				if (x === 0) continue;
				if (x === -1) {
					wordBase[w] = wordBase[w] + weight;
					continue;
				}
				const base = w << 5;
				while (x !== 0) {
					const low = x & -x;
					const idx = base + 31 - Math.clz32(low);
					k[idx] = k[idx] + weight;
					x ^= low;
				}
			}
		}
		for (let w = 0; w < W; w++) {
			const add = wordBase[w];
			if (add === 0) continue;
			const base = w << 5;
			for (let b = 0; b < 32; b++) k[base + b] = k[base + b] + add;
		}
	}
	return {
		laneCount,
		words: W,
		rows,
		keys,
		expand(src) {
			for (let p = 0; p < plain.length; p++) {
				const j = plain[p];
				const v = src[j] === 1 ? -1 : 0;
				const off = j * W;
				for (let w = 0; w < W; w++) rows[off + w] = v;
			}
			for (let k = 0; k < accSlots.length; k++) {
				const value = src[accSlots[k]];
				const accRows = accRowList[k];
				for (let v = 0; v < accRows.length; v++) {
					const off = accRows[v];
					const fillValue = v === value ? -1 : 0;
					for (let w = 0; w < W; w++) rows[off + w] = fillValue;
				}
			}
			for (let r = 0; r < rungCount; r++) rungRuns[r]();
			if (keys !== null) computeKeys(keys);
		},
		laneSlots(lane, dst, offset) {
			const w = lane >>> 5;
			const b = lane & 31;
			for (let j = 0; j < slotCount; j++) dst[offset + j] = rows[j * W + w] >>> b & 1;
			for (let k = 0; k < accSlots.length; k++) {
				const accRows = accRowList[k];
				let value = 0;
				for (let v = 0; v < accRows.length; v++) if ((rows[accRows[v] + w] >>> b & 1) === 1) value = v;
				dst[offset + accSlots[k]] = value;
			}
		}
	};
}
// src/plc/state.ts
/** Deterministic code-unit string comparison. */
function compareNames$1(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}
/** Returns the declared input tags sorted by name (code-unit order). */
function sortedInputTags(program) {
	return [...program.inputs].sort(compareNames$1);
}
/**
* Creates the initial PLC_State: every input, bit tag, and Timer EN/TT/DN is 0,
* every Timer acc is 0, and the scan counter is 0 (Req 2.1).
*/
function createInitialState(program) {
	const inputImage = {};
	for (const name of program.inputs) inputImage[name] = 0;
	const bits = {};
	for (const name of program.bits) bits[name] = 0;
	const timers = {};
	for (const timer of program.timers) timers[timer.name] = {
		EN: 0,
		TT: 0,
		DN: 0,
		acc: 0,
		preset: timer.preset
	};
	return {
		inputImage,
		bits,
		timers,
		scan: 0
	};
}
/**
* Throws if the Input_Vector omits a declared input tag, contains an undeclared tag,
* or assigns a value other than 0 or 1. The error message names the offending tag (Req 2.11).
* Checks run in a fixed order (declared tags sorted by name, then extra keys sorted by name)
* so the reported tag is deterministic.
*/
function assertInputVector(program, v) {
	const declared = new Set(program.inputs);
	for (const name of sortedInputTags(program)) {
		if (!Object.prototype.hasOwnProperty.call(v, name)) throw new Error(`Input vector omits declared input tag "${name}".`);
		const value = v[name];
		if (value !== 0 && value !== 1) throw new Error(`Input vector assigns invalid value ${String(value)} to input tag "${name}"; expected 0 or 1.`);
	}
	const firstExtra = Object.keys(v).filter((key) => !declared.has(key)).sort(compareNames$1)[0];
	if (firstExtra !== void 0) throw new Error(`Input vector contains undeclared input tag "${firstExtra}".`);
}
// src/plc/kernel.ts
/**
* Compiled integer-slot kernel: the hot path for BFS model checking and fuzzing.
*
* The kernel has the same scan semantics as `stepScanCycle` in `scan.ts` but records no
* telemetry and works on a flat `Int32Array` of slots:
*
*   [ inputs sorted by name | bits sorted by name | per Timer sorted by name: EN, TT, DN, acc ]
*
* Input slot order matches `sortedInputTags` (state.ts), so bit i of an `inputBits` integer is
* the value of the i-th input tag in that order, the same convention as `enumerateInputVectors`.
*
* Scan semantics (identical to `stepScanCycle`):
*   1. Latch the input image from `inputBits` into the input slots.
*   2. Evaluate Rungs top to bottom; each Rung reads the slots as written by earlier Rungs.
*   3. Compute each Rung_Condition once (series = AND, Branch = OR, empty = TRUE), then run
*      the Rung's outputs in listed order: OTE/OTL/OTU on bit slots (last writer wins) and
*      TON with discrete-tick rules.
* The Program is compiled once into per-Rung closures (CSP-safe: no `eval`/`new Function`),
* so a scan is one loop over those closures and performs no allocations.
*
* State_Key: mixed-radix encoding of the bit and Timer slots only (input image and scan counter
* excluded). It is a `number` when the radix product is below 2^53, otherwise a decimal string
* of the same positional value (computed with BigInt). Both are injective per Program.
*
* Pure, isomorphic TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
*
* Requirements: 8.1, 8.5, 8.11
*/
var STATUS_OFFSET = {
	EN: 0,
	TT: 1,
	DN: 2
};
function compareNames(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}
function resolveRef(layout, ref) {
	if (ref.sort === "timer") {
		const base = layout.timerBase.get(ref.name);
		if (base === void 0) throw new Error(`Kernel: unknown Timer "${ref.name}".`);
		return base + STATUS_OFFSET[ref.status];
	}
	const slot = layout.slotOf.get(ref.name);
	if (slot === void 0) throw new Error(`Kernel: unknown tag "${ref.name}".`);
	return slot;
}
var TRUE_COND = () => true;
var FALSE_COND = () => false;
/** XIC is TRUE when the slot is 1; XIO is TRUE when the slot is 0. */
function contactCond(slot, kind) {
	return kind === "XIC" ? (s) => s[slot] === 1 : (s) => s[slot] === 0;
}
/** Series of contacts only: every slot must equal its expected value. */
function contactSeriesCond(slots, wants) {
	const n = slots.length;
	if (n === 1) return contactCond(slots[0], wants[0] === 1 ? "XIC" : "XIO");
	if (n === 2) {
		const a = slots[0];
		const b = slots[1];
		const wa = wants[0];
		const wb = wants[1];
		return (s) => s[a] === wa && s[b] === wb;
	}
	if (n === 3) {
		const a = slots[0];
		const b = slots[1];
		const c = slots[2];
		const wa = wants[0];
		const wb = wants[1];
		const wc = wants[2];
		return (s) => s[a] === wa && s[b] === wb && s[c] === wc;
	}
	const sl = Int32Array.from(slots);
	const wl = Int32Array.from(wants);
	return (s) => {
		for (let i = 0; i < n; i++) if (s[sl[i]] !== wl[i]) return false;
		return true;
	};
}
/** AND over sub-conditions (a series path with at least one Branch). */
function allCond(conds) {
	if (conds.length === 1) return conds[0];
	if (conds.length === 2) {
		const c0 = conds[0];
		const c1 = conds[1];
		return (s) => c0(s) && c1(s);
	}
	return (s) => {
		for (const c of conds) if (!c(s)) return false;
		return true;
	};
}
/** OR over sub-conditions (a Branch). */
function anyCond(conds) {
	if (conds.length === 1) return conds[0];
	if (conds.length === 2) {
		const c0 = conds[0];
		const c1 = conds[1];
		return (s) => c0(s) || c1(s);
	}
	return (s) => {
		for (const c of conds) if (c(s)) return true;
		return false;
	};
}
/** Branch: OR over its paths; zero paths is FALSE (matches scan.ts). */
function compileBranch(layout, paths) {
	if (paths.length === 0) return FALSE_COND;
	return anyCond(paths.map((p) => compilePath(layout, p)));
}
/**
* Series path: AND over its elements; empty path is TRUE (Req 2.6). Evaluation order and
* short-circuiting do not change the result because contacts have no side effects.
*/
function compilePath(layout, path) {
	const elements = path.elements;
	if (elements.length === 0) return TRUE_COND;
	const conds = [];
	let slots = [];
	let wants = [];
	const flush = () => {
		if (slots.length > 0) conds.push(contactSeriesCond(slots, wants));
		slots = [];
		wants = [];
	};
	for (const element of elements) if (element.type === "contact") {
		slots.push(resolveRef(layout, element.contact.ref));
		wants.push(element.contact.kind === "XIC" ? 1 : 0);
	} else {
		flush();
		conds.push(compileBranch(layout, element.branch.paths));
	}
	flush();
	return allCond(conds);
}
/** TON with discrete-tick rules on the 4 slots starting at `en` (EN, TT, DN, acc). */
function runTon(s, en, preset, on) {
	if (on) {
		const prev = s[en + 3];
		const acc = prev + 1 < preset ? prev + 1 : preset;
		const done = acc === preset ? 1 : 0;
		s[en] = 1;
		s[en + 1] = 1 - done;
		s[en + 2] = done;
		s[en + 3] = acc;
	} else {
		s[en] = 0;
		s[en + 1] = 0;
		s[en + 2] = 0;
		s[en + 3] = 0;
	}
}
function resolveOutput(layout, presets, instr) {
	if (instr.op === "TON") {
		const slot = layout.timerBase.get(instr.timer);
		const preset = presets.get(instr.timer);
		if (slot === void 0 || preset === void 0) throw new Error(`Kernel: unknown Timer "${instr.timer}".`);
		return {
			op: "TON",
			slot,
			preset
		};
	}
	const slot = layout.slotOf.get(instr.target);
	if (slot === void 0) throw new Error(`Kernel: unknown bit tag "${instr.target}".`);
	return {
		op: instr.op,
		slot
	};
}
function outputAction(out) {
	const a = out.slot;
	switch (out.op) {
		case "OTE": return (s, on) => {
			s[a] = on ? 1 : 0;
		};
		case "OTL": return (s, on) => {
			if (on) s[a] = 1;
		};
		case "OTU": return (s, on) => {
			if (on) s[a] = 0;
		};
		case "TON": {
			const preset = out.preset;
			return (s, on) => runTon(s, a, preset, on);
		}
	}
}
/** A Rung with exactly one output: condition and output fused into one closure. */
function singleOutputRung(cond, out) {
	const a = out.slot;
	switch (out.op) {
		case "OTE": return (s) => {
			s[a] = cond(s) ? 1 : 0;
		};
		case "OTL": return (s) => {
			if (cond(s)) s[a] = 1;
		};
		case "OTU": return (s) => {
			if (cond(s)) s[a] = 0;
		};
		case "TON": {
			const preset = out.preset;
			return (s) => runTon(s, a, preset, cond(s));
		}
	}
}
function compileRungs(layout, program) {
	const presets = /* @__PURE__ */ new Map();
	for (const t of program.timers) presets.set(t.name, t.preset);
	return program.rungs.map((rung) => {
		const cond = compilePath(layout, rung.network.path);
		const outs = rung.outputs.map((o) => resolveOutput(layout, presets, o));
		if (outs.length === 1) return singleOutputRung(cond, outs[0]);
		const actions = outs.map(outputAction);
		return (s) => {
			const on = cond(s);
			for (const act of actions) act(s, on);
		};
	});
}
function buildKernel(program) {
	const validation = getValidation(program);
	if (!validation.valid) {
		const codes = validation.errors.map((e) => e.code).join(", ");
		throw new Error(`Program failed validation [${codes}]; cannot compile kernel.`);
	}
	const inputTags = sortedInputTags(program);
	const bitTags = [...program.bits].sort(compareNames);
	const timerDecls = [...program.timers].sort((a, b) => compareNames(a.name, b.name));
	const slotOf = /* @__PURE__ */ new Map();
	const timerBase = /* @__PURE__ */ new Map();
	const radices = [];
	inputTags.forEach((name, i) => {
		slotOf.set(name, i);
		radices.push(2);
	});
	const inputCount = inputTags.length;
	bitTags.forEach((name, i) => {
		slotOf.set(name, inputCount + i);
		radices.push(2);
	});
	let next = inputCount + bitTags.length;
	for (const t of timerDecls) {
		timerBase.set(t.name, next);
		radices.push(2, 2, 2, t.preset + 1);
		next += 4;
	}
	const slotCount = next;
	const layout = {
		slotOf,
		timerBase
	};
	const rungs = compileRungs(layout, program);
	const rungCount = rungs.length;
	let product = 1;
	const multipliers = new Float64Array(slotCount);
	for (let i = inputCount; i < slotCount; i++) {
		multipliers[i] = product;
		product *= radices[i];
	}
	const numericKey = product < 2 ** 53;
	const bigRadices = numericKey ? [] : radices.map((r) => BigInt(r));
	function runScan(s, inputBits) {
		for (let i = 0; i < inputCount; i++) s[i] = inputBits >>> i & 1;
		for (let r = 0; r < rungCount; r++) rungs[r](s);
	}
	function encode(slots) {
		if (numericKey) {
			let key = 0;
			for (let i = inputCount; i < slotCount; i++) key += slots[i] * multipliers[i];
			return key;
		}
		let key = 0n;
		for (let i = slotCount - 1; i >= inputCount; i--) key = key * bigRadices[i] + BigInt(slots[i]);
		return key.toString(10);
	}
	function decodeSlots(slots) {
		const inputImage = {};
		for (const name of program.inputs) inputImage[name] = slots[slotOf.get(name)] === 1 ? 1 : 0;
		const bits = {};
		for (const name of program.bits) bits[name] = slots[slotOf.get(name)] === 1 ? 1 : 0;
		const timers = {};
		for (const t of program.timers) {
			const b = timerBase.get(t.name);
			timers[t.name] = {
				EN: slots[b] === 1 ? 1 : 0,
				TT: slots[b + 1] === 1 ? 1 : 0,
				DN: slots[b + 2] === 1 ? 1 : 0,
				acc: slots[b + 3],
				preset: t.preset
			};
		}
		return {
			inputImage,
			bits,
			timers
		};
	}
	function slotsFromState(state) {
		const s = new Int32Array(slotCount);
		for (const [name, slot] of slotOf) s[slot] = (slot < inputCount ? state.inputImage[name] : state.bits[name]) === 1 ? 1 : 0;
		for (const [name, b] of timerBase) {
			const t = state.timers[name];
			if (t === void 0) throw new Error(`PLC_State has no record for declared Timer "${name}".`);
			s[b] = t.EN;
			s[b + 1] = t.TT;
			s[b + 2] = t.DN;
			s[b + 3] = t.acc;
		}
		return s;
	}
	function inputBitsFromVector(vector) {
		let m = 0;
		for (let i = 0; i < inputCount; i++) if (vector[inputTags[i]] === 1) m |= 1 << i;
		return m;
	}
	return {
		slotCount,
		inputCount,
		radices,
		inputTags,
		step(slots, inputBits) {
			const dst = slots.slice();
			runScan(dst, inputBits);
			return dst;
		},
		stepInto(src, dst, inputBits) {
			if (src !== dst) for (let i = 0; i < slotCount; i++) dst[i] = src[i];
			runScan(dst, inputBits);
			return dst;
		},
		encode,
		initialSlots: () => new Int32Array(slotCount),
		decodeSlots,
		slotsFromState,
		inputBitsFromVector,
		slotIndex: (ref) => resolveRef(layout, ref),
		createBatch: () => buildSuccessorBatch({
			program,
			slotCount,
			inputCount,
			bitSlot: slotOf,
			timerBase,
			resolve: (ref) => resolveRef(layout, ref),
			multipliers: numericKey ? multipliers : null
		})
	};
}
var kernelCache = /* @__PURE__ */ new WeakMap();
/**
* Compiles (and memoizes per Program object) the integer-slot kernel.
* @throws if the Program fails validation.
*/
function compileKernel(program) {
	let kernel = kernelCache.get(program);
	if (kernel === void 0) {
		kernel = buildKernel(program);
		kernelCache.set(program, kernel);
	}
	return kernel;
}
// src/verifier/blame.ts
/**
* Pushes onto `out` the TagRefs responsible for `inv` evaluating to `!want` in `state`.
* Precondition: `evaluateInvariant(inv, state) !== want`.
*
* - ref: the ref itself.
* - AND wanted TRUE: the FALSE operands. AND wanted FALSE: all (TRUE) operands.
* - OR wanted TRUE: all (FALSE) operands. OR wanted FALSE: the TRUE operands.
* - MUTEX wanted TRUE: the TRUE operands. MUTEX wanted FALSE: the FALSE operands.
* - NOT: the operand with the opposite wish.
* - IMPLIES wanted TRUE: left (TRUE) and right (FALSE). Wanted FALSE: a FALSE left and/or a
*   TRUE right.
*/
function collectCulprits(inv, state, want, out) {
	switch (inv.node) {
		case "ref":
			out.push(inv.ref);
			return;
		case "and":
		case "or":
		case "mutex": {
			const pick = inv.node === "mutex" ? want : !want;
			for (const op of inv.operands) if (evaluateInvariant(op, state) === pick) collectCulprits(op, state, !pick, out);
			return;
		}
		case "not":
			collectCulprits(inv.operand, state, !want, out);
			return;
		case "implies": {
			const l = evaluateInvariant(inv.left, state);
			const r = evaluateInvariant(inv.right, state);
			if (want) {
				collectCulprits(inv.left, state, false, out);
				collectCulprits(inv.right, state, true, out);
			} else {
				if (!l) collectCulprits(inv.left, state, true, out);
				if (r) collectCulprits(inv.right, state, false, out);
			}
			return;
		}
	}
}
function refKey(ref) {
	return `${ref.sort}:${formatTagRef(ref)}`;
}
/** Distinct culprit TagRefs, first-occurrence order. Empty when the Invariant holds. */
function blamedTagRefs(inv, finalState) {
	if (evaluateInvariant(inv, finalState)) return [];
	const all = [];
	collectCulprits(inv, finalState, true, all);
	const seen = /* @__PURE__ */ new Set();
	const out = [];
	for (const ref of all) {
		const k = refKey(ref);
		if (!seen.has(k)) {
			seen.add(k);
			out.push(ref);
		}
	}
	return out;
}
/** Extracts before/after of `ref` from an OutputTrace if that output writes it. */
function writeOf(out, ref) {
	if (ref.sort === "tag") {
		if (out.op === "TON" || out.target !== ref.name) return void 0;
		return {
			before: out.before.bit,
			after: out.after.bit
		};
	}
	if (out.op !== "TON" || out.target !== ref.name) return void 0;
	return {
		before: out.before[ref.status],
		after: out.after[ref.status]
	};
}
/**
* The write responsible for the final value of `ref`, or undefined if nothing wrote it.
* Scans are compared end-to-end: the value at the end of scan s is the `after` of the last
* writer in s, or unchanged when s has no writer. The value at the start of the first scan
* with a writer is that writer's `before`.
*/
function responsibleWrite(trace, ref) {
	let current;
	let lastChange;
	let lastAny;
	for (let stepIndex = 0; stepIndex < trace.length; stepIndex++) {
		const step = trace[stepIndex];
		if (step === void 0) continue;
		let lastInScan;
		let startValue = current;
		const rungs = step.snapshot.rungs;
		for (let rungPos = 0; rungPos < rungs.length; rungPos++) {
			const outputs = rungs[rungPos]?.outputs ?? [];
			for (let outputIndex = 0; outputIndex < outputs.length; outputIndex++) {
				const out = outputs[outputIndex];
				if (out === void 0) continue;
				const w = writeOf(out, ref);
				if (w === void 0) continue;
				if (startValue === void 0) startValue = w.before;
				lastInScan = {
					stepIndex,
					rungPos,
					outputIndex,
					before: w.before,
					after: w.after
				};
			}
		}
		if (lastInScan !== void 0) {
			if (startValue !== lastInScan.after) lastChange = lastInScan;
			current = lastInScan.after;
			lastAny = lastInScan;
		}
	}
	return lastChange ?? lastAny;
}
function tf(b) {
	return b ? "TRUE" : "FALSE";
}
function contactClause(c) {
	return `${c.kind} ${formatTagRef(c.ref)} was ${tf(c.energized)}`;
}
function rungSentence(scan, rungIndex, rungId, op, tag, status, value, contacts) {
	return `Scan ${scan}, rung ${rungIndex} (${rungId}): ${`${op} ${tag} set ${status === void 0 ? "" : `${status} `}${tf(value === 1)}`} because ${contacts.length === 0 ? "the rung has no contacts and is always energized" : contacts.map(contactClause).join(" and ")}.`;
}
function inputSentence(scan, tag, value) {
	return `Scan ${scan}: input ${tag} was ${tf(value === 1)} in the applied Input_Vector.`;
}
function compareSortable(a, b) {
	const ea = a.entry;
	const eb = b.entry;
	if (ea.scan !== eb.scan) return ea.scan - eb.scan;
	if (ea.rungIndex !== eb.rungIndex) return ea.rungIndex - eb.rungIndex;
	if (a.outputIndex !== b.outputIndex) return a.outputIndex - b.outputIndex;
	const ka = `${ea.tag}.${ea.status ?? ""}`;
	const kb = `${eb.tag}.${eb.status ?? ""}`;
	return ka < kb ? -1 : ka > kb ? 1 : 0;
}
/**
* Produces a Blame_Report for a Counterexample_Trace and the Invariant it violates (Req 10).
*
* Edge cases: an empty trace (violation in the initial state) and a trace whose final state
* satisfies the Invariant both yield zero entries and an explanatory summary.
*/
function analyzeBlame(trace, invariant) {
	const rendered = renderInvariant(invariant);
	const last = trace[trace.length - 1];
	if (last === void 0) return {
		entries: [],
		summary: `Invariant ${rendered} is violated in the initial state before any scan ran.`
	};
	const finalState = last.state;
	if (evaluateInvariant(invariant, finalState)) return {
		entries: [],
		summary: `Invariant ${rendered} holds at scan ${last.snapshot.scan}; nothing to blame.`
	};
	const items = [];
	for (const ref of blamedTagRefs(invariant, finalState)) {
		if (ref.sort === "tag" && Object.prototype.hasOwnProperty.call(last.input, ref.name)) {
			const value = last.input[ref.name];
			if (value === void 0) continue;
			const scan = last.snapshot.scan;
			items.push({
				outputIndex: -1,
				entry: {
					scan,
					rungIndex: -1,
					rungId: "",
					op: "INPUT",
					tag: ref.name,
					value,
					contacts: [],
					sentence: inputSentence(scan, ref.name, value)
				}
			});
			continue;
		}
		const w = responsibleWrite(trace, ref);
		if (w === void 0) continue;
		const step = trace[w.stepIndex];
		const rung = step?.snapshot.rungs[w.rungPos];
		const out = rung?.outputs[w.outputIndex];
		if (step === void 0 || rung === void 0 || out === void 0) continue;
		const status = ref.sort === "timer" ? ref.status : void 0;
		const scan = step.snapshot.scan;
		const base = {
			scan,
			rungIndex: rung.index,
			rungId: rung.id,
			op: out.op,
			tag: out.target,
			value: w.after,
			contacts: rung.contacts,
			sentence: rungSentence(scan, rung.index, rung.id, out.op, out.target, status, w.after, rung.contacts)
		};
		items.push({
			outputIndex: w.outputIndex,
			entry: status === void 0 ? base : {
				...base,
				status
			}
		});
	}
	items.sort(compareSortable);
	const entries = items.map((i) => i.entry);
	const head = `Invariant ${rendered} violated at scan ${last.snapshot.scan}.`;
	return {
		entries,
		summary: entries.length === 0 ? `${head} No instruction in the trace wrote the offending tags; they hold their initial values.` : `${head} ${entries.map((e) => e.sentence).join(" ")}`
	};
}
// src/verifier/clock.ts
function resolveMonotonicSource() {
	const perf = globalThis.performance;
	if (perf !== void 0 && typeof perf.now === "function") {
		const now = perf.now;
		return { now: () => {
			const t = now.call(perf);
			return typeof t === "number" ? t : 0;
		} };
	}
}
var source = resolveMonotonicSource();
/**
* Default clock backed by `performance.now()`. Returns 0 when no monotonic
* source exists, so elapsed time reports as 0 instead of throwing.
*/
var defaultClock = { now: () => source === void 0 ? 0 : source.now() };
// src/plc/scan.ts
/**
* Reference scan-cycle evaluator (`stepScanCycle`).
*
* Semantics (classic Allen-Bradley style, simplified):
*   1. Validate the Program (cached) and the Input_Vector.
*   2. Latch the Input_Image from the Input_Vector; it is constant for the rest of the scan.
*   3. Evaluate Rungs top to bottom on a working copy of bits and timers, so a write by an
*      earlier Rung is visible to every later Rung in the same scan.
*   4. Within a Rung, evaluate the Contact_Network left to right (series = AND,
*      Branch = OR, empty network = TRUE) exactly once, then execute every
*      Output_Instruction in listed order against that single Rung_Condition.
*
* Every Contact is evaluated (no short-circuit) so the Rung_Trace_Snapshot records the
* energization of every Contact in left-to-right, depth-first order.
*
* Pure, isomorphic TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
* The supplied Program, PLC_State, and Input_Vector are never mutated.
*
* Requirements: 2.2-2.10, 2.12, 3.1-3.6, 4.1-4.4, 5.1-5.4
*/
function hasOwn(record, key) {
	return Object.prototype.hasOwnProperty.call(record, key);
}
function readTimer(work, name) {
	if (!hasOwn(work.timers, name)) throw new Error(`PLC_State has no record for declared Timer "${name}".`);
	return work.timers[name];
}
function readBitTag(work, name) {
	if (!hasOwn(work.bits, name)) throw new Error(`PLC_State has no value for declared bit tag "${name}".`);
	return work.bits[name];
}
/** Reads the current value of a TagRef: input image, working bit, or working Timer status bit. */
function readRef(work, ref) {
	if (ref.sort === "timer") return readTimer(work, ref.name)[ref.status];
	if (hasOwn(work.inputImage, ref.name)) return work.inputImage[ref.name];
	return readBitTag(work, ref.name);
}
function evaluateElement(work, element, out) {
	if (element.type === "contact") {
		const { kind, ref } = element.contact;
		const bitValue = readRef(work, ref);
		const energized = kind === "XIC" ? bitValue === 1 : bitValue === 0;
		out.push({
			kind,
			ref,
			bitValue,
			energized
		});
		return energized;
	}
	let any = false;
	for (const path of element.branch.paths) if (evaluatePath(work, path, out)) any = true;
	return any;
}
/** Series path: TRUE when every element is TRUE. Empty path is TRUE (Req 2.6). */
function evaluatePath(work, path, out) {
	let all = true;
	for (const element of path.elements) if (!evaluateElement(work, element, out)) all = false;
	return all;
}
/** OTE / OTL / OTU (Req 3.1-3.5). Last writer in program order wins (Req 3.6). */
function executeCoil(work, op, target, condition) {
	const beforeBit = readBitTag(work, target);
	let afterBit;
	switch (op) {
		case "OTE":
			afterBit = condition ? 1 : 0;
			break;
		case "OTL":
			afterBit = condition ? 1 : beforeBit;
			break;
		case "OTU": afterBit = condition ? 0 : beforeBit;
	}
	work.bits[target] = afterBit;
	return {
		op,
		target,
		before: { bit: beforeBit },
		after: { bit: afterBit }
	};
}
function timerSnapshot(t) {
	return {
		EN: t.EN,
		TT: t.TT,
		DN: t.DN,
		acc: t.acc
	};
}
/**
* TON timer-on-delay with discrete scan ticks (Req 4.1-4.4, 5.3). One Scan_Cycle = one tick.
*
* TRUE condition:  EN = 1, acc = min(acc + 1, preset), DN = (acc == preset), TT = EN && !DN.
* FALSE condition: EN = TT = DN = 0, acc = 0.
*
* The previous TimerState is never mutated; a new record replaces it in the working copy.
*/
function executeTon(work, timer, condition) {
	const prev = readTimer(work, timer);
	let next;
	if (condition) {
		const acc = Math.min(prev.acc + 1, prev.preset);
		const EN = 1;
		const DN = acc === prev.preset ? 1 : 0;
		next = {
			EN,
			TT: DN === 0 ? 1 : 0,
			DN,
			acc,
			preset: prev.preset
		};
	} else next = {
		EN: 0,
		TT: 0,
		DN: 0,
		acc: 0,
		preset: prev.preset
	};
	work.timers[timer] = next;
	return {
		op: "TON",
		target: timer,
		before: timerSnapshot(prev),
		after: timerSnapshot(next)
	};
}
function executeOutput(work, instr, condition) {
	if (instr.op === "TON") return executeTon(work, instr.timer, condition);
	return executeCoil(work, instr.op, instr.target, condition);
}
function executeRung(work, rung, index) {
	const contacts = [];
	const condition = evaluatePath(work, rung.network.path, contacts);
	const outputs = [];
	for (const instr of rung.outputs) outputs.push(executeOutput(work, instr, condition));
	return {
		index,
		id: rung.id,
		condition,
		contacts,
		outputs
	};
}
/**
* Executes one Scan_Cycle and returns the next PLC_State, the Rung_Trace_Snapshot, and the
* Circuit_Digest.
*
* @throws if the Program fails validation (message lists the error codes, Req 2.12), or if the
*         Input_Vector omits a declared input tag or contains an undeclared one (Req 2.11).
*/
function stepScanCycle(program, state, input) {
	const validation = getValidation(program);
	if (!validation.valid) {
		const codes = validation.errors.map((e) => e.code).join(", ");
		const details = validation.errors.map((e) => `${e.code}: ${e.message}`).join("; ");
		throw new Error(`Program failed validation [${codes}]: ${details}`);
	}
	assertInputVector(program, input);
	const inputImage = {};
	for (const name of program.inputs) inputImage[name] = input[name];
	const work = {
		inputImage,
		bits: { ...state.bits },
		timers: { ...state.timers }
	};
	const rungs = [];
	program.rungs.forEach((rung, index) => {
		rungs.push(executeRung(work, rung, index));
	});
	const scan = state.scan + 1;
	return {
		nextState: {
			inputImage: work.inputImage,
			bits: work.bits,
			timers: work.timers,
			scan
		},
		snapshot: {
			scan,
			rungs
		},
		digest: circuitDigest(program)
	};
}
// src/verifier/replay.ts
/**
* Counterexample trace types and `replayTrace`.
*
* The trace types live here (not in `bfs.ts`) so that `blame.ts` and `bfs.ts` can both
* import them without a circular dependency. `bfs.ts` re-exports them.
*
* `replayTrace` rebuilds every step through `stepScanCycle`, the reference evaluator,
* starting from `createInitialState`. A trace is therefore fully determined by the
* Program plus its Input_Vector sequence.
*
* Pure TypeScript: no DOM, no Node built-ins, no clocks, no randomness.
*
* Requirements: 9.1
*/
/**
* Applies `inputs` in order via `stepScanCycle`, starting from `createInitialState(program)`,
* and returns one TraceStep per Input_Vector (Req 9.1).
*
* @throws if the Program fails validation or an Input_Vector is malformed
*         (propagated from `stepScanCycle`).
*/
function replayTrace(program, inputs) {
	const steps = [];
	let state = createInitialState(program);
	for (const input of inputs) {
		const result = stepScanCycle(program, state, input);
		steps.push({
			input,
			state: result.nextState,
			snapshot: result.snapshot
		});
		state = result.nextState;
	}
	return steps;
}
// src/verifier/bfs.ts
/**
* Bounded breadth-first model checker: `verifyProgramBFS`.
*
* Exploration runs on the compiled integer-slot kernel (`compileKernel`), the hot path. Each
* dequeued state is expanded with the kernel's bit-sliced batch (`createBatch`), which scans the
* state under all 2^n Input_Vectors at once and yields every successor's State_Key; lanes are
* then visited in ascending Input_Vector order, so results equal one-at-a-time stepping. The
* counterexample, when one exists, is rebuilt through `replayTrace`, so every trace step the
* caller sees comes from the reference evaluator `stepScanCycle`. The Blame_Report is computed
* from that rebuilt trace with `analyzeBlame`.
*
* Search model:
* - Depth 0 is the initial PLC_State; a successor of a depth-d state has depth d + 1.
* - States are admitted in BFS discovery order into a flat slot pool, so the FIFO queue is just
*   a read index over the pool. Each admitted state stores a parent index and the input bits
*   that produced it, which is enough to rebuild the path.
* - Every dequeued state with depth < maxDepth is expanded over all 2^n Input_Vectors in
*   ascending binary order, input tags sorted by name (Req 8.4). Because the queue is in
*   nondecreasing depth order and expansion order is fixed, the first violation found is at the
*   minimum depth (Req 8.7) and the result is deterministic (Req 8.12).
* - Dedup uses the kernel State_Key (bit and Timer slots; input image and scan counter excluded),
*   so each key is expanded at most once (Req 8.5).
* - The Invariant is checked on the initial state and on every newly discovered state (Req 8.3).
*   When the Invariant reads an input tag, it is also checked on successors whose key was already
*   seen: such a successor has the same bits and Timers but a different input image, and the
*   Invariant can tell them apart (for example an over-temperature input and a heater coil).
*   Successor states are unaffected by the input image, so dedup stays exact.
* - Bounds (Req 8.9, 8.10): admitting a new state when `maxStates` states are already admitted
*   stops the search with `MAX_STATES`. A state at depth `maxDepth` is not expanded; it is only
*   probed for an unseen successor, and the first such successor stops the search with
*   `MAX_DEPTH`. A successor that violates the Invariant is reported even when it would have
*   been the (maxStates + 1)-th state; it is not counted in `exploredStates`.
* - No wall-clock value steers the search. The clock is read once before and once after, only to
*   fill `elapsedMs` (Req 11.4).
*
* Pure, isomorphic TypeScript: no DOM, no Node built-ins, no randomness.
*
* Requirements: 8.1-8.10, 8.12, 8.13, 10.1, 11.1-11.5
*/
/** Default bounds (Req 8.2). */
var DEFAULT_BOUNDS = Object.freeze({
	maxDepth: 15,
	maxStates: 1e4
});
function resolveBounds(bounds) {
	const maxDepth = bounds?.maxDepth ?? DEFAULT_BOUNDS.maxDepth;
	const maxStates = bounds?.maxStates ?? DEFAULT_BOUNDS.maxStates;
	if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new RangeError(`maxDepth must be a non-negative integer, got ${String(maxDepth)}.`);
	if (!Number.isSafeInteger(maxStates) || maxStates < 1) throw new RangeError(`maxStates must be a positive integer, got ${String(maxStates)}.`);
	return {
		maxDepth,
		maxStates
	};
}
/**
* Compiles an Invariant into a predicate over kernel slots (same semantics as evaluateInvariant).
* Also used by the Fuzzer (`fuzz.ts`) so both verifiers check the same predicate.
*/
function compileInvariant(inv, kernel) {
	let readsInput = false;
	const build = (node) => {
		switch (node.node) {
			case "ref": {
				const slot = kernel.slotIndex(node.ref);
				if (slot < kernel.inputCount) readsInput = true;
				return (s) => s[slot] === 1;
			}
			case "and": {
				const ops = node.operands.map(build);
				return (s) => {
					for (const op of ops) if (!op(s)) return false;
					return true;
				};
			}
			case "or": {
				const ops = node.operands.map(build);
				return (s) => {
					for (const op of ops) if (op(s)) return true;
					return false;
				};
			}
			case "mutex": {
				const ops = node.operands.map(build);
				return (s) => {
					let count = 0;
					for (const op of ops) if (op(s) && ++count > 1) return false;
					return true;
				};
			}
			case "not": {
				const op = build(node.operand);
				return (s) => !op(s);
			}
			case "implies": {
				const l = build(node.left);
				const r = build(node.right);
				return (s) => !l(s) || r(s);
			}
		}
	};
	return {
		holds: build(inv),
		readsInput
	};
}
/** Compiles an Invariant over `SuccessorBatch` rows (same semantics as `compileInvariant`). */
function compileBatchInvariant(inv, kernel, words) {
	const build = (node) => {
		switch (node.node) {
			case "ref": {
				const off = kernel.slotIndex(node.ref) * words;
				return (r, w) => r[off + w];
			}
			case "and": {
				const ops = node.operands.map(build);
				return (r, w) => {
					let x = -1;
					for (const op of ops) x &= op(r, w);
					return x;
				};
			}
			case "or": {
				const ops = node.operands.map(build);
				return (r, w) => {
					let x = 0;
					for (const op of ops) x |= op(r, w);
					return x;
				};
			}
			case "mutex": {
				const ops = node.operands.map(build);
				return (r, w) => {
					let seen = 0;
					let twice = 0;
					for (const op of ops) {
						const x = op(r, w);
						twice |= seen & x;
						seen |= x;
					}
					return ~twice;
				};
			}
			case "not": {
				const op = build(node.operand);
				return (r, w) => ~op(r, w);
			}
			case "implies": {
				const l = build(node.left);
				const rr = build(node.right);
				return (r, w) => ~l(r, w) | rr(r, w);
			}
		}
	};
	return build(inv);
}
/** Largest State_Key space for which a direct-indexed byte table is used instead of a Set. */
var DIRECT_TABLE_LIMIT = 1 << 22;
/**
* Open-addressing (linear probing) set of non-negative integer keys below 2^53, stored in a
* Float64Array with -1 as the empty marker. At most `maxKeys` keys are ever added (BFS admits
* at most `maxStates` states), so the table is sized once to a power of two of at least twice
* that and never resizes. The hash is a fixed integer mix: deterministic, no randomness.
*/
function createNumericHashSet(maxKeys) {
	let size = 16;
	while (size < maxKeys * 2) size *= 2;
	const mask = size - 1;
	const table = new Float64Array(size).fill(-1);
	const slotFor = (key) => {
		const lo = key >>> 0;
		const hi = Math.floor(key / 4294967296) | 0;
		let h = Math.imul(lo ^ Math.imul(hi, 0x9e3779b1), 0x85ebca6b);
		h ^= h >>> 15;
		h = Math.imul(h, 0xc2b2ae35);
		h ^= h >>> 13;
		let i = h & mask;
		for (;;) {
			const v = table[i];
			if (v === key || v === -1) return i;
			i = i + 1 & mask;
		}
	};
	return {
		has: (key) => table[slotFor(key)] === key,
		add: (key) => {
			table[slotFor(key)] = key;
		}
	};
}
function createVisitedSet(kernel, maxStates) {
	let product = 1;
	for (let i = kernel.inputCount; i < kernel.slotCount; i++) {
		product *= kernel.radices[i];
		if (product > DIRECT_TABLE_LIMIT) break;
	}
	if (product <= DIRECT_TABLE_LIMIT) {
		const table = new Uint8Array(product);
		return {
			has: (key) => table[key] === 1,
			add: (key) => {
				table[key] = 1;
			}
		};
	}
	if (kernel.encode(kernel.initialSlots()) === 0) return createNumericHashSet(maxStates);
	const set = /* @__PURE__ */ new Set();
	return {
		has: (key) => set.has(key),
		add: (key) => {
			set.add(key);
		}
	};
}
function inputVectorFromBits(tags, m) {
	const v = {};
	for (let i = 0; i < tags.length; i++) v[tags[i]] = (m >>> i & 1) === 1 ? 1 : 0;
	return v;
}
/**
* Explores the Program's Reachable_States breadth-first within `bounds` and checks `invariant`
* on each discovered state (Req 8, 11).
*
* Returns `{ ok: false, errors }` without exploring if the Program fails validation or the
* Invariant references an undeclared tag (Req 8.13).
*
* @throws RangeError if a supplied bound is not an integer in range
*         (`maxDepth >= 0`, `maxStates >= 1`).
*/
function verifyProgramBFS(program, invariant, bounds, clock = defaultClock) {
	const programCheck = getValidation(program);
	const invariantCheck = validateInvariant(program, invariant);
	const errors = [];
	if (!programCheck.valid) errors.push(...programCheck.errors);
	if (!invariantCheck.valid) errors.push(...invariantCheck.errors);
	if (errors.length > 0) return {
		ok: false,
		errors
	};
	const { maxDepth, maxStates } = resolveBounds(bounds);
	const startMs = clock.now();
	const kernel = compileKernel(program);
	const { holds, readsInput } = compileInvariant(invariant, kernel);
	const visited = createVisitedSet(kernel, maxStates);
	const n = kernel.slotCount;
	const vectorCount = 2 ** kernel.inputCount;
	let capacity = Math.min(maxStates, 1024);
	let pool = new Int32Array(capacity * n);
	let parentOf = new Int32Array(capacity);
	let inputOf = new Int32Array(capacity);
	let depthOf = new Int32Array(capacity);
	const grow = () => {
		const next = Math.min(maxStates, capacity * 2);
		const p = new Int32Array(next * n);
		p.set(pool);
		pool = p;
		const pa = new Int32Array(next);
		pa.set(parentOf);
		parentOf = pa;
		const io = new Int32Array(next);
		io.set(inputOf);
		inputOf = io;
		const de = new Int32Array(next);
		de.set(depthOf);
		depthOf = de;
		capacity = next;
	};
	const initial = kernel.initialSlots();
	pool.set(initial, 0);
	parentOf[0] = -1;
	inputOf[0] = 0;
	depthOf[0] = 0;
	visited.add(kernel.encode(initial));
	let count = 1;
	let depthReached = 0;
	let boundHit = "NONE";
	let violated = !holds(initial);
	let violParent = -1;
	let violInput = 0;
	const batch = kernel.createBatch();
	const words = batch.words;
	const rows = batch.rows;
	const keys = batch.keys;
	const batchHolds = compileBatchInvariant(invariant, kernel, words);
	const holdMask = new Int32Array(words);
	const scratch = new Int32Array(n);
	/** State_Key of lane m (string keys decode the lane first). */
	const laneKey = (m) => {
		if (keys !== null) return keys[m];
		batch.laneSlots(m, scratch, 0);
		return kernel.encode(scratch);
	};
	let head = 0;
	search: while (!violated && head < count) {
		const idx = head++;
		const depth = depthOf[idx];
		const src = pool.subarray(idx * n, idx * n + n);
		batch.expand(src);
		if (depth >= maxDepth) {
			for (let m = 0; m < vectorCount; m++) if (!visited.has(laneKey(m))) {
				boundHit = "MAX_DEPTH";
				break search;
			}
			continue;
		}
		for (let w = 0; w < words; w++) holdMask[w] = batchHolds(rows, w);
		const childDepth = depth + 1;
		let prevKey = -1;
		for (let m = 0; m < vectorCount; m++) {
			const key = keys !== null ? keys[m] : laneKey(m);
			const isNew = key !== prevKey && !visited.has(key);
			prevKey = key;
			if ((isNew || readsInput) && (holdMask[m >>> 5] >>> (m & 31) & 1) === 0) {
				violated = true;
				violParent = idx;
				violInput = m;
				if (childDepth > depthReached) depthReached = childDepth;
				break search;
			}
			if (!isNew) continue;
			if (count >= maxStates) {
				boundHit = "MAX_STATES";
				break search;
			}
			if (count >= capacity) grow();
			batch.laneSlots(m, pool, count * n);
			parentOf[count] = idx;
			inputOf[count] = m;
			depthOf[count] = childDepth;
			visited.add(key);
			count++;
			if (childDepth > depthReached) depthReached = childDepth;
		}
	}
	let trace = [];
	let blame;
	if (violated) {
		const bitsSeq = [];
		if (violParent >= 0) {
			bitsSeq.push(violInput);
			for (let i = violParent; i > 0; i = parentOf[i]) bitsSeq.push(inputOf[i]);
			bitsSeq.reverse();
		}
		trace = replayTrace(program, bitsSeq.map((m) => inputVectorFromBits(kernel.inputTags, m)));
		const finalState = trace.length > 0 ? trace[trace.length - 1]?.state : void 0;
		if (finalState !== void 0 && evaluateInvariant(invariant, finalState)) throw new Error("Internal error: kernel and stepScanCycle disagree on the counterexample.");
		blame = analyzeBlame(trace, invariant);
	}
	const receipt = {
		verdict: violated ? "VIOLATION" : boundHit === "NONE" ? "SAFE" : "BOUNDED_SAFE",
		circuitDigest: circuitDigest(program),
		invariant: renderInvariant(invariant),
		exploredStates: count,
		depthReached,
		elapsedMs: Math.max(0, clock.now() - startMs),
		maxDepth,
		maxStates,
		boundHit,
		truncated: boundHit !== "NONE",
		counterexampleLength: trace.length
	};
	return blame === void 0 ? {
		ok: true,
		receipt,
		trace
	} : {
		ok: true,
		receipt,
		trace,
		blame
	};
}
// src/verifier/fmea.ts
/** Constant_FALSE: a Branch with no paths evaluates FALSE in every evaluator. */
function constantFalse() {
	return {
		type: "branch",
		branch: { paths: [] }
	};
}
function rewriteSeries(path, fault) {
	const elements = [];
	for (const element of path.elements) {
		if (element.type === "branch") {
			elements.push({
				type: "branch",
				branch: { paths: element.branch.paths.map((p) => rewriteSeries(p, fault)) }
			});
			continue;
		}
		const { kind, ref } = element.contact;
		if (ref.sort !== "tag" || ref.name !== fault.input) elements.push(element);
		else if (kind === "XIC" !== (fault.stuck === 1)) elements.push(constantFalse());
	}
	return { elements };
}
/** Pure AST transform; never mutates `program` (Req 5.2, 5.3). */
function buildFaultedProgram(program, fault) {
	return {
		inputs: program.inputs,
		bits: program.bits,
		timers: program.timers,
		rungs: program.rungs.map((rung) => ({
			id: rung.id,
			network: { path: rewriteSeries(rung.network.path, fault) },
			outputs: rung.outputs
		}))
	};
}
var NO_CHANGE_GUIDANCE = "No wiring change required: the invariant holds under this fault.";
function guidanceFor(fault) {
	const wiring = fault.stuck === 0 ? "normally-closed" : "normally-open";
	return `Stuck-at-${String(fault.stuck)} on "${fault.input}" defeats the invariant. Wire ${fault.input} as a ${wiring} contact (so a broken wire reads the safe value) or add a redundant, diversely-wired sensor.`;
}
/** Fault cases in report order: input declaration order, stuck-at-0 before stuck-at-1 (Req 5.1). */
function faultCases(program) {
	const cases = [];
	for (const input of program.inputs) cases.push({
		input,
		stuck: 0
	}, {
		input,
		stuck: 1
	});
	return cases;
}
/**
* Runs the sweep: one unchanged `verifyProgramBFS` call per fault case (Req 5.4, 5.5).
* Returns the verifier's validation errors instead of rows when the Circuit itself is invalid.
*/
function runFmeaSweep(program, invariant, bounds = DEFAULT_BOUNDS) {
	const rows = [];
	for (const fault of faultCases(program)) {
		const faulted = buildFaultedProgram(program, fault);
		const result = verifyProgramBFS(faulted, invariant, bounds);
		if (!result.ok) return {
			ok: false,
			errors: result.errors
		};
		const { receipt, trace } = result;
		const base = {
			input: fault.input,
			stuck: fault.stuck,
			verdict: receipt.verdict,
			depthReached: receipt.depthReached,
			exploredStates: receipt.exploredStates,
			boundHit: receipt.boundHit,
			truncated: receipt.truncated,
			elapsedMs: receipt.elapsedMs
		};
		rows.push(receipt.verdict === "VIOLATION" ? {
			...base,
			counterexample: trace,
			faultedProgram: faulted,
			wiringGuidance: guidanceFor(fault)
		} : {
			...base,
			wiringGuidance: NO_CHANGE_GUIDANCE
		});
	}
	return {
		ok: true,
		rows
	};
}
// src/mcp/server.ts
/**
* RungScope Verifier: a zero-dependency MCP server over stdio (newline-delimited JSON-RPC 2.0).
*
* Wraps the deterministic engine (`parseIlToCircuit`, `verifyProgramBFS`, `runFmeaSweep`, the
* preset registry) behind three tools:
* - `verify_plc_il`   bounded BFS verdict, receipt, causal blame, counterexample trace
* - `fmea_sweep_il`   stuck-at-0 / stuck-at-1 sensor fault matrix
* - `list_presets`    the three built-in hazard presets as faulty and fixed IL
*
* Tool output is deterministic: identical IL and bounds give byte-identical JSON. The wall-clock
* `elapsedMs` of the receipt is deliberately left out for that reason.
*
* Built into `powers/rungscope-verifier/scripts/mcp-server.mjs` by `npm run build:power`.
* This file reads stdin and writes stdout through `globalThis.process`, so it needs no Node
* typings and imports no Node built-ins. Importing the engine modules directly (not the
* `verifier/index` barrel) keeps fast-check out of the bundle.
*/
var SERVER_NAME = "rungscope-verifier";
var SERVER_VERSION = "1.0.0";
var SUPPORTED_PROTOCOLS = [
	"2025-06-18",
	"2025-03-26",
	"2024-11-05"
];
/** Upper limits keep one call from monopolizing the process. */
var MAX_IL_CHARS = 1e5;
var MAX_DEPTH_LIMIT = 64;
var MAX_STATES_LIMIT = 1e5;
var ToolInputError = class extends Error {};
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function readBound(args, key, min, max) {
	const raw = args[key];
	if (raw === void 0) return DEFAULT_BOUNDS[key];
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) throw new ToolInputError(`${key} must be an integer in [${String(min)}, ${String(max)}].`);
	return raw;
}
/** Validates arguments and parses the IL. Throws `ToolInputError` on bad input. */
function readCircuit(args) {
	const il = args["il"];
	if (typeof il !== "string" || il.trim() === "") throw new ToolInputError("il must be a non-empty string of IEC 61131-3 IL text.");
	if (il.length > MAX_IL_CHARS) throw new ToolInputError(`il exceeds ${String(MAX_IL_CHARS)} characters.`);
	const bounds = {
		maxDepth: readBound(args, "maxDepth", 0, MAX_DEPTH_LIMIT),
		maxStates: readBound(args, "maxStates", 1, MAX_STATES_LIMIT)
	};
	const parsed = parseIlToCircuit(il);
	if (!parsed.ok) return {
		ok: false,
		stage: "parse",
		errors: parsed.errors.map((e) => ({
			line: e.line,
			message: e.message
		}))
	};
	return {
		program: parsed.program,
		invariant: parsed.invariant,
		bounds
	};
}
function isParsed(value) {
	return "program" in value && "invariant" in value && "bounds" in value;
}
function compactTrace(trace) {
	return trace.map((step) => {
		const timers = {};
		for (const [name, t] of Object.entries(step.state.timers)) timers[name] = {
			EN: t.EN,
			TT: t.TT,
			DN: t.DN,
			acc: t.acc,
			preset: t.preset
		};
		const input = { ...step.input };
		const bits = { ...step.state.bits };
		return {
			scan: step.snapshot.scan,
			input,
			energizedRungs: step.snapshot.rungs.filter((r) => r.condition).map((r) => r.id),
			bits,
			timers
		};
	});
}
function blameJson(blame) {
	return {
		summary: blame.summary,
		entries: blame.entries.map((e) => ({
			scan: e.scan,
			rungIndex: e.rungIndex,
			rungId: e.rungId,
			op: e.op,
			tag: e.tag,
			...e.status === void 0 ? {} : { status: e.status },
			value: e.value,
			sentence: e.sentence
		}))
	};
}
function verifyPlcIl(args) {
	const circuit = readCircuit(args);
	if (!isParsed(circuit)) return circuit;
	const result = verifyProgramBFS(circuit.program, circuit.invariant, circuit.bounds);
	if (!result.ok) return {
		ok: false,
		stage: "validate",
		errors: result.errors.map((e) => ({
			code: e.code,
			message: e.message
		}))
	};
	const r = result.receipt;
	return {
		ok: true,
		verdict: r.verdict,
		receipt: {
			circuitDigest: r.circuitDigest,
			invariant: r.invariant,
			exploredStates: r.exploredStates,
			depthReached: r.depthReached,
			maxDepth: r.maxDepth,
			maxStates: r.maxStates,
			boundHit: r.boundHit,
			truncated: r.truncated,
			counterexampleLength: r.counterexampleLength
		},
		blame: result.blame === void 0 ? null : blameJson(result.blame),
		counterexample: compactTrace(result.trace)
	};
}
function fmeaSweepIl(args) {
	const circuit = readCircuit(args);
	if (!isParsed(circuit)) return circuit;
	const result = runFmeaSweep(circuit.program, circuit.invariant, circuit.bounds);
	if (!result.ok) return {
		ok: false,
		stage: "validate",
		errors: result.errors.map((e) => ({
			code: e.code,
			message: e.message
		}))
	};
	const rows = result.rows.map((row) => ({
		input: row.input,
		stuck: row.stuck,
		verdict: row.verdict,
		depthReached: row.depthReached,
		exploredStates: row.exploredStates,
		boundHit: row.boundHit,
		truncated: row.truncated,
		wiringGuidance: row.wiringGuidance,
		counterexample: row.counterexample === void 0 ? null : compactTrace(row.counterexample)
	}));
	return {
		ok: true,
		invariant: renderInvariant(circuit.invariant),
		maxDepth: circuit.bounds.maxDepth,
		maxStates: circuit.bounds.maxStates,
		violations: rows.filter((r) => r.verdict === "VIOLATION").length,
		cases: rows.length,
		matrix: rows
	};
}
function listPresets() {
	return {
		ok: true,
		presets: PRESET_REGISTRY.map((p) => ({
			id: p.meta.id,
			title: p.meta.title,
			hazard: p.meta.hazard,
			consequence: p.meta.consequence,
			fix: p.meta.fix,
			invariant: renderInvariant(p.invariant),
			faultyIl: serializeCircuitToIl(p.faulty, p.invariant),
			fixedIl: serializeCircuitToIl(p.fixed, p.invariant)
		}))
	};
}
var IL_PROPERTIES = {
	il: {
		type: "string",
		description: "IEC 61131-3 Instruction List circuit: INPUTS/BITS/TIMERS declarations, one RUNG <id> block per rung (LD/LDN/AND/ANDN/AND(/OR/ORN/OR(/) then ST/S/R/TON outputs), and one INVARIANT line such as INVARIANT IMPLIES(E_Stop, NOT(Motor))."
	},
	maxDepth: {
		type: "integer",
		minimum: 0,
		maximum: MAX_DEPTH_LIMIT,
		description: `Maximum scan depth to explore. Default ${String(DEFAULT_BOUNDS.maxDepth)}.`
	},
	maxStates: {
		type: "integer",
		minimum: 1,
		maximum: MAX_STATES_LIMIT,
		description: `Maximum distinct states to explore. Default ${String(DEFAULT_BOUNDS.maxStates)}.`
	}
};
var TOOLS = [
	{
		name: "verify_plc_il",
		description: "Verify IEC 61131-3 IL text with the deterministic bounded BFS model checker. Returns verdict (SAFE, VIOLATION, BOUNDED_SAFE), receipt (exploredStates, depthReached, maxDepth, boundHit, truncated, circuitDigest), causal blame, and the minimum-depth counterexample trace.",
		inputSchema: {
			type: "object",
			properties: IL_PROPERTIES,
			required: ["il"],
			additionalProperties: false
		},
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false
		}
	},
	{
		name: "fmea_sweep_il",
		description: "Run the single-point sensor fault sweep on IEC 61131-3 IL text. Pins every input stuck-at-0 (open wire) and stuck-at-1 (welded switch), re-verifies each, and returns the fault matrix with wiring guidance and counterexamples.",
		inputSchema: {
			type: "object",
			properties: IL_PROPERTIES,
			required: ["il"],
			additionalProperties: false
		},
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false
		}
	},
	{
		name: "list_presets",
		description: "List the three built-in industrial hazard presets with hazard, consequence, fix, invariant, and the faulty and fixed IEC 61131-3 IL source.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false
		},
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false
		}
	}
];
function toolResult(payload, isError) {
	const content = [{
		type: "text",
		text: JSON.stringify(payload)
	}];
	return isError ? {
		content,
		isError: true
	} : { content };
}
function callTool(name, args) {
	try {
		const payload = name === "verify_plc_il" ? verifyPlcIl(args) : name === "fmea_sweep_il" ? fmeaSweepIl(args) : listPresets();
		return toolResult(payload, payload["ok"] === false);
	} catch (error) {
		return toolResult({
			ok: false,
			stage: "input",
			error: error instanceof Error ? error.message : String(error)
		}, true);
	}
}
var PARSE_ERROR = -32700;
var INVALID_REQUEST = -32600;
var METHOD_NOT_FOUND = -32601;
var INVALID_PARAMS = -32602;
function reply(id, result) {
	return JSON.stringify({
		jsonrpc: "2.0",
		id,
		result
	});
}
function fail(id, code, message) {
	return JSON.stringify({
		jsonrpc: "2.0",
		id,
		error: {
			code,
			message
		}
	});
}
/**
* Handles one JSON-RPC message (one line of input). Returns the serialized response, or
* `undefined` for notifications and client responses, which never get a reply.
*/
function handleMessage(line) {
	let message;
	try {
		message = JSON.parse(line);
	} catch {
		return fail(null, PARSE_ERROR, "Parse error.");
	}
	if (!isRecord(message) || message["jsonrpc"] !== "2.0") return fail(null, INVALID_REQUEST, "Expected a JSON-RPC 2.0 request object.");
	const method = message["method"];
	if (typeof method !== "string") return "result" in message || "error" in message ? void 0 : fail(null, INVALID_REQUEST, "Missing method.");
	if (!("id" in message)) return void 0;
	const id = message["id"];
	if (typeof id !== "string" && typeof id !== "number") return fail(null, INVALID_REQUEST, "id must be a string or number.");
	const params = isRecord(message["params"]) ? message["params"] : {};
	switch (method) {
		case "initialize": {
			const requested = params["protocolVersion"];
			return reply(id, {
				protocolVersion: typeof requested === "string" && SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
				capabilities: { tools: { listChanged: false } },
				serverInfo: {
					name: SERVER_NAME,
					version: SERVER_VERSION
				}
			});
		}
		case "ping": return reply(id, {});
		case "tools/list": return reply(id, { tools: TOOLS });
		case "tools/call": {
			const name = params["name"];
			if (typeof name !== "string" || !TOOLS.some((t) => t["name"] === name)) return fail(id, INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name : String(name)}.`);
			const args = params["arguments"];
			if (args !== void 0 && !isRecord(args)) return fail(id, INVALID_PARAMS, "arguments must be an object.");
			return reply(id, callTool(name, args ?? {}));
		}
		default: return fail(id, METHOD_NOT_FOUND, `Method not found: ${method}.`);
	}
}
function serve(proc) {
	let buffer = "";
	const dispatch = (line) => {
		if (line.trim() === "") return;
		const out = handleMessage(line);
		if (out !== void 0) proc.stdout.write(`${out}\n`);
	};
	proc.stdin.setEncoding("utf8");
	proc.stdin.on("data", (chunk) => {
		buffer += chunk;
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			dispatch(buffer.slice(0, newline));
			buffer = buffer.slice(newline + 1);
			newline = buffer.indexOf("\n");
		}
	});
	proc.stdin.on("end", () => {
		dispatch(buffer);
		buffer = "";
	});
}
var host = globalThis;
if (host.process !== void 0) serve(host.process);
export { handleMessage };
