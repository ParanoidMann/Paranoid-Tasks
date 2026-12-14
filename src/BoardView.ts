import { ItemView, MarkdownView, Menu, Notice, Platform, setIcon, TAbstractFile, TFile, WorkspaceLeaf } from "obsidian";
import { formatDate, t, TranslationKey } from "./i18n";
import type ParanoidTasksPlugin from "./main";
import type { ColumnConfig, Priority } from "./settings";
import {
	addTask,
	editTask,
	formatTask,
	getItems,
	insertTaskAfter,
	isDone,
	moveTask,
	parseTask,
	ARCHIVE_SECTION,
	sameTitle,
	TaskList,
	clearSection,
	daysUntil,
	deleteTask as deleteTaskLine,
	formatDoneTime,
	ParsedTask,
	hasCheck,
	parseRepeat,
	RepeatRule,
	toFileName,
	toISODate,
} from "./tasks";
import { ensureTaskFile, readTasks, taskFilePath, updateTasks } from "./taskStore";
import { ConfirmModal } from "./ConfirmModal";
import { hapticTap } from "./haptics";
import { TaskModal, TaskModalResult } from "./TaskModal";
import {
	checkDetailsName,
	createDetails,
	openDetails,
	renameDetailsFile,
	resolveDetails,
	trashDetails,
} from "./details";

export const VIEW_TYPE_BOARD = "paranoid-tasks-board";

/** How long a finger has to rest on a card to open its menu (mobile), and how far it may move meanwhile. */
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;

/** Human-readable repeat rule, e.g. "Every day at 09:00". */
function repeatLabel(rule: RepeatRule): string {
	const time = rule.time;
	if (!time) return t(`repeat.${rule.kind}`);
	if (rule.kind === "weekly" && rule.weekday) {
		return t("repeat.weeklyAtTime", { weekday: t(`weekdayOn.${rule.weekday}` as TranslationKey), time });
	}
	if (rule.kind === "monthly" && rule.day) return t("repeat.monthlyAtTime", { day: rule.day, time });
	return t("repeat.dailyAtTime", { time });
}

/** How a column of cards is drawn. */
interface ColumnView {
	/** Section in the task file. */
	section: string;
	/** Label in the header (differs from the section only for Archive). */
	title: string;
	collapsible: boolean;
	showCount: boolean;
	canAdd: boolean;
	/** Shows a "Clear" button in the header that calls this. */
	onClear?: () => void;
}

interface DragState {
	section: string;
	index: number;
	text: string;
}

/** What happens when a dragged card or column is over an element (desktop drag events or a touch drag). */
interface DropTarget {
	over(x: number, y: number): void;
	leave(): void;
	drop(x: number, y: number): void;
}

interface TouchGestureOptions {
	/** The finger rested long enough and was lifted without moving. */
	onLongPress?: (x: number, y: number) => void;
	/** The finger rested long enough, then moved: a drag starts. */
	drag?: {
		/** Marks what is dragged (this.dragged / this.draggedColumn). */
		start: () => void;
		/** Drop targets by column element. */
		targets: WeakMap<HTMLElement, DropTarget>;
		/** Element shown under the finger while dragging (a copy of it); the touched element by default. */
		ghostOf?: HTMLElement;
	};
	/** Touches starting on these elements (e.g. buttons inside a column header) are ignored. */
	ignore?: string;
}

/** A touch drag in progress. */
interface TouchDrag {
	move(x: number, y: number): void;
	drop(): void;
	cancel(): void;
}

/** Distance from the board edge where a touch drag scrolls the board, and the top speed (px per frame). */
const AUTO_SCROLL_EDGE_PX = 56;
const AUTO_SCROLL_SPEED_PX = 14;

export class BoardView extends ItemView {
	private dragged: DragState | null = null;
	/** Index of the column being dragged, or null. */
	private draggedColumn: number | null = null;
	/** Where dragged cards / columns can be dropped, by column element; filled on render. */
	private cardTargets = new WeakMap<HTMLElement, DropTarget>();
	private columnTargets = new WeakMap<HTMLElement, DropTarget>();
	/**
	 * Set while a finger holds a card or column long enough to drag it (mobile). Redraws wait until the
	 * touch ends: the touched element would be replaced and the drag would lose its targets.
	 */
	private touchBusy = false;
	private pendingRender: TaskList | null = null;
	private dropIndicator: HTMLElement | null = null;
	private renderToken = 0;
	/** The list last drawn and the checked state of its tasks at that time, see refreshIfDoneChanged. */
	private rendered: { list: TaskList; done: string } | null = null;
	/** Show the Archive section as a column (toggled from the view header; not saved). */
	private showRemoved = false;
	private removedAction: HTMLElement | null = null;
	/** Opens the long-press menu of a card; used by the console helper (see devCardMenu in main.ts). */
	private cardMenus = new WeakMap<HTMLElement, (position: { x: number; y: number }) => void>();

	constructor(leaf: WorkspaceLeaf, private plugin: ParanoidTasksPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_BOARD;
	}

	getDisplayText(): string {
		return this.plugin.boardTitle();
	}

	getIcon(): string {
		return this.plugin.settings.boardIcon;
	}

