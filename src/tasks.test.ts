import { describe, expect, it } from "vitest";
import {
	addTask,
	clearSection,
	columnsInList,
	daysUntil,
	deleteTask,
	clearPriority,
	editTask,
	emptyList,
	escalatePriorities,
	formatTask,
	getItems,
	insertTaskAfter,
	executeTasks,
	hasCheck,
	isDone,
	mergeSection,
	moveTask,
	normalize,
	parse,
	parseRepeat,
	parseTask,
	periodStart,
	renameDetails,
	renamePriority,
	renameSection,
	unknownPriorities,
	sanitize,
	serialize,
	TaskList,
	validateColumnName,
	validatePriorityName,
	toFileName,
} from "./tasks";

const COLUMNS = ["Open", "Done"];

const sample = `## Open
- a
- b
- c

## Done
- d

## Archive
- e
`;

function items(list: TaskList): Record<string, string[]> {
	return Object.fromEntries(list.sections.map((s) => [s.title, s.items]));
}

describe("parse / serialize", () => {
	it("round-trips the canonical format", () => {
		expect(serialize(normalize(parse(sample), COLUMNS))).toBe(sample);
	});

	it("parses sections and items", () => {
		expect(items(parse(sample))).toEqual({ Open: ["a", "b", "c"], Done: ["d"], Archive: ["e"] });
	});

	it("keeps preamble and unknown sections, accepts CRLF, merges duplicates", () => {
		const list = parse("# Title\r\n\r\n## open\r\n- x\r\n## Notes\r\n- kept\r\n## OPEN\r\n* y\r\n");
		expect(list.preamble).toBe("# Title");
		expect(items(list)).toEqual({ open: ["x", "y"], Notes: ["kept"] });
	});

	it("serializes an empty list with configured columns and Archive", () => {
		expect(serialize(normalize(emptyList(), COLUMNS))).toBe("## Open\n\n## Done\n\n## Archive\n");
	});

	it("reads the legacy Remove section as Archive", () => {
		const list = parse("## Open\n- a\n## Remove\n- r\n## Archive\n- s\n");
		expect(serialize(normalize(list, ["Open"]))).toBe("## Open\n- a\n\n## Archive\n- r\n- s\n");
	});
});

describe("normalize", () => {
	it("orders configured columns, then other sections, then Archive; uses configured titles", () => {
		const list = parse("## archive\n- r\n## Notes\n- n\n## done\n- d\n");
		const result = normalize(list, ["Doing", "Done"]);
		expect(result.sections.map((s) => s.title)).toEqual(["Doing", "Done", "Notes", "Archive"]);
		expect(getItems(result, "done")).toEqual(["d"]);
		expect(getItems(result, "Archive")).toEqual(["r"]);
	});
});

describe("columnsInList", () => {
	it("takes section headings in file order, skipping Archive", () => {
		const list = parse("Intro\n## Задачи\n- a\n## Archive\n- r\n## В работе\n## Готово\n- b\n");
		expect(columnsInList(list)).toEqual(["Задачи", "В работе", "Готово"]);
	});

	it("returns nothing for a file without sections", () => {
		expect(columnsInList(parse("Just text\n"))).toEqual([]);
	});
});

describe("sanitize", () => {
	it("joins lines into one", () => {
		expect(sanitize("  foo\nbar\r\n\n baz  ")).toBe("foo bar baz");
	});
});

describe("validateColumnName", () => {
	it("rejects empty, reserved and duplicate names", () => {
		expect(validateColumnName("", COLUMNS, -1)).not.toBeNull();
		expect(validateColumnName("archive", COLUMNS, -1)).not.toBeNull();
		expect(validateColumnName("remove", COLUMNS, -1)).not.toBeNull();
		expect(validateColumnName("done", COLUMNS, -1)).not.toBeNull();
		expect(validateColumnName("Doing", COLUMNS, -1)).toBeNull();
		// Renaming a column to itself with another case is allowed.
		expect(validateColumnName("done", COLUMNS, 1)).toBeNull();
	});
});