	async onOpen(): Promise<void> {
		// Each action is placed to the left of the previous one: archive, file, then the "more" menu.
		this.addAction("file-text", t("board.openFile"), () => void this.openTaskFile());
		this.removedAction = this.addAction("archive", t("board.showRemoved"), () => {
			this.showRemoved = !this.showRemoved;
			void this.refresh();
		});
		// Main.md content changes redraw the board; any note appearing, disappearing or
		// being renamed may change whether a details link resolves.
		const onMainChange = (file: TAbstractFile) => {
			if (file.path === taskFilePath()) void this.refresh();
		};
		const onNoteChange = (file: TAbstractFile) => {
			if (file instanceof TFile && file.extension === "md") void this.refresh();
		};
		this.registerEvent(this.app.vault.on("modify", onMainChange));
		this.registerEvent(this.app.vault.on("create", onNoteChange));
		this.registerEvent(this.app.vault.on("delete", onNoteChange));
		this.registerEvent(this.app.vault.on("rename", onNoteChange));

		if (Platform.isMobile) {
			// During a sideways swipe Obsidian sets overflow-y: hidden on scroll containers and restores it
			// when the touch ends, but it learns that from a "touchend" on window. If the board redraws
			// mid-touch (Main.md changed), the touched card is gone, its touchend never reaches window, and
			// the board stays unscrollable (pulling down then opens Obsidian's pull action). A new touch
			// means the previous one is over, so clear what Obsidian left; capture runs before its handler.
			this.registerDomEvent(
				this.contentEl,
				"touchstart",
				(e) => {
					if (e.touches.length !== 1) return;
					const style = this.contentEl.style;
					style.overflowY = "";
					style.overscrollBehaviorX = "";
					style.scrollbarGutter = "";
				},
				{ capture: true, passive: true },
			);
		}

		try {
			await ensureTaskFile(this.app, this.plugin.columnNames());
		} catch (e) {
			new Notice(t("notice.error", { message: (e as Error).message }));
		}
		await this.refresh();
	}

	/** Opens the task file as a note: switches to its tab if it is already open, otherwise opens a new one. */
	private async openTaskFile(): Promise<void> {
		try {
			const file = await ensureTaskFile(this.app, this.plugin.columnNames());
			const { workspace } = this.app;
			const existing = workspace.getLeavesOfType("markdown").find((leaf) => leaf.view instanceof MarkdownView && leaf.view.file === file);
			if (existing) {
				await workspace.revealLeaf(existing);
				return;
			}
			await workspace.getLeaf("tab").openFile(file);
		} catch (e) {
			new Notice(t("notice.error", { message: (e as Error).message }));
		}
	}

	async onClose(): Promise<void> {
		this.contentEl.empty();
	}

	async refresh(): Promise<void> {
		const token = ++this.renderToken;
		const list = await readTasks(this.app);
		// A newer refresh started while we were reading; let it win.
		if (token !== this.renderToken) return;
		this.render(list);
	}

	/** Redraws the board if a recurring task's period has passed since it was drawn, so its check mark goes away. */
	refreshIfDoneChanged(): void {
		if (this.rendered && doneSignature(this.rendered.list, new Date()) !== this.rendered.done) {
			this.render(this.rendered.list);
		}
	}

	private async mutate(fn: (list: TaskList) => TaskList): Promise<void> {
		try {
			await updateTasks(this.app, this.plugin.columnNames(), fn);
		} catch (e) {
			new Notice(t("notice.error", { message: (e as Error).message }));
		}
	}

	private render(list: TaskList): void {
		if (this.touchBusy) {
			this.pendingRender = list;
			return;
		}
		this.rendered = { list, done: doneSignature(list, new Date()) };
		const root = this.contentEl;
		root.empty();
		root.addClass("paranoid-board");
		this.dropIndicator = null;

		this.removedAction?.setAttr("aria-label", t(this.showRemoved ? "board.hideRemoved" : "board.showRemoved"));
		this.removedAction?.toggleClass("is-active", this.showRemoved);

		// Columns come from settings, then Archive; reversed, the whole board is laid out back to front.
		const { columns, reverseColumns } = this.plugin.settings;
		if (reverseColumns) this.renderArchive(root, list);
		const order = columns.map((column, index) => ({ column, index }));
		if (reverseColumns) order.reverse();
		for (const { column, index } of order) {
			// Collapsed state is kept while collapsing is off, so it comes back when re-enabled.
			const items = getItems(list, column.name);
			const columnEl =
				column.collapsible && column.collapsed
					? this.renderCollapsedColumn(root, column, items)
					: this.renderColumn(root, items, {
							section: column.name,
							title: column.name,
							collapsible: column.collapsible,
							showCount: column.showCount,
							canAdd: true,
						});
			this.setupColumnDrag(columnEl, index);
		}
		if (!reverseColumns) this.renderArchive(root, list);
	}

	/**
	 * Archive is a drop zone unless shown as a column. Never on mobile: cards are archived from the
	 * long-press menu there, so the setting is ignored.
	 */
	private renderArchive(root: HTMLElement, list: TaskList): void {
		const { removeZone } = this.plugin.settings;
		if (this.showRemoved) {
			const column = this.renderColumn(root, getItems(list, ARCHIVE_SECTION), {
				section: ARCHIVE_SECTION,
				title: t("board.removeTitle"),
				collapsible: false,
				showCount: true,
				canAdd: false,
				onClear: () => this.confirmClearRemoved(list),
			});
			column.addClass("paranoid-removed-column");
		} else if (removeZone !== "never" && !Platform.isMobile) {
			this.renderRemoveZone(root, removeZone === "drag");
		}
	}

	/**
	 * Lets the column be reordered by dragging its header (or the whole strip
	 * when collapsed), unless disabled in settings. On mobile with a hand-made touch drag (long press,
	 * then move): a native drag started by a touch that does not end cleanly can leave iOS unable to
	 * scroll until Obsidian is restarted.
	 */
	private setupColumnDrag(column: HTMLElement, index: number): void {
		if (!this.plugin.settings.columnDrag) return;
		const handle = column.hasClass("is-collapsed")
			? column
			: column.querySelector<HTMLElement>(".paranoid-column-header");
		if (!handle) return;
		handle.addClass("paranoid-column-handle");

		this.addDropTarget(column, this.columnTargets, () => this.draggedColumn !== null, {
			over: (x, y) => {
				const before = this.isFirstHalf(column, x, y);
				this.clearColumnDropMarks();
				column.addClass(before ? "is-drop-before" : "is-drop-after");
			},
			leave: () => this.clearColumnDropMarks(),
			drop: (x, y) => {
				const from = this.draggedColumn;
				this.endDrag();
				if (from === null) return;
				// Reversed, the visual "before" is after the column in settings order.
				const before = this.isFirstHalf(column, x, y) !== this.plugin.settings.reverseColumns;
				const to = before ? index : index + 1;
				void this.plugin.moveColumnTo(from, to).catch((err: Error) => new Notice(t("notice.error", { message: err.message })));
			},
		});

		if (Platform.isMobile) {
			this.touchGesture(handle, {
				ignore: "button, .clickable-icon",
				drag: {
					start: () => {
						this.draggedColumn = index;
						column.addClass("is-dragging");
					},
					targets: this.columnTargets,
					ghostOf: column,
				},
			});
			return;
		}

		handle.draggable = true;
		handle.addEventListener("dragstart", (e) => {
			this.draggedColumn = index;
			e.dataTransfer?.setData("text/plain", this.plugin.settings.columns[index].name);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
			column.addClass("is-dragging");
		});
		handle.addEventListener("dragend", () => {
			column.removeClass("is-dragging");
			this.endDrag();
		});
	}

	/**
	 * Registers `target` for touch drags in `targets` and wires it to desktop drag events,
	 * which it handles while `accepts()` (i.e. the right kind of thing is dragged).
	 */
	private addDropTarget(
		el: HTMLElement,
		targets: WeakMap<HTMLElement, DropTarget>,
		accepts: () => boolean,
		target: DropTarget,
	): void {
		targets.set(el, target);
		el.addEventListener("dragover", (e) => {
			if (!accepts()) return;
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
			target.over(e.clientX, e.clientY);
		});
		el.addEventListener("dragleave", (e) => {
			if (!el.contains(e.relatedTarget as Node | null)) target.leave();
		});
		el.addEventListener("drop", (e) => {
			if (!accepts()) return;
			e.preventDefault();
			target.drop(e.clientX, e.clientY);
		});
	}

	/** Whether a point is in the left half of a column, or the top half when columns are stacked (phones). */
	private isFirstHalf(el: HTMLElement, x: number, y: number): boolean {
		const rect = el.getBoundingClientRect();
		return getComputedStyle(this.contentEl).flexDirection === "column"
			? y < rect.top + rect.height / 2
			: x < rect.left + rect.width / 2;
	}

	private clearColumnDropMarks(): void {
		this.contentEl
			.querySelectorAll(".is-drop-before, .is-drop-after")
			.forEach((el) => el.removeClasses(["is-drop-before", "is-drop-after"]));
	}

	private renderColumn(root: HTMLElement, items: string[], view: ColumnView): HTMLElement {
		const { section, title } = view;
		const column = root.createDiv({ cls: "paranoid-column" });

		const header = column.createDiv({ cls: "paranoid-column-header" });
		if (view.collapsible) {
			const toggle = header.createDiv({
				cls: "clickable-icon paranoid-collapse-toggle",
				attr: { "aria-label": t("board.collapseColumn") },
			});
			setIcon(toggle, "chevron-down");
			toggle.addEventListener("click", () => void this.plugin.setCollapsed(section, true));
		}
		header.createSpan({ cls: "paranoid-column-title", text: title });
		if (view.showCount) {
			header.createSpan({ cls: "paranoid-column-count", text: String(items.length) });
		}
		if (view.onClear) {
			const onClear = view.onClear;
			const clear = header.createEl("button", { cls: "paranoid-clear", text: t("board.clear") });
			clear.disabled = items.length === 0;
			clear.addEventListener("click", () => onClear());
		}
		if (view.canAdd) {
			const addButton = header.createDiv({
				cls: "clickable-icon paranoid-add",
				attr: { "aria-label": t("board.addTask") },
			});
			setIcon(addButton, "plus");
			addButton.addEventListener("click", () => {
				this.openTaskModal(t("board.newTaskTitle"), "", (l, line) => addTask(l, section, line));
			});
		}

		const cardList = column.createDiv({ cls: "paranoid-cards" });
		items.forEach((text, index) => this.renderCard(cardList, section, index, text));

		this.addDropTarget(column, this.cardTargets, () => this.dragged !== null, {
			over: (_x, y) => this.showIndicator(cardList, this.dropIndex(cardList, y)),
			leave: () => this.hideIndicator(),
			drop: (_x, y) => this.drop(section, this.dropIndex(cardList, y)),
		});
		return column;
	}