describe("task operations", () => {
	const list = parse(sample);

	it("adds to the end of a section, creating it if needed", () => {
		expect(getItems(addTask(list, "Done", "z"), "Done")).toEqual(["d", "z"]);
		expect(getItems(addTask(list, "Doing", "z"), "Doing")).toEqual(["z"]);
	});

	it("edits by index and falls back to text lookup", () => {
		expect(getItems(editTask(list, "Open", 1, "b", "B"), "Open")).toEqual(["a", "B", "c"]);
		expect(getItems(editTask(list, "Open", 0, "c", "C"), "Open")).toEqual(["a", "b", "C"]);
		expect(editTask(list, "Open", 0, "missing", "X")).toBe(list);
	});

	it("moves between sections", () => {
		const result = moveTask(list, "Open", 1, "b", "Done", 0);
		expect(getItems(result, "Open")).toEqual(["a", "c"]);
		expect(getItems(result, "Done")).toEqual(["b", "d"]);
	});

	it("reorders within a section", () => {
		expect(getItems(moveTask(list, "Open", 0, "a", "Open", 3), "Open")).toEqual(["b", "c", "a"]);
		expect(getItems(moveTask(list, "Open", 0, "a", "Open", 2), "Open")).toEqual(["b", "a", "c"]);
		expect(getItems(moveTask(list, "Open", 2, "c", "Open", 0), "Open")).toEqual(["c", "a", "b"]);
		expect(getItems(moveTask(list, "Open", 1, "b", "Open", 1), "Open")).toEqual(["a", "b", "c"]);
	});

	it("moves to Archive, clamping the index", () => {
		const result = moveTask(list, "Done", 0, "d", "Archive", Number.MAX_SAFE_INTEGER);
		expect(getItems(result, "Done")).toEqual([]);
		expect(getItems(result, "Archive")).toEqual(["e", "d"]);
	});

	it("does not mutate the input", () => {
		moveTask(list, "Open", 0, "a", "Done", 0);
		expect(getItems(list, "Open")).toEqual(["a", "b", "c"]);
	});
});

describe("section operations", () => {
	const list = parse(sample);

	it("renames a section keeping its tasks", () => {
		const result = renameSection(list, "Done", "Finished");
		expect(items(result)).toEqual({ Open: ["a", "b", "c"], Finished: ["d"], Archive: ["e"] });
	});

	it("merges into an existing section on rename", () => {
		const result = renameSection(parse("## Open\n- a\n## Old\n- x\n## Doing\n- y\n"), "Old", "Doing");
		expect(items(result)).toEqual({ Open: ["a"], Doing: ["y", "x"] });
	});

	it("merges a deleted column into another", () => {
		const result = mergeSection(list, "Open", "Done");
		expect(items(result)).toEqual({ Done: ["d", "a", "b", "c"], Archive: ["e"] });
	});

	it("deleting the only column recreates Open with all its tasks", () => {
		const result = normalize(mergeSection(parse("## Todo\n- a\n## Archive\n"), "Todo", "Open"), ["Open"]);
		expect(serialize(result)).toBe("## Open\n- a\n\n## Archive\n");
	});
});

describe("priorities", () => {
	it("parses and formats the priority tag", () => {
		expect(parseTask("plain task")).toEqual({ priority: null, deadline: null, execute: null, repeat: null, check: null, done: null, details: null, text: "plain task" });
		expect(parseTask("[Priority: High] urgent")).toEqual({ priority: "High", deadline: null, execute: null, repeat: null, check: null, done: null, details: null, text: "urgent" });
		expect(parseTask("[priority:  Very High ]x")).toEqual({ priority: "Very High", deadline: null, execute: null, repeat: null, check: null, done: null, details: null, text: "x" });
		expect(parseTask("see [Priority: High] later")).toEqual({
			priority: null,
			deadline: null,
			execute: null,
			repeat: null,
			check: null,
			done: null,
			details: null,
			text: "see [Priority: High] later",
		});
		expect(formatTask({ priority: null, deadline: null, execute: null, repeat: null, check: null, done: null, details: null, text: "a" })).toBe("a");
		expect(formatTask({ priority: "High", deadline: null, execute: null, repeat: null, check: null, done: null, details: null, text: "a" })).toBe("[Priority: High] a");
	});

	it("survives the Main.md round-trip", () => {
		const list = parse("## Open\n* [Priority: High] Задача с высоким приоритетом\n");
		expect(getItems(list, "Open")).toEqual(["[Priority: High] Задача с высоким приоритетом"]);
		expect(serialize(list)).toBe("## Open\n- [Priority: High] Задача с высоким приоритетом\n");
	});

	const list = parse("## Open\n- [Priority: High] a\n- [Priority: Low] b\n## Archive\n- [priority: high] c\n- d\n");

	it("renames tags in all sections, case-insensitively", () => {
		expect(items(renamePriority(list, "High", "Urgent"))).toEqual({
			Open: ["[Priority: Urgent] a", "[Priority: Low] b"],
			Archive: ["[Priority: Urgent] c", "d"],
		});
	});

	it("clears tags in all sections", () => {
		expect(items(clearPriority(list, "High"))).toEqual({
			Open: ["a", "[Priority: Low] b"],
			Archive: ["c", "d"],
		});
	});

	it("validates priority names", () => {
		const names = ["Normal", "High"];
		expect(validatePriorityName("", names, -1)).not.toBeNull();
		expect(validatePriorityName("high", names, -1)).not.toBeNull();
		expect(validatePriorityName("a]b", names, -1)).not.toBeNull();
		expect(validatePriorityName("Low", names, -1)).toBeNull();
		expect(validatePriorityName("Remove", names, -1)).toBeNull();
	});
});

describe("details", () => {
	it("parses the details tag after or before the priority", () => {
		const expected = { priority: "High", deadline: null, execute: null, repeat: null, check: null, done: null, details: "Note", text: "do it" };
		expect(parseTask("[Priority: High] [Details: [[Note]]] do it")).toEqual(expected);
		expect(parseTask("[Details:[[Note]]][Priority: High] do it")).toEqual(expected);
		expect(parseTask("[Details: [[Note]]] do it")).toEqual({ priority: null, deadline: null, execute: null, repeat: null, check: null, done: null, details: "Note", text: "do it" });
	});

	it("takes the link target without alias and heading", () => {
		expect(parseTask("[Details: [[Tasks/Note#Part|Alias]]] x").details).toBe("Tasks/Note");
	});

	it("formats the priority tag first and round-trips", () => {
		const line = "[Priority: High] [Details: [[Note]]] do it";
		expect(formatTask({ priority: "High", deadline: null, execute: null, repeat: null, check: null, done: null, details: "Note", text: "do it" })).toBe(line);
		expect(formatTask(parseTask(line))).toBe(line);
		expect(formatTask({ priority: null, deadline: null, execute: null, repeat: null, check: null, done: null, details: "Note", text: "x" })).toBe("[Details: [[Note]]] x");
	});

	it("keeps details when changing priorities", () => {
		const list = parse("## Open\n- [Priority: High] [Details: [[N]]] a\n");
		expect(getItems(renamePriority(list, "High", "Urgent"), "Open")).toEqual(["[Priority: Urgent] [Details: [[N]]] a"]);
		expect(getItems(clearPriority(list, "High"), "Open")).toEqual(["[Details: [[N]]] a"]);
	});

	const list = parse(
		"## Open\n- [Details: [[Old]]] text\n- [Details: [[tasks/old.md]]] other\n- [Details: [[Another]]] keep\n- plain\n",
	);

	it("renames matching details links", () => {
		expect(getItems(renameDetails(list, ["Old", "Tasks/Old"], "New", false), "Open")).toEqual([
			"[Details: [[New]]] text",
			"[Details: [[New]]] other",
			"[Details: [[Another]]] keep",
			"plain",
		]);
	});

	it("syncs the task text when asked", () => {
		expect(getItems(renameDetails(list, ["old"], "New", true), "Open")[0]).toBe("[Details: [[New]]] New");
	});

	it("makes file names from text", () => {
		expect(toFileName('  a/b: c*d?"e"<f>|g#h^i[j]  ')).toBe("a b c d e f g h i j");
		expect(toFileName("ends with dots...")).toBe("ends with dots");
		expect(toFileName("x".repeat(150))).toHaveLength(100);
		expect(toFileName("/// ")).toBe("");
	});
});