	/** Narrow vertical strip with the title; click expands, dropping a card appends it to the column. */
	private renderCollapsedColumn(root: HTMLElement, config: ColumnConfig, items: string[]): HTMLElement {
		const section = config.name;
		const column = root.createDiv({
			cls: "paranoid-column is-collapsed",
			attr: { "aria-label": t("board.expandColumn", { name: section }) },
		});
		setIcon(column.createDiv({ cls: "paranoid-collapse-toggle" }), "chevron-right");
		column.createDiv({ cls: "paranoid-column-title", text: section });
		if (config.showCount) {
			column.createDiv({ cls: "paranoid-column-count", text: String(items.length) });
		}
		column.addEventListener("click", () => void this.plugin.setCollapsed(section, false));

		this.addDropTarget(column, this.cardTargets, () => this.dragged !== null, {
			over: () => column.addClass("is-drop-target"),
			leave: () => column.removeClass("is-drop-target"),
			drop: () => this.drop(section, Number.MAX_SAFE_INTEGER),
		});
		return column;
	}

	/** `text` is the raw line from Main.md, including the priority tag. */
	private renderCard(cardList: HTMLElement, section: string, index: number, text: string): void {
		const task = parseTask(text);
		const priority = this.findPriority(task.priority);
		const card = cardList.createDiv({ cls: "paranoid-card" });
		// On mobile, cards are dragged with a hand-made touch drag instead (see setupColumnDrag for why).
		card.draggable = !Platform.isMobile;

		if (hasCheck(task, this.plugin.settings.checkAlways)) {
			const checkbox = card.createEl("input", {
				type: "checkbox",
				cls: "task-list-item-checkbox paranoid-card-checkbox",
				attr: { "aria-label": t("board.markDone") },
			});
			checkbox.checked = isDone(task, new Date());
			if (checkbox.checked) card.addClass("is-done");
			checkbox.addEventListener("click", (e) => {
				e.stopPropagation();
				const line = formatTask({ ...task, done: checkbox.checked ? formatDoneTime(new Date()) : null });
				void this.mutate((l) => editTask(l, section, index, text, line));
			});
		}

		if (priority) {
			const symbol = card.createSpan({ cls: "paranoid-priority", text: priority.symbol });
			// The color is user-defined, so it is passed to CSS as a variable.
			symbol.setCssProps({ "--paranoid-priority-color": priority.color });
			symbol.setAttr("aria-label", priority.name);
		} else {
			card.createSpan({
				cls: "paranoid-priority is-unknown",
				text: "?",
				attr: { "aria-label": t("board.unknownPriority", { name: task.priority ?? "" }) },
			});
		}
		const body = card.createDiv({ cls: "paranoid-card-body" });
		body.createDiv({ cls: "paranoid-card-text", text: task.text });
		if (task.deadline && this.plugin.settings.deadlineShow) {
			const overdue = daysUntil(toISODate(new Date()), task.deadline) < 0;
			body.createDiv({
				cls: "paranoid-card-deadline" + (overdue ? " is-overdue" : ""),
				text: t("board.deadline", { date: formatDate(task.deadline) }),
			});
		}
		if (task.execute && this.plugin.settings.executeShow) {
			const execute = body.createDiv({ cls: "paranoid-card-repeat" });
			setIcon(execute.createSpan({ cls: "paranoid-card-repeat-icon" }), "calendar-check");
			execute.createSpan({ text: t("board.execute", { date: formatDate(task.execute) }) });
		}
		const rule = task.repeat ? parseRepeat(task.repeat) : null;
		if (rule && this.plugin.settings.repeatShow) {
			const repeat = body.createDiv({ cls: "paranoid-card-repeat" });
			setIcon(repeat.createSpan({ cls: "paranoid-card-repeat-icon" }), "repeat");
			repeat.createSpan({ text: repeatLabel(rule) });
		}

		if (task.details && this.plugin.settings.showDetailsIcon) {
			const details = task.details;
			const missing = !resolveDetails(this.app, details);
			const icon = card.createDiv({
				cls: "clickable-icon paranoid-details-icon" + (missing ? " is-missing" : ""),
				attr: {
					"aria-label": missing ? t("board.detailsMissing", { name: details }) : t("board.openDetails", { name: details }),
				},
			});
			setIcon(icon, "file-text");
			icon.addEventListener("click", (e) => {
				e.stopPropagation();
				if (!missing) void openDetails(this.app, details, this.leaf);
			});
		}

		const edit = () =>
			this.openTaskModal(
				t("board.editTaskTitle"),
				text,
				(l, line) => editTask(l, section, index, text, line),
				() => this.deleteTask(section, index, text),
				(raw) => this.openTaskModal(t("board.duplicateTaskTitle"), raw, (l, line) => insertTaskAfter(l, section, index, text, line)),
			);
		let longPressed = false;
		card.addEventListener("click", () => {
			// The tap that ends a long press already opened the menu.
			if (longPressed) {
				longPressed = false;
				return;
			}
			edit();
		});
		this.cardMenus.set(card, (position) => this.showCardMenu(position, section, index, text, edit));
		if (Platform.isMobile) {
			// Reset on every touch: a long press is not always followed by a click.
			card.addEventListener("touchstart", () => (longPressed = false), { passive: true });
			this.touchGesture(card, {
				onLongPress: (x, y) => {
					longPressed = true;
					this.showCardMenu({ x, y }, section, index, text, edit);
				},
				drag: {
					start: () => {
						this.dragged = { section, index, text };
						card.addClass("is-dragging");
						this.contentEl.addClass("is-dragging-card");
					},
					targets: this.cardTargets,
				},
			});
		}
		card.addEventListener("dragstart", (e) => {
			this.dragged = { section, index, text };
			e.dataTransfer?.setData("text/plain", text);
			if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
			card.addClass("is-dragging");
			// Changing layout inside dragstart can cancel the drag in Chromium, so reveal the zone a tick later.
			window.setTimeout(() => {
				if (this.dragged) this.contentEl.addClass("is-dragging-card");
			});
		});
		card.addEventListener("dragend", () => {
			card.removeClass("is-dragging");
			this.endDrag();
		});
	}

	/**
	 * Touch gestures on `el` (mobile). A finger resting without moving for LONG_PRESS_MS makes the press
	 * "long" (`el` gets "is-long-pressed"); then lifting it calls `onLongPress`, and moving it starts a drag.
	 * A finger that moves earlier is a scroll and is left alone. Hand-made because iOS does not fire
	 * "contextmenu" on a long press and native drag and drop breaks scrolling there. The menu opens only
	 * after the finger is lifted: opened in the middle of a touch, Obsidian's mobile menu sheet could
	 * leave the board unable to scroll.
	 */
	private touchGesture(el: HTMLElement, options: TouchGestureOptions): void {
		let timer: number | null = null;
		let ready = false;
		let start = { x: 0, y: 0 };
		let drag: TouchDrag | null = null;

		const reset = () => {
			if (timer !== null) window.clearTimeout(timer);
			timer = null;
			el.removeClass("is-long-pressed");
			const cancelled = drag;
			drag = null;
			cancelled?.cancel();
			if (ready) {
				ready = false;
				this.setTouchBusy(false);
			}
		};

		// Passive: these never block scrolling.
		el.addEventListener(
			"touchstart",
			(e) => {
				reset();
				if (e.touches.length !== 1) return;
				if (options.ignore && (e.target as Element | null)?.closest(options.ignore)) return;
				start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
				timer = window.setTimeout(() => {
					timer = null;
					ready = true;
					this.setTouchBusy(true);
					el.addClass("is-long-pressed");
				}, LONG_PRESS_MS);
			},
			{ passive: true },
		);
		// Not passive, so that once the press is long it can stop the page from scrolling under a dragged
		// item (and Obsidian from taking the move for a sidebar swipe). Registered up front: iOS decides at
		// the start of a touch whether it may be cancelled. Before that, a move only cancels the press.
		el.addEventListener(
			"touchmove",
			(e) => {
				const touch = e.touches[0];
				if (!touch || (timer === null && !ready)) return;
				const moved = Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > LONG_PRESS_SLOP_PX;
				if (!drag) {
					// A held finger must not start a scroll with small moves before the drag begins.
					if (ready && options.drag) e.preventDefault();
					if (!moved) return;
					if (!ready || !options.drag) {
						reset();
						return;
					}
					drag = this.startTouchDrag(el, options.drag, start);
				}
				e.preventDefault();
				e.stopPropagation();
				drag.move(touch.clientX, touch.clientY);
			},
			{ passive: false },
		);
		// Not passive: a completed long press or drag cancels the click that would follow, which could
		// otherwise open the card or land on the menu that has just opened under the finger.
		el.addEventListener("touchend", (e) => {
			const dropped = drag;
			const held = ready;
			drag = null;
			if (dropped) {
				e.preventDefault();
				// Dropped before the deferred redraw in reset(), while the targets are still on the board.
				dropped.drop();
			}
			reset();
			if (dropped || !held) return;
			e.preventDefault();
			options.onLongPress?.(start.x, start.y);
		});
		el.addEventListener("touchcancel", reset, { passive: true });
		// Android also fires "contextmenu" on a long press; the gestures above replace it.
		el.addEventListener("contextmenu", (e) => e.preventDefault());
	}