describe("deadlines", () => {
	it("parses the deadline tag in any order and case", () => {
		const expected = { priority: "High", deadline: "2026-10-30", execute: null, repeat: null, check: null, done: null, details: "N", text: "x" };
		expect(parseTask("[Priority: High] [Deadline: 2026-10-30] [Details: [[N]]] x")).toEqual(expected);
		expect(parseTask("[Details: [[N]]] [deadline:2026-10-30] [Priority: High] x")).toEqual(expected);
	});

	it("keeps an invalid date in the text", () => {
		expect(parseTask("[Deadline: 2026-13-40] x")).toEqual({
			priority: null,
			deadline: null,
			execute: null,
			repeat: null,
			check: null,
			done: null,
			details: null,
			text: "[Deadline: 2026-13-40] x",
		});
	});

	it("formats tags as priority, deadline, details", () => {
		const line = "[Priority: High] [Deadline: 2026-10-30] [Details: [[N]]] x";
		expect(formatTask({ priority: "High", deadline: "2026-10-30", execute: null, repeat: null, check: null, done: null, details: "N", text: "x" })).toBe(line);
		expect(formatTask(parseTask("[Details: [[N]]] [Deadline: 2026-10-30] [Priority: High] x"))).toBe(line);
		expect(formatTask({ priority: null, deadline: "2026-10-30", execute: null, repeat: null, check: null, done: null, details: null, text: "x" })).toBe(
			"[Deadline: 2026-10-30] x",
		);
	});

	it("keeps the deadline when changing priorities", () => {
		const list = parse("## Open\n- [Priority: High] [Deadline: 2026-10-30] a\n");
		expect(getItems(clearPriority(list, "High"), "Open")).toEqual(["[Deadline: 2026-10-30] a"]);
	});

	it("counts days across months and years", () => {
		expect(daysUntil("2026-10-22", "2026-10-29")).toBe(7);
		expect(daysUntil("2026-12-30", "2027-01-02")).toBe(3);
		expect(daysUntil("2026-03-01", "2026-02-27")).toBe(-2);
		expect(daysUntil("2026-10-22", "2026-10-22")).toBe(0);
	});

	it("escalates only default-priority tasks within the window", () => {
		const list = parse(
			[
				"## Open",
				"- [Deadline: 2026-10-24] soon",
				"- [Deadline: 2026-10-20] overdue",
				"- [Deadline: 2026-11-30] far",
				"- [Priority: Low] [Deadline: 2026-10-23] own priority",
				"- [Priority: Normal] [Deadline: 2026-10-23] explicit default",
				"- no deadline",
				"## Archive",
				"- [Deadline: 2026-10-23] removed",
			].join("\n"),
		);
		const result = escalatePriorities(list, "2026-10-22", 3, "High", "Normal");
		expect(getItems(result, "Open")).toEqual([
			"[Priority: High] [Deadline: 2026-10-24] soon",
			"[Priority: High] [Deadline: 2026-10-20] overdue",
			"[Deadline: 2026-11-30] far",
			"[Priority: Low] [Deadline: 2026-10-23] own priority",
			"[Priority: High] [Deadline: 2026-10-23] explicit default",
			"no deadline",
		]);
		expect(getItems(result, "Archive")).toEqual(["[Deadline: 2026-10-23] removed"]);
	});
});