	/** While set, redraws are deferred (see touchBusy); clearing it draws the latest deferred list. */
	private setTouchBusy(busy: boolean): void {
		this.touchBusy = busy;
		if (busy || !this.pendingRender) return;
		const list = this.pendingRender;
		this.pendingRender = null;
		this.render(list);
	}

	/**
	 * Starts a touch drag of `el` from `start`: a copy of it follows the finger, the drop target under
	 * the finger is highlighted, and the board scrolls when the finger is near its edge.
	 */
	private startTouchDrag(el: HTMLElement, options: NonNullable<TouchGestureOptions["drag"]>, start: { x: number; y: number }): TouchDrag {
		const ghost = createGhost(options.ghostOf ?? el);
		options.start();
		let point = start;
		let current: DropTarget | null = null;

		const update = () => {
			const column = document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>(".paranoid-column");
			const target = column && this.contentEl.contains(column) ? (options.targets.get(column) ?? null) : null;
			if (target !== current) current?.leave();
			current = target;
			current?.over(point.x, point.y);
		};
		const tick = () => {
			if (autoScroll(this.contentEl, point)) update();
			frame = window.requestAnimationFrame(tick);
		};
		let frame = window.requestAnimationFrame(tick);
		const finish = () => {
			window.cancelAnimationFrame(frame);
			ghost.remove();
		};

		return {
			move: (x, y) => {
				point = { x, y };
				ghost.setCssProps({ "--paranoid-ghost-dx": `${x - start.x}px`, "--paranoid-ghost-dy": `${y - start.y}px` });
				update();
			},
			drop: () => {
				finish();
				if (current) current.drop(point.x, point.y);
				else this.endDrag();
			},
			cancel: () => {
				finish();
				this.endDrag();
			},
		};
	}