describe("deleteTask", () => {
	const list = parse(sample);

	it("deletes by index and falls back to text lookup", () => {
		expect(getItems(deleteTask(list, "Open", 1, "b"), "Open")).toEqual(["a", "c"]);
		expect(getItems(deleteTask(list, "Open", 0, "c"), "Open")).toEqual(["a", "b"]);
	});

	it("leaves the list unchanged when the task is gone", () => {
		expect(deleteTask(list, "Open", 0, "missing")).toBe(list);
		expect(deleteTask(list, "Nope", 0, "a")).toBe(list);
	});
});

describe("clearSection", () => {
	it("empties one section and keeps the others", () => {
		const result = clearSection(parse(sample), "Archive");
		expect(items(result)).toEqual({ Open: ["a", "b", "c"], Done: ["d"], Archive: [] });
	});
});

describe("recurring tasks", () => {
	it("parses and normalizes repeat and done tags", () => {
		expect(parseTask("[Repeat: daily 9:05] [Done: 2026-10-22 18:40] Зарядка")).toEqual({
			priority: null,
			deadline: null,
			execute: null,
			repeat: "daily 09:05",
			check: null,
			done: "2026-10-22 18:40",
			details: null,
			text: "Зарядка",
		});
		expect(parseTask("[repeat: WEEKLY] x").repeat).toBe("weekly");
	});

	it("keeps invalid repeat and done values in the text", () => {
		expect(parseTask("[Repeat: sometimes] x").text).toBe("[Repeat: sometimes] x");
		expect(parseTask("[Repeat: weekly 10:00] x").repeat).toBeNull();
		expect(parseTask("[Repeat: daily 25:00] x").repeat).toBeNull();
		expect(parseTask("[Done: 2026-10-22 25:61] x").done).toBeNull();
	});

	it("formats tags as priority, deadline, repeat, done, details", () => {
		const line = "[Priority: High] [Deadline: 2026-10-30] [Repeat: monthly] [Done: 2026-10-01 08:00] [Details: [[N]]] x";
		expect(formatTask(parseTask("[Details: [[N]]] [Done: 2026-10-01 08:00] [Repeat: monthly] [Deadline: 2026-10-30] [Priority: High] x"))).toBe(line);
		expect(formatTask(parseTask(line))).toBe(line);
	});

	it("parses the check tag and decides whether a card has a checkbox", () => {
		expect(parseTask("[Check: yes] x")).toMatchObject({ check: true, text: "x" });
		expect(parseTask("[Check: no] x").check).toBe(false);
		expect(formatTask(parseTask("[Check: no] [Done: 2026-10-01 08:00] x"))).toBe("[Check: no] [Done: 2026-10-01 08:00] x");
		expect(hasCheck(parseTask("x"), false)).toBe(false);
		expect(hasCheck(parseTask("x"), true)).toBe(true);
		expect(hasCheck(parseTask("[Check: no] x"), true)).toBe(false);
		expect(hasCheck(parseTask("[Check: yes] x"), false)).toBe(true);
		expect(hasCheck(parseTask("[Repeat: daily] [Check: no] x"), false)).toBe(true);
	});

	it("rewrites the task line on arrival in moveTask", () => {
		const list = parse("## Open\n- a\n\n## Done\n- d\n");
		const result = moveTask(list, "Open", 0, "a", "Done", 0, (raw) => `[Check: yes] ${raw}`);
		expect(getItems(result, "Done")).toEqual(["[Check: yes] a", "d"]);
		expect(getItems(result, "Open")).toEqual([]);
	});

	it("parses the execute tag and formats it after the deadline", () => {
		expect(parseTask("[Execute: 2026-10-23] x")).toMatchObject({ execute: "2026-10-23", text: "x" });
		expect(parseTask("[Execute: 2026-13-45] x").execute).toBeNull();
		const line = "[Priority: High] [Deadline: 2026-10-30] [Execute: 2026-10-25] [Repeat: weekly] x";
		expect(formatTask(parseTask("[Repeat: weekly] [Execute: 2026-10-25] [Deadline: 2026-10-30] [Priority: High] x"))).toBe(line);
	});

	describe("executeTasks", () => {
		const sample = parse("## Open\n- [Execute: 2026-10-22] a\n- b\n- [Execute: 2026-10-30] c\n\n## Done\n- [Execute: 2026-10-01] d\n\n## Archive\n- [Execute: 2026-10-01] e\n");
		const today = "2026-10-22";

		it("archives due tasks, clears the date and leaves Archive alone", () => {
			const { list, deleted } = executeTasks(sample, today, "archive", "Done");
			expect(items(list)).toEqual({ Open: ["b", "[Execute: 2026-10-30] c"], Done: [], Archive: ["[Execute: 2026-10-01] e", "a", "d"] });
			expect(deleted).toEqual([]);
		});

		it("moves due tasks to a column; ones already there just lose the date", () => {
			const { list } = executeTasks(sample, today, "move", "Done");
			expect(items(list)).toEqual({ Open: ["b", "[Execute: 2026-10-30] c"], Done: ["d", "a"], Archive: ["[Execute: 2026-10-01] e"] });
		});

		it("deletes due tasks and returns them", () => {
			const { list, deleted } = executeTasks(sample, today, "delete", "Done");
			expect(items(list)).toEqual({ Open: ["b", "[Execute: 2026-10-30] c"], Done: [], Archive: ["[Execute: 2026-10-01] e"] });
			expect(deleted.map((d) => d.text)).toEqual(["a", "d"]);
		});

		it("only clears the date with reset", () => {
			const { list } = executeTasks(sample, today, "reset", "Done");
			expect(items(list)).toEqual({ Open: ["a", "b", "[Execute: 2026-10-30] c"], Done: ["d"], Archive: ["[Execute: 2026-10-01] e"] });
		});
	});

	it("parses repeat rules", () => {
		expect(parseRepeat("daily")).toEqual({ kind: "daily" });
		expect(parseRepeat("daily 7:30")).toEqual({ kind: "daily", time: "07:30" });
		expect(parseRepeat("yearly")).toEqual({ kind: "yearly" });
		expect(parseRepeat("hourly 10:00")).toBeNull();
	});

	// 2026-10-22 is a Thursday.
	const now = new Date(2026, 9, 22, 14, 37);
	const start = (rule: string, at = now) => periodStart(parseRepeat(rule)!, at);

	it("computes calendar period starts", () => {
		expect(start("hourly")).toEqual(new Date(2026, 9, 22, 14, 0));
		expect(start("daily")).toEqual(new Date(2026, 9, 22));
		expect(start("daily 09:00")).toEqual(new Date(2026, 9, 22, 9, 0));
		expect(start("daily 18:00")).toEqual(new Date(2026, 9, 21, 18, 0));
		expect(start("weekly")).toEqual(new Date(2026, 9, 19));
		expect(start("weekly", new Date(2026, 9, 25, 23, 0))).toEqual(new Date(2026, 9, 19));
		expect(start("weekly", new Date(2026, 9, 26, 0, 1))).toEqual(new Date(2026, 9, 26));
		expect(start("monthly")).toEqual(new Date(2026, 9, 1));
		expect(start("yearly")).toEqual(new Date(2026, 0, 1));
	});

	it("counts tasks as checked within the current period only", () => {
		const done = (line: string) => isDone(parseTask(line), now);
		expect(done("[Repeat: daily] [Done: 2026-10-21 23:59] yesterday")).toBe(false);
		expect(done("[Repeat: daily] [Done: 2026-10-22 00:00] today")).toBe(true);
		expect(done("[Repeat: hourly] [Done: 2026-10-22 13:59] last hour")).toBe(false);
		expect(done("[Repeat: daily 09:00] [Done: 2026-10-22 08:59] before nine")).toBe(false);
		expect(done("[Repeat: daily 09:00] [Done: 2026-10-22 09:00] after nine")).toBe(true);
		expect(done("[Repeat: daily] unchecked")).toBe(false);
		expect(done("[Done: 2026-01-01 00:00] not recurring")).toBe(true);
	});
});

describe("weekly and monthly rules with a time", () => {
	it("parses and normalizes them", () => {
		expect(parseRepeat("weekly Wed 9:00")).toEqual({ kind: "weekly", weekday: 3, time: "09:00" });
		expect(parseRepeat("monthly 15 18:30")).toEqual({ kind: "monthly", day: 15, time: "18:30" });
		expect(parseTask("[Repeat: WEEKLY sun 07:00] x").repeat).toBe("weekly sun 07:00");
		expect(parseTask("[Repeat: monthly 31 10:00] x").repeat).toBe("monthly 31 10:00");
	});

	it("rejects malformed rules", () => {
		expect(parseRepeat("weekly wed")).toBeNull();
		expect(parseRepeat("weekly funday 09:00")).toBeNull();
		expect(parseRepeat("monthly 32 09:00")).toBeNull();
		expect(parseRepeat("monthly 0 09:00")).toBeNull();
		expect(parseRepeat("daily mon 09:00")).toBeNull();
		expect(parseRepeat("yearly 1 09:00")).toBeNull();
	});

	const start = (rule: string, at: Date) => periodStart(parseRepeat(rule)!, at);

	it("starts weekly periods at the chosen weekday and time", () => {
		// 2026-10-22 is a Thursday.
		expect(start("weekly thu 09:00", new Date(2026, 9, 22, 14, 0))).toEqual(new Date(2026, 9, 22, 9, 0));
		expect(start("weekly thu 18:00", new Date(2026, 9, 22, 14, 0))).toEqual(new Date(2026, 9, 15, 18, 0));
		expect(start("weekly mon 09:00", new Date(2026, 9, 22, 14, 0))).toEqual(new Date(2026, 9, 19, 9, 0));
		expect(start("weekly sun 20:00", new Date(2026, 9, 22, 14, 0))).toEqual(new Date(2026, 9, 18, 20, 0));
	});

	it("starts monthly periods at the chosen day, clamped to the month's end", () => {
		expect(start("monthly 15 09:00", new Date(2026, 9, 22))).toEqual(new Date(2026, 9, 15, 9, 0));
		expect(start("monthly 25 09:00", new Date(2026, 9, 22))).toEqual(new Date(2026, 8, 25, 9, 0));
		expect(start("monthly 31 09:00", new Date(2026, 1, 28, 10, 0))).toEqual(new Date(2026, 1, 28, 9, 0));
		expect(start("monthly 31 09:00", new Date(2026, 2, 15))).toEqual(new Date(2026, 1, 28, 9, 0));
		expect(start("monthly 10 09:00", new Date(2026, 0, 5))).toEqual(new Date(2025, 11, 10, 9, 0));
	});
});

describe("insertTaskAfter", () => {
	const list = parse(sample);

	it("inserts right after the anchor, found by index or text", () => {
		expect(getItems(insertTaskAfter(list, "Open", 0, "a", "a2"), "Open")).toEqual(["a", "a2", "b", "c"]);
		expect(getItems(insertTaskAfter(list, "Open", 0, "b", "b2"), "Open")).toEqual(["a", "b", "b2", "c"]);
	});

	it("appends when the anchor is gone", () => {
		expect(getItems(insertTaskAfter(list, "Open", 0, "missing", "x"), "Open")).toEqual(["a", "b", "c", "x"]);
	});
});

describe("unknownPriorities", () => {
	it("lists tag names missing from the known priorities, once each, in order", () => {
		const list = parse(
			[
				"## Open",
				"- [Priority: High] a",
				"- [Priority: minor] b",
				"- plain",
				"- [Priority: MINOR] c",
				"## Archive",
				"- [Priority: Someday] d",
			].join("\n"),
		);
		expect(unknownPriorities(list, ["Normal", "high"])).toEqual(["minor", "Someday"]);
		expect(unknownPriorities(list, ["Normal", "High", "Minor", "someday"])).toEqual([]);
	});
});