	/** Opens the mobile card menu for a card element (or an element inside it), or the n-th card on the board. */
	openCardMenu(target: number | HTMLElement): boolean {
		const card =
			typeof target === "number"
				? this.contentEl.querySelectorAll<HTMLElement>(".paranoid-card")[target]
				: target.closest<HTMLElement>(".paranoid-card");
		const open = card ? this.cardMenus.get(card) : undefined;
		if (!card || !open) return false;
		const rect = card.getBoundingClientRect();
		open({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
		return true;
	}

	/** Card actions for mobile (a long press without moving): edit, move to another column, remove. */
	private showCardMenu(position: { x: number; y: number }, section: string, index: number, text: string, edit: () => void): void {
		const move = (to: string) => void this.mutate((l) => moveTask(l, section, index, text, to, Number.MAX_SAFE_INTEGER, this.checkOnArrival(to)));
		const menu = new Menu();
		menu.addItem((item) => item.setTitle(t("board.menuEdit")).setIcon("pencil").onClick(edit));
		menu.addSeparator();
		for (const column of this.plugin.columnNames()) {
			if (sameTitle(column, section)) continue;
			menu.addItem((item) =>
				item
					.setTitle(t("board.menuMoveTo", { column }))
					.setIcon("arrow-right")
					.onClick(() => move(column)),
			);
		}
		if (!sameTitle(section, ARCHIVE_SECTION)) {
			menu.addSeparator();
			menu.addItem((item) =>
				item
					.setTitle(t("board.menuRemove"))
					.setIcon("archive")
					.onClick(() => {
						hapticTap();
						move(ARCHIVE_SECTION);
					}),
			);
		}
		menu.showAtPosition(position);
	}

	/** Priority for a tag; no tag means the default one. Returns null for a tag not in settings. */
	private findPriority(name: string | null): Priority | null {
		const priorities = this.plugin.settings.priorities;
		if (name === null) return priorities[0];
		return priorities.find((p) => sameTitle(p.name, name)) ?? null;
	}

	/**
	 * Opens the task modal for a raw line ("" for a new task) and applies
	 * `apply(list, newLine)` on save. The default priority is written without a tag.
	 */
	private openTaskModal(
		title: string,
		raw: string,
		apply: (list: TaskList, line: string) => TaskList,
		remove?: () => Promise<void>,
		duplicate?: (raw: string) => void,
	): void {
		const task = parseTask(raw);
		const priorities = this.plugin.settings.priorities;
		const detailsFile = task.details ? resolveDetails(this.app, task.details) : null;
		const trashesDetails = detailsFile !== null && !this.plugin.settings.keepDetailsOnDelete;
		new TaskModal(this.app, {
			title,
			initialText: task.text,
			priorities: priorities.map((p) => p.name),
			initialPriority: this.findPriority(task.priority)?.name ?? task.priority ?? priorities[0].name,
			initialDeadline: task.deadline,
			initialExecute: task.execute,
			initialRepeat: task.repeat,
			initialCheck: hasCheck(task, this.plugin.settings.checkAlways),
			initialDetails: task.details,
			detailsExists: detailsFile !== null,
			detailsFromText: this.plugin.settings.detailsFromText,
			fields: {
				details: this.plugin.settings.dialogDetails,
				priority: this.plugin.settings.dialogPriority,
				deadline: this.plugin.settings.dialogDeadline,
				execute: this.plugin.settings.dialogExecute,
				repeat: this.plugin.settings.dialogRepeat,
				check: this.plugin.settings.dialogCheck,
			},
			// raw is "" only for a new task; hidden details are never added by default.
			startWithDetails: raw === "" && this.plugin.settings.detailsByDefault && this.plugin.settings.dialogDetails,
			onSubmit: (result, open) => this.saveTask(task, result, open, apply),
			onDelete: remove,
			// The duplicate gets no details: two tasks sharing one note would trash it for each other.
			onDuplicate: duplicate
				? (draft) => {
						const priority = sameTitle(draft.priority, priorities[0].name) ? null : draft.priority;
						duplicate(formatTask({ ...draft, priority, check: draft.check === this.plugin.settings.checkAlways ? null : draft.check, done: null, details: null }));
					}
				: undefined,
			deleteNote: trashesDetails ? t("modal.deleteTaskDetails", { name: task.details ?? "" }) : undefined,
		}).open();
	}

	/** Asks, then deletes every task in Archive (and their details notes, like single deletion). */
	private confirmClearRemoved(list: TaskList): void {
		const items = getItems(list, ARCHIVE_SECTION);
		const keep = this.plugin.settings.keepDetailsOnDelete;
		const files = keep
			? []
			: items.flatMap((raw) => {
					const { details } = parseTask(raw);
					const file = details ? resolveDetails(this.app, details) : null;
					return file ? [file] : [];
				});
		const message = t("board.clearMessage", { count: items.length });
		new ConfirmModal(this.app, {
			title: t("board.clearTitle"),
			message: files.length > 0 ? `${message} ${t("board.clearDetails", { count: files.length })}` : message,
			confirmText: t("board.clear"),
			onConfirm: () => {
				void (async () => {
					try {
						await updateTasks(this.app, this.plugin.columnNames(), (l) => clearSection(l, ARCHIVE_SECTION));
						for (const file of files) await trashDetails(this.app, file);
					} catch (e) {
						new Notice(t("notice.error", { message: (e as Error).message }));
					}
				})();
			},
		}).open();
	}

	/** Deletes the task line, then trashes its details note unless the user keeps them. */
	private async deleteTask(section: string, index: number, raw: string): Promise<void> {
		const { details } = parseTask(raw);
		const file = details ? resolveDetails(this.app, details) : null;
		await updateTasks(this.app, this.plugin.columnNames(), (l) => deleteTaskLine(l, section, index, raw));
		if (file && !this.plugin.settings.keepDetailsOnDelete) await trashDetails(this.app, file);
	}

	/**
	 * Writes the task line and creates/renames/trashes the details note.
	 * Order matters: Main.md is updated before a rename so the plugin's rename
	 * handler finds nothing left to fix; a new note is created before it is linked.
	 */
	private async saveTask(
		old: ParsedTask,
		result: TaskModalResult,
		open: boolean,
		apply: (list: TaskList, line: string) => TaskList,
	): Promise<void> {
		const { priorities, detailsFromText } = this.plugin.settings;
		const oldDetails = old.details;
		const { checkAlways } = this.plugin.settings;
		// A recurring task keeps its own choice; otherwise an untouched toggle keeps it too,
		// and a changed one is written only if it differs from the global default.
		const check =
			result.repeat || result.check === hasCheck(old, checkAlways)
				? old.check
				: result.check === checkAlways
					? null
					: result.check;
		// The check mark is kept as long as the task has a checkbox.
		const done = hasCheck({ ...old, repeat: result.repeat, check }, checkAlways) ? old.done : null;
		const columns = this.plugin.columnNames();
		const priority = sameTitle(result.priority, priorities[0].name) ? null : result.priority;
		const write = (details: string | null) =>
			updateTasks(this.app, columns, (l) => apply(l, formatTask({ priority, deadline: result.deadline, execute: result.execute, repeat: result.repeat, check, done, details, text: result.text })));
		// An empty name field means "same as the task text".
		const name = toFileName(detailsFromText || !result.details.name ? result.text : result.details.name);
		const oldFile = oldDetails ? resolveDetails(this.app, oldDetails) : null;
		let details: string | null = null;

		switch (result.details.action) {
			case "none":
				await write(null);
				break;
			case "add":
				await createDetails(this.app, name, columns);
				await write(name);
				details = name;
				break;
			case "keep": {
				// A missing note keeps its link as is; an existing one is renamed if the name changed.
				const rename = oldFile !== null && oldFile.basename !== name;
				if (rename) checkDetailsName(this.app, name, oldFile);
				details = rename ? name : oldDetails;
				await write(details);
				if (rename) await renameDetailsFile(this.app, oldFile, name);
				break;
			}
			case "remove":
				await write(null);
				if (oldFile) await trashDetails(this.app, oldFile);
				break;
		}

		if (open && details) await openDetails(this.app, details, this.leaf);
	}

	/** `dragOnly`: hidden by CSS until a card drag adds "is-dragging-card" to the board. */
	private renderRemoveZone(root: HTMLElement, dragOnly: boolean): void {
		const zone = root.createDiv({ cls: "paranoid-column paranoid-remove-zone" });
		if (dragOnly) zone.addClass("is-drag-only");
		const header = zone.createDiv({ cls: "paranoid-column-header" });
		// Only the label is translated; the section in the file is always ARCHIVE_SECTION.
		header.createSpan({ cls: "paranoid-column-title", text: t("board.removeTitle") });
		const body = zone.createDiv({ cls: "paranoid-remove-body" });
		setIcon(body.createDiv({ cls: "paranoid-remove-icon" }), "archive");
		body.createDiv({ text: t("board.dropToRemove") });

		this.addDropTarget(zone, this.cardTargets, () => this.dragged !== null, {
			over: () => zone.addClass("is-drop-target"),
			leave: () => zone.removeClass("is-drop-target"),
			drop: () => this.drop(ARCHIVE_SECTION, Number.MAX_SAFE_INTEGER),
		});
	}

	/** Insertion index among the cards of `cardList` for a cursor at `clientY`. */
	private dropIndex(cardList: HTMLElement, clientY: number): number {
		const cards = Array.from(cardList.querySelectorAll<HTMLElement>(".paranoid-card"));
		for (let i = 0; i < cards.length; i++) {
			const rect = cards[i].getBoundingClientRect();
			if (clientY < rect.top + rect.height / 2) return i;
		}
		return cards.length;
	}

	private showIndicator(cardList: HTMLElement, index: number): void {
		if (!this.dropIndicator) this.dropIndicator = createDiv({ cls: "paranoid-drop-indicator" });
		const cards = cardList.querySelectorAll<HTMLElement>(".paranoid-card");
		const before = cards[index] ?? null;
		if (this.dropIndicator.parentElement !== cardList || this.dropIndicator.nextElementSibling !== before) {
			cardList.insertBefore(this.dropIndicator, before);
		}
	}

	private hideIndicator(): void {
		this.dropIndicator?.remove();
	}

	/** For a column with "check on arrival": a rewrite that checks off a task with a checkbox moved there. */
	private checkOnArrival(column: string): ((raw: string) => string) | undefined {
		if (!this.plugin.settings.columns.some((c) => c.autoCheck && sameTitle(c.name, column))) return undefined;
		const { checkAlways } = this.plugin.settings;
		return (raw) => {
			const task = parseTask(raw);
			const now = new Date();
			if (!hasCheck(task, checkAlways) || isDone(task, now)) return raw;
			return formatTask({ ...task, done: formatDoneTime(now) });
		};
	}

	private drop(to: string, toIndex: number): void {
		const dragged = this.dragged;
		this.endDrag();
		if (!dragged) return;
		void this.mutate((l) => moveTask(l, dragged.section, dragged.index, dragged.text, to, toIndex, this.checkOnArrival(to)));
	}

	private endDrag(): void {
		this.dragged = null;
		this.contentEl.removeClass("is-dragging-card");
		this.draggedColumn = null;
		this.hideIndicator();
		this.clearColumnDropMarks();
		this.contentEl.querySelectorAll(".is-drop-target").forEach((el) => el.removeClass("is-drop-target"));
		// Touch drags have no "dragend" on the dragged element to clear its mark.
		this.contentEl.querySelectorAll(".is-dragging").forEach((el) => el.removeClass("is-dragging"));
	}
}

/**
 * A copy of `source` that stays where it is on screen and is moved by the
 * --paranoid-ghost-dx/dy CSS variables; it does not catch touches, so the element under it can be found.
 */
function createGhost(source: HTMLElement): HTMLElement {
	const rect = source.getBoundingClientRect();
	const ghost = source.cloneNode(true) as HTMLElement;
	ghost.removeClasses(["is-long-pressed", "is-dragging", "is-drop-before", "is-drop-after", "is-drop-target"]);
	ghost.addClass("paranoid-drag-ghost");
	ghost.setCssProps({
		"--paranoid-ghost-left": `${rect.left}px`,
		"--paranoid-ghost-top": `${rect.top}px`,
		"--paranoid-ghost-width": `${rect.width}px`,
	});
	document.body.appendChild(ghost);
	return ghost;
}

/** Scrolls `scroller` when `point` is near one of its edges, faster closer to it; true if it scrolled. */
function autoScroll(scroller: HTMLElement, point: { x: number; y: number }): boolean {
	const rect = scroller.getBoundingClientRect();
	const speed = (distance: number) =>
		distance < AUTO_SCROLL_EDGE_PX ? Math.ceil(((AUTO_SCROLL_EDGE_PX - Math.max(distance, 0)) / AUTO_SCROLL_EDGE_PX) * AUTO_SCROLL_SPEED_PX) : 0;
	const dx = speed(rect.right - point.x) - speed(point.x - rect.left);
	const dy = speed(rect.bottom - point.y) - speed(point.y - rect.top);
	if (dx === 0 && dy === 0) return false;
	const { scrollLeft, scrollTop } = scroller;
	scroller.scrollBy(dx, dy);
	return scroller.scrollLeft !== scrollLeft || scroller.scrollTop !== scrollTop;
}

/** Which tasks of the list count as checked at `now`, as a string to compare. */
function doneSignature(list: TaskList, now: Date): string {
	return list.sections
		.map((s) => s.items.map((raw) => (isDone(parseTask(raw), now) ? "1" : "0")).join(""))
		.join("|");
}
