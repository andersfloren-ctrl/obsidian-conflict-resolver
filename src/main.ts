import { App, Menu, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, SettingDefinitionItem, TFile, debounce, normalizePath, setIcon } from "obsidian";
import { ConflictKind, parseConflictName } from "./conflicts";
import { DiffHunk, WordDiffSegment, createHunks, diffLines, diffWords } from "./diff";
import { shouldShowConflictButton } from "./ui";

interface Conflict {
  original: TFile;
  copy: TFile;
  kind: ConflictKind;
  identical: boolean;
}

interface ConflictGroup {
  original: TFile;
  copies: Conflict[];
}

interface MultiwayHunk {
  originalStart: number;
  originalLines: string[];
  variants: Map<string, string[]>;
}

interface DisplayVariant {
  choice: string;
  lines: string[];
  copyIndexes: number[];
}

interface GroupResolution {
  selections: Map<number, string>;
  customTexts: Map<number, string>;
}

interface PluginSettings {
  scanOnStartup: boolean;
  openResolverOnNewConflict: boolean;
  ignoredFolders: string[];
}

const DEFAULT_SETTINGS: PluginSettings = { scanOnStartup: true, openResolverOnNewConflict: false, ignoredFolders: [] };
const CUSTOM_TEXT_CHOICE = "custom-text";

export default class ConflictResolverPlugin extends Plugin {
  settings: PluginSettings = DEFAULT_SETTINGS;
  conflicts: Conflict[] = [];
  private isReadyForConflictAlerts = false;
  private isReviewModalOpen = false;

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData() as Partial<PluginSettings> | null) };
    this.addSettingTab(new ConflictResolverSettingTab(this.app, this));
    this.addCommand({ id: "scan-conflicts", name: "Scan for sync conflicts", callback: () => this.scanAndShow() });
    this.addCommand({ id: "resolve-safe-conflicts", name: "Delete identical conflict copies", callback: () => this.deleteIdentical() });
    const scheduleScan = debounce(() => void this.scan({ alertOnNewConflicts: this.isReadyForConflictAlerts }), 500, true);
    this.register(() => scheduleScan.cancel());
    this.app.workspace.onLayoutReady(() => {
      // Obsidian emits "create" for every existing file while the vault loads, so only listen once the layout is ready.
      this.registerEvent(this.app.vault.on("create", () => scheduleScan()));
      this.registerEvent(this.app.vault.on("rename", () => scheduleScan()));
      this.mountFileExplorerButton();
      if (this.settings.scanOnStartup) void this.scan().finally(() => { this.isReadyForConflictAlerts = true; });
      else this.isReadyForConflictAlerts = true;
    });
  }

  async scan(options: { alertOnNewConflicts?: boolean } = {}): Promise<Conflict[]> {
    const previousConflictPaths = new Set(this.conflicts.map((conflict) => conflict.copy.path));
    const files = this.app.vault.getFiles();
    const byPath = new Map(files.map((file) => [file.path, file]));
    const found: Conflict[] = [];
    for (const copy of files) {
      if (this.isIgnored(copy.path)) continue;
      const parsed = parseConflictName(copy.name);
      if (!parsed) continue;
      const originalPath = normalizePath(`${copy.parent?.path ?? ""}/${parsed.canonicalName}`);
      const original = byPath.get(originalPath);
      if (!original || original.path === copy.path) continue;
      const [left, right] = await Promise.all([this.app.vault.read(original), this.app.vault.read(copy)]);
      found.push({ original, copy, kind: parsed.kind, identical: left === right });
    }
    this.conflicts = found.sort((a, b) => a.copy.path.localeCompare(b.copy.path));
    this.updateFileExplorerButton();
    const foundNewConflict = found.some((conflict) => !previousConflictPaths.has(conflict.copy.path));
    if (options.alertOnNewConflicts && this.settings.openResolverOnNewConflict && foundNewConflict) this.openReviewModal();
    return found;
  }

  async scanAndShow(): Promise<void> {
    await this.scan();
    this.openReviewModal();
  }

  private openReviewModal(): void {
    if (this.isReviewModalOpen) return;
    this.isReviewModalOpen = true;
    new ConflictReviewModal(this.app, this, () => { this.isReviewModalOpen = false; }).open();
  }

  async deleteIdentical(): Promise<void> {
    await this.scan();
    const safe = this.conflicts.filter((conflict) => conflict.identical);
    for (const conflict of safe) await this.app.fileManager.trashFile(conflict.copy);
    await this.scan();
    new Notice(safe.length ? `Moved ${safe.length} identical conflict ${safe.length === 1 ? "copy" : "copies"} to the trash.` : "No identical conflict copies found.");
  }

  async keepOriginal(conflict: Conflict): Promise<void> {
    await this.app.fileManager.trashFile(conflict.copy);
    await this.scan();
  }

  getConflictGroups(): ConflictGroup[] {
    const byOriginal = new Map<string, ConflictGroup>();
    for (const conflict of this.conflicts) {
      let group = byOriginal.get(conflict.original.path);
      if (!group) {
        group = { original: conflict.original, copies: [] };
        byOriginal.set(conflict.original.path, group);
      }
      group.copies.push(conflict);
    }
    return [...byOriginal.values()].sort((left, right) => left.original.path.localeCompare(right.original.path));
  }

  async resolveGroup(group: ConflictGroup, hunks: MultiwayHunk[], resolutions: ReadonlyMap<number, string>, customTexts: ReadonlyMap<number, string>): Promise<void> {
    const originalText = await this.app.vault.read(group.original);
    await this.app.vault.modify(group.original, applyMultiwayResolutions(originalText, hunks, resolutions, customTexts));
    for (const conflict of group.copies) await this.app.fileManager.trashFile(conflict.copy);
    await this.scan();
  }

  async removeGroupCopies(group: ConflictGroup): Promise<void> {
    for (const conflict of group.copies) await this.app.fileManager.trashFile(conflict.copy);
    await this.scan();
  }

  async updateSettings(settings: PluginSettings): Promise<void> {
    this.settings = settings;
    await this.saveData(this.settings);
    await this.scan();
  }

  private isIgnored(path: string): boolean { return this.settings.ignoredFolders.some((folder) => path === folder || path.startsWith(`${folder}/`)); }

  private mountFileExplorerButton(): void {
    this.updateFileExplorerButton();
  }

  private updateFileExplorerButton(): void {
    for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
      const container = leaf.view.containerEl;
      const existing = container.querySelector<HTMLElement>(".conflict-resolver-footer");
      if (!shouldShowConflictButton(this.conflicts.length)) {
        existing?.remove();
        continue;
      }
      const footer = existing ?? container.createDiv({ cls: "conflict-resolver-footer" });
      const button = footer.querySelector<HTMLButtonElement>("button")
        ?? footer.createEl("button", { cls: "mod-cta" });
      button.setText(`Resolve conflicts (${this.conflicts.length})`);
      button.addClass("mod-cta");
      button.onclick = () => void this.scanAndShow();
    }
  }
}

class ConflictResolverSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ConflictResolverPlugin) { super(app, plugin); }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("Scan on startup")
      .setDesc("Update the conflict counter when Obsidian starts. Scanning never changes your files.")
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.scanOnStartup)
        .onChange(async (value) => this.plugin.updateSettings({ ...this.plugin.settings, scanOnStartup: value })));
    new Setting(containerEl)
      .setName("Open resolver for new conflicts")
      .setDesc("Open the review window when a new sync conflict copy appears. This only opens the window; it never changes files.")
      .addToggle((toggle) => toggle
        .setValue(this.plugin.settings.openResolverOnNewConflict)
        .onChange(async (value) => this.plugin.updateSettings({ ...this.plugin.settings, openResolverOnNewConflict: value })));
  }

  getSettingDefinitions(): SettingDefinitionItem<keyof PluginSettings>[] {
    return [
      {
        name: "Scan on startup",
        desc: "Update the conflict counter when Obsidian starts. Scanning never changes your files.",
        control: { type: "toggle", key: "scanOnStartup", defaultValue: DEFAULT_SETTINGS.scanOnStartup }
      },
      {
        name: "Open resolver for new conflicts",
        desc: "Open the review window when a new sync conflict copy appears. This only opens the window; it never changes files.",
        control: { type: "toggle", key: "openResolverOnNewConflict", defaultValue: DEFAULT_SETTINGS.openResolverOnNewConflict }
      }
    ];
  }

}

interface VariantHunk {
  copyPath: string;
  hunk: DiffHunk;
}

interface HunkRange {
  start: number;
  end: number;
  references: VariantHunk[];
}

function createMultiwayHunks(originalText: string, copies: Array<{ path: string; text: string }>): MultiwayHunk[] {
  const references = copies.flatMap(({ path, text }) => createHunks(originalText, text).map((hunk) => ({ copyPath: path, hunk })));
  const ranges: HunkRange[] = [];
  for (const reference of references.sort((left, right) => left.hunk.originalStart - right.hunk.originalStart)) {
    const start = reference.hunk.originalStart;
    const end = start + reference.hunk.originalLines.length;
    const active = ranges[ranges.length - 1];
    if (active && start <= active.end) {
      active.end = Math.max(active.end, end);
      active.references.push(reference);
    } else {
      ranges.push({ start, end, references: [reference] });
    }
  }
  const originalLines = originalText.split("\n");
  return ranges.map((range) => {
    const variants = new Map<string, string[]>();
    for (const copy of copies) {
      const lines = originalLines.slice(range.start, range.end);
      const copyChanges = range.references
        .filter((reference) => reference.copyPath === copy.path)
        .sort((left, right) => right.hunk.originalStart - left.hunk.originalStart);
      for (const { hunk } of copyChanges) {
        lines.splice(hunk.originalStart - range.start, hunk.originalLines.length, ...hunk.copyLines);
      }
      variants.set(copy.path, lines);
    }
    return { originalStart: range.start, originalLines: originalLines.slice(range.start, range.end), variants };
  });
}

function applyMultiwayResolutions(
  originalText: string,
  hunks: MultiwayHunk[],
  selections: ReadonlyMap<number, string>,
  customTexts: ReadonlyMap<number, string> = new Map()
): string {
  const lines = originalText.split("\n");
  for (let index = hunks.length - 1; index >= 0; index--) {
    const hunk = hunks[index]!;
    const selectedPath = selections.get(index);
    if (!selectedPath || selectedPath === "original") continue;
    const replacement = selectedPath === CUSTOM_TEXT_CHOICE
      ? (customTexts.get(index) === "" ? [] : (customTexts.get(index) ?? hunk.originalLines.join("\n")).split("\n"))
      : (hunk.variants.get(selectedPath) ?? hunk.originalLines);
    lines.splice(hunk.originalStart, hunk.originalLines.length, ...replacement);
  }
  return lines.join("\n");
}

function displayVariants(hunk: MultiwayHunk, group: ConflictGroup): { originalCopyIndexes: number[]; alternatives: DisplayVariant[] } {
  const originalKey = JSON.stringify(hunk.originalLines);
  const originalCopyIndexes: number[] = [];
  const alternatives = new Map<string, DisplayVariant>();
  group.copies.forEach((copy, copyIndex) => {
    const lines = hunk.variants.get(copy.copy.path) ?? hunk.originalLines;
    const key = JSON.stringify(lines);
    if (key === originalKey) {
      originalCopyIndexes.push(copyIndex);
      return;
    }
    const existing = alternatives.get(key);
    if (existing) existing.copyIndexes.push(copyIndex);
    else alternatives.set(key, { choice: copy.copy.path, lines, copyIndexes: [copyIndex] });
  });
  return { originalCopyIndexes, alternatives: [...alternatives.values()] };
}

function copyLabel(copyIndexes: number[]): string {
  const copies = copyIndexes.map((index) => index + 1);
  return copies.length === 1 ? `Copy ${copies[0]}` : `Copies ${copies.join(" + ")}`;
}

function folderLabel(file: TFile): string {
  return file.parent?.path || "Vault root";
}

function shortestUniqueFolderLabels(files: TFile[]): Map<string, string> {
  const parts = files.map((file) => folderLabel(file).split("/"));
  const widths = parts.map(() => 1);
  const labelAt = (index: number): string => parts[index]!.slice(-widths[index]!).join("/");

  while (true) {
    const duplicateIndexes = new Set<number>();
    const indexesByLabel = new Map<string, number[]>();
    files.forEach((_, index) => {
      const indexes = indexesByLabel.get(labelAt(index)) ?? [];
      indexes.push(index);
      indexesByLabel.set(labelAt(index), indexes);
    });
    indexesByLabel.forEach((indexes) => {
      if (indexes.length > 1) indexes.forEach((index) => duplicateIndexes.add(index));
    });
    if (!duplicateIndexes.size) break;
    duplicateIndexes.forEach((index) => { widths[index] = Math.min(widths[index]! + 1, parts[index]!.length); });
  }

  return new Map(files.map((file, index) => [file.path, labelAt(index)]));
}

interface WhitespaceChange {
  removed: string;
  added: string;
}

function whitespaceOnlyChange(original: string, copy: string): WhitespaceChange | undefined {
  if (original.replace(/\s/g, "") !== copy.replace(/\s/g, "")) return undefined;
  let start = 0;
  while (start < original.length && start < copy.length && original[start] === copy[start]) start++;
  let originalEnd = original.length;
  let copyEnd = copy.length;
  while (originalEnd > start && copyEnd > start && original[originalEnd - 1] === copy[copyEnd - 1]) {
    originalEnd--;
    copyEnd--;
  }
  const removed = original.slice(start, originalEnd);
  const added = copy.slice(start, copyEnd);
  return removed || added ? { removed, added } : undefined;
}

function whitespaceOnlySegments(original: string, copy: string, kind: "removed" | "added"): WordDiffSegment[] | undefined {
  if (!whitespaceOnlyChange(original, copy)) return undefined;
  const segments: WordDiffSegment[] = [];
  const add = (text: string, segmentKind: WordDiffSegment["kind"]): void => {
    if (!text) return;
    const previous = segments[segments.length - 1];
    if (previous?.kind === segmentKind) previous.text += text;
    else segments.push({ text, kind: segmentKind });
  };
  let originalIndex = 0;
  let copyIndex = 0;
  let changed = false;
  while (originalIndex < original.length || copyIndex < copy.length) {
    if (original[originalIndex] === copy[copyIndex]) {
      add(original[originalIndex] ?? "", "same");
      originalIndex++;
      copyIndex++;
      continue;
    }
    let removedWhitespace = "";
    while (/\s/.test(original[originalIndex] ?? "")) removedWhitespace += original[originalIndex++]!;
    let addedWhitespace = "";
    while (/\s/.test(copy[copyIndex] ?? "")) addedWhitespace += copy[copyIndex++]!;
    if (kind === "removed" && removedWhitespace) {
      add(removedWhitespace, "removed");
      changed = true;
    }
    if (kind === "added" && addedWhitespace) {
      add(addedWhitespace, "added");
      changed = true;
    }
  }
  return changed ? segments : undefined;
}

function wordChangeDirection(original: string, copy: string): "removed" | "added" | "replaced" {
  const diff = diffWords(original, copy);
  const hasRemoved = diff.original.some((segment) => segment.kind === "removed");
  const hasAdded = diff.copy.some((segment) => segment.kind === "added");
  if (hasRemoved && !hasAdded) return "removed";
  if (hasAdded && !hasRemoved) return "added";
  return "replaced";
}

function changedSectionCount(hunks: MultiwayHunk[], resolution: GroupResolution): number {
  return hunks.filter((hunk, index) => {
    const choice = resolution.selections.get(index) ?? "original";
    if (choice === "original") return false;
    const selectedLines = choice === CUSTOM_TEXT_CHOICE
      ? (resolution.customTexts.get(index) === "" ? [] : (resolution.customTexts.get(index) ?? hunk.originalLines.join("\n")).split("\n"))
      : (hunk.variants.get(choice) ?? hunk.originalLines);
    return JSON.stringify(selectedLines) !== JSON.stringify(hunk.originalLines);
  }).length;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

class ConflictReviewModal extends Modal {
  private selectedIndex = 0;
  private readonly resolutions = new Map<string, GroupResolution>();
  private previewContext?: { original: string; hunks: MultiwayHunk[]; resolution: GroupResolution };
  private previewMount?: HTMLElement;
  private introLabel?: HTMLElement;
  private workspace?: HTMLElement;
  private fileList?: HTMLElement;
  private detail?: HTMLElement;
  private renderVersion = 0;

  constructor(app: App, private readonly plugin: ConflictResolverPlugin, private readonly onModalClose: () => void) { super(app); }

  onOpen(): void {
    this.modalEl.addClass("conflict-resolver-modal");
    this.titleEl.setText("Resolve sync conflicts");
    if (!Platform.isMobile) this.makeMovable();
    void this.render();
  }

  /** Lets the window be dragged by its title and keeps the note behind it visible and clickable. */
  private makeMovable(): void {
    const handle = this.titleEl;
    this.containerEl.addClass("conflict-resolver-floating");
    handle.addClass("conflict-resolver-drag-handle");
    let offset = { x: 0, y: 0 };
    let drag: { pointerX: number; pointerY: number; x: number; y: number; rect: DOMRect } | null = null;
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      drag = { pointerX: event.clientX, pointerY: event.clientY, ...offset, rect: handle.getBoundingClientRect() };
      handle.setPointerCapture(event.pointerId);
    });
    handle.addEventListener("pointermove", (event) => {
      if (!drag) return;
      // Keep part of the title on screen so the window can always be dragged back.
      const { rect } = drag;
      const dx = clamp(event.clientX - drag.pointerX, 120 - rect.right, handle.win.innerWidth - 120 - rect.left);
      const dy = clamp(event.clientY - drag.pointerY, 40 - rect.top, handle.win.innerHeight - 40 - rect.top);
      // Whole pixels keep the text sharp.
      offset = { x: Math.round(drag.x + dx), y: Math.round(drag.y + dy) };
      this.modalEl.setCssStyles({ left: `${offset.x}px`, top: `${offset.y}px` });
    });
    const stop = () => { drag = null; };
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  }

  onClose(): void {
    this.modalEl.removeClass("conflict-resolver-modal");
    this.onModalClose();
  }

  private async render(): Promise<void> {
    const renderVersion = ++this.renderVersion;
    const groups = this.plugin.getConflictGroups();
    const copyCount = this.plugin.conflicts.length;
    if (!groups.length) {
      this.contentEl.empty();
      this.introLabel = undefined;
      this.workspace = undefined;
      this.fileList = undefined;
      this.detail = undefined;
      this.contentEl.createDiv({ cls: "conflict-resolver-empty", text: "No conflict copies found. Nothing was changed." });
      return;
    }
    this.selectedIndex = Math.min(this.selectedIndex, groups.length - 1);
    if (!this.workspace || !this.fileList || !this.detail) {
      this.contentEl.empty();
      const intro = this.contentEl.createDiv({ cls: "conflict-resolver-intro" });
      this.introLabel = intro.createDiv();
      this.workspace = this.contentEl.createDiv({ cls: "conflict-resolver-workspace" });
      this.fileList = this.workspace.createDiv({ cls: "conflict-resolver-file-list" });
      this.detail = this.workspace.createDiv({ cls: "conflict-resolver-detail" });
    }
    const workspace = this.workspace;
    const fileList = this.fileList;
    const detail = this.detail;
    if (!workspace || !fileList || !detail) return;
    this.introLabel?.setText(`${copyCount} conflict ${copyCount === 1 ? "copy" : "copies"} in ${groups.length} ${groups.length === 1 ? "file" : "files"}`);
    workspace.toggleClass("is-single-group", groups.length === 1);
    fileList.empty();
    const groupsByName = new Map<string, ConflictGroup[]>();
    groups.forEach((group) => {
      const sameNameGroups = groupsByName.get(group.original.name) ?? [];
      sameNameGroups.push(group);
      groupsByName.set(group.original.name, sameNameGroups);
    });
    const shortFolderLabels = new Map<string, string>();
    groupsByName.forEach((sameNameGroups) => {
      if (sameNameGroups.length < 2) return;
      shortestUniqueFolderLabels(sameNameGroups.map((group) => group.original)).forEach((label, path) => shortFolderLabels.set(path, label));
    });
    groups.forEach((group, index) => {
      const item = fileList.createEl("button", { cls: "conflict-resolver-file" });
      item.toggleClass("is-active", index === this.selectedIndex);
      item.createDiv({ cls: "conflict-resolver-file-name", text: group.original.name });
      const shortFolderLabel = shortFolderLabels.get(group.original.path);
      if (shortFolderLabel) {
        item.createDiv({ cls: "conflict-resolver-file-folder", text: `/${shortFolderLabel}/` });
      }
      item.createDiv({ cls: "conflict-resolver-file-status", text: `${group.copies.length} ${group.copies.length === 1 ? "copy" : "copies"} · ${group.copies.every((copy) => copy.identical) ? "duplicates" : "needs review"}` });
      item.onclick = () => { this.selectedIndex = index; void this.render(); };
    });
    const nextDetail = detail.createDiv({ cls: "conflict-resolver-detail-content" });
    nextDetail.detach();
    await this.renderGroup(nextDetail, groups[this.selectedIndex]!, renderVersion);
    if (renderVersion !== this.renderVersion) return;
    detail.empty();
    detail.appendChild(nextDetail);
  }

  /** Opens the original (left) and the conflict copy (right) in a new tab, then closes the resolver. */
  private async openInSplitView(original: TFile, copy: TFile): Promise<void> {
    try {
      const { workspace } = this.app;
      const left = workspace.getLeaf("tab");
      await left.openFile(original);
      await workspace.createLeafBySplit(left, "vertical").openFile(copy);
      this.close();
    } catch (error) {
      new Notice(`Could not open split view: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async renderGroup(container: HTMLElement, group: ConflictGroup, renderVersion?: number): Promise<void> {
    const heading = container.createDiv({ cls: "conflict-resolver-heading" });
    heading.createDiv({ cls: "conflict-resolver-path", text: group.original.path });
    heading.createDiv({ cls: "conflict-resolver-heading-spacer" });
    const openActions = heading.createDiv({ cls: "conflict-resolver-actions conflict-resolver-open-actions" });
    const openOriginal = openActions.createEl("button", { text: "Open original" });
    openOriginal.onclick = () => void this.app.workspace.getLeaf(false).openFile(group.original);
    const openCopy = openActions.createEl("button", { text: "Open conflict copy…" });
    openCopy.onclick = (event) => {
      if (group.copies.length === 1) {
        void this.app.workspace.getLeaf(false).openFile(group.copies[0]!.copy);
        return;
      }
      const menu = new Menu();
      group.copies.forEach((conflict, index) => {
        menu.addItem((item) => {
          item
            .setTitle(`Copy ${index + 1}: ${conflict.copy.name} · ${folderLabel(conflict.copy)}`)
            .onClick(() => {
              void this.app.workspace.getLeaf(false).openFile(conflict.copy);
            });
        });
      });
      menu.showAtMouseEvent(event);
    };
    const openSplit = openActions.createEl("button", { text: group.copies.length === 1 ? "Open in split view" : "Open in split view…" });
    openSplit.onclick = (event) => {
      if (group.copies.length === 1) {
        void this.openInSplitView(group.original, group.copies[0]!.copy);
        return;
      }
      const menu = new Menu();
      group.copies.forEach((conflict, index) => {
        menu.addItem((item) => {
          item
            .setTitle(`Copy ${index + 1}: ${conflict.copy.name} · ${folderLabel(conflict.copy)}`)
            .onClick(() => void this.openInSplitView(group.original, conflict.copy));
        });
      });
      menu.showAtMouseEvent(event);
    };

    if (group.copies.every((copy) => copy.identical)) {
      container.createDiv({ cls: "conflict-resolver-message is-safe", text: "Every conflict copy has identical content. Removing the copies will not change the original." });
      this.renderFinalAction(container, group, [], { selections: new Map(), customTexts: new Map() });
      return;
    }

    const [original, ...copyTexts] = await Promise.all([this.app.vault.read(group.original), ...group.copies.map((copy) => this.app.vault.read(copy.copy))]);
    const variants = group.copies.map((copy, index) => ({ path: copy.copy.path, text: copyTexts[index]! }));
    const hunks = createMultiwayHunks(original, variants);
    const resolution = this.getResolution(group);
    this.renderHunks(container, group, hunks, resolution);
    this.renderPreview(container, original, hunks, resolution, renderVersion);
    this.renderFinalAction(container, group, hunks, resolution);
  }

  private getResolution(group: ConflictGroup): GroupResolution {
    let resolution = this.resolutions.get(group.original.path);
    if (!resolution) {
      resolution = { selections: new Map(), customTexts: new Map() };
      this.resolutions.set(group.original.path, resolution);
    }
    return resolution;
  }

  private renderHunks(container: HTMLElement, group: ConflictGroup, hunks: MultiwayHunk[], resolution: GroupResolution): void {
    hunks.forEach((hunk, index) => {
      const block = container.createDiv({ cls: "conflict-resolver-hunk" });
      block.createDiv({ cls: "conflict-resolver-hunk-title", text: `Difference ${index + 1} · around line ${hunk.originalStart + 1}` });
      const variants = displayVariants(hunk, group);
      const comparison = block.createDiv({ cls: "conflict-resolver-diff" });
      comparison.addClass("is-multiway");
      if (variants.alternatives.length > 3) {
        block.createDiv({
          cls: "conflict-resolver-muted conflict-resolver-variant-summary",
          text: `${variants.alternatives.length} distinct alternatives are shown. Copies with the same text are combined in one card.`
        });
      }
      const choice = resolution.selections.get(index) ?? "original";
      const cards = new Map<string, HTMLElement>();
      let customEditor: HTMLTextAreaElement | null = null;
      let updateDiffHighlights = (): void => undefined;
      const choose = (selection: string) => {
        resolution.selections.set(index, selection);
        cards.forEach((card, key) => {
          const selected = key === selection;
          card.toggleClass("is-selected", selected);
          card.setAttribute("aria-pressed", String(selected));
        });
        updateDiffHighlights();
        this.refreshPreview();
      };
      const editAsCustom = (lines: string[]) => {
        resolution.customTexts.set(index, lines.join("\n"));
        if (customEditor) {
          customEditor.value = lines.join("\n");
          customEditor.focus();
        }
        choose(CUSTOM_TEXT_CHOICE);
      };
      cards.set("original", this.renderHunkColumn(comparison, "Current saved text", hunk.originalLines, "removed", undefined, hunk.originalStart + 1, choice === "original", () => choose("original"), () => editAsCustom(hunk.originalLines)));
      variants.alternatives.forEach((variant) => cards.set(variant.choice, this.renderHunkColumn(
        comparison,
        `Use ${copyLabel(variant.copyIndexes)}`,
        variant.lines,
        "added",
        hunk.originalLines,
        hunk.originalStart + 1,
        choice === variant.choice,
        () => choose(variant.choice),
        () => editAsCustom(variant.lines)
      )));
      const custom = comparison.createDiv({ cls: "conflict-resolver-diff-column conflict-resolver-custom" });
      custom.addClass("is-selectable");
      custom.toggleClass("is-selected", choice === CUSTOM_TEXT_CHOICE);
      custom.setAttribute("role", "button");
      custom.setAttribute("tabindex", "0");
      custom.setAttribute("aria-pressed", String(choice === CUSTOM_TEXT_CHOICE));
      custom.setAttribute("aria-label", "Choose custom text");
      custom.onclick = () => choose(CUSTOM_TEXT_CHOICE);
      custom.onkeydown = (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        choose(CUSTOM_TEXT_CHOICE);
      };
      custom.createDiv({ cls: "conflict-resolver-diff-title", text: "Write combined text" });
      const customBody = custom.createDiv({ cls: "conflict-resolver-custom-body" });
      const editor = customBody.createEl("textarea", { cls: "conflict-resolver-custom-editor" });
      customEditor = editor;
      editor.value = resolution.customTexts.get(index) ?? hunk.originalLines.join("\n");
      editor.rows = 4;
      editor.onfocus = () => choose(CUSTOM_TEXT_CHOICE);
      editor.onkeydown = (event) => event.stopPropagation();
      editor.oninput = () => {
        resolution.customTexts.set(index, editor.value);
        this.refreshPreview();
      };
      cards.set(CUSTOM_TEXT_CHOICE, custom);
      updateDiffHighlights = () => {
        cards.forEach((card, cardChoice) => {
          const isPotentialCopyComparison = cardChoice !== "original" && cardChoice !== CUSTOM_TEXT_CHOICE;
          card.querySelectorAll<HTMLElement>(".conflict-resolver-diff-word").forEach((word) => {
            word.toggleClass("is-diff-active", isPotentialCopyComparison);
          });
        });
      };
      updateDiffHighlights();
    });
  }

  private renderPreview(container: HTMLElement, original: string, hunks: MultiwayHunk[], resolution: GroupResolution, renderVersion?: number): void {
    if (renderVersion !== undefined && renderVersion !== this.renderVersion) return;
    this.previewContext = { original, hunks, resolution };
    this.previewMount = container.createDiv({ cls: "conflict-resolver-preview-mount" });
    this.renderPreviewContent(this.previewMount, original, hunks, resolution);
  }

  private renderPreviewContent(container: HTMLElement, original: string, hunks: MultiwayHunk[], resolution: GroupResolution): void {
    const selectedCount = changedSectionCount(hunks, resolution);
    const result = applyMultiwayResolutions(original, hunks, resolution.selections, resolution.customTexts);
    const preview = container.createDiv({ cls: "conflict-resolver-preview" });
    preview.createDiv({ cls: "conflict-resolver-preview-title", text: `Result to save in the original file${selectedCount ? ` · ${selectedCount} section${selectedCount === 1 ? "" : "s"} will change` : " · original remains unchanged"}` });
    const resultCode = preview.createEl("pre", { cls: "conflict-resolver-preview-code" });
    this.renderResultText(resultCode, original, result, selectedCount > 0);
    if (!selectedCount) preview.createDiv({ cls: "conflict-resolver-preview-no-changes", text: "No text will be added or removed." });
  }

  private refreshPreview(): void {
    if (!this.previewContext) return;
    const { original, hunks, resolution } = this.previewContext;
    if (!this.previewMount) return;
    this.previewMount.empty();
    this.renderPreviewContent(this.previewMount, original, hunks, resolution);
  }

  private renderResultText(container: HTMLElement, original: string, result: string, markAdditions: boolean): void {
    const diff = diffLines(original, result);
    const renderFullRow = (line: string, kind: "same" | "removed" | "added") => {
      const resultRow = container.createSpan({ cls: `conflict-resolver-preview-result-row is-${kind}` });
      if (kind !== "same") resultRow.createSpan({ cls: `conflict-resolver-preview-result-marker is-${kind}`, text: kind === "removed" ? "− " : "+ " });
      this.renderWordSegments(resultRow, [{ text: line || " ", kind }], markAdditions && kind !== "same");
      resultRow.createSpan({ text: "\n" });
    };
    const renderInlineSegments = (segments: WordDiffSegment[], kind: "removed" | "added") => {
      const resultRow = container.createSpan({ cls: `conflict-resolver-preview-result-row is-inline-change is-${kind}` });
      resultRow.createSpan({ cls: `conflict-resolver-preview-result-marker is-${kind}`, text: kind === "removed" ? "− " : "+ " });
      this.renderWordSegments(resultRow, segments, true);
      resultRow.createSpan({ text: "\n" });
    };
    const renderInlineChange = (line: string, comparison: string, kind: "removed" | "added") => renderInlineSegments(
      kind === "removed" ? diffWords(line, comparison).original : diffWords(comparison, line).copy,
      kind
    );
    let row = 0;
    while (row < diff.original.length) {
      if (diff.original[row]!.kind === "same" && diff.copy[row]!.kind === "same") {
        renderFullRow(diff.copy[row]!.text, "same");
        row++;
        continue;
      }
      const removed: string[] = [];
      const added: string[] = [];
      while (row < diff.original.length && (diff.original[row]!.kind !== "same" || diff.copy[row]!.kind !== "same")) {
        if (diff.original[row]!.kind === "removed") removed.push(diff.original[row]!.text);
        if (diff.copy[row]!.kind === "added") added.push(diff.copy[row]!.text);
        row++;
      }
      const rows = Math.max(removed.length, added.length);
      for (let index = 0; index < rows; index++) {
        const oldLine = removed[index];
        const newLine = added[index];
        if (!markAdditions) {
          if (newLine !== undefined) renderFullRow(newLine, "same");
          continue;
        }
        if (oldLine !== undefined && newLine !== undefined) {
          const whitespace = whitespaceOnlyChange(oldLine, newLine);
          if (whitespace) {
            const removedSegments = whitespaceOnlySegments(oldLine, newLine, "removed");
            const addedSegments = whitespaceOnlySegments(oldLine, newLine, "added");
            if (removedSegments) renderInlineSegments(removedSegments, "removed");
            if (addedSegments) renderInlineSegments(addedSegments, "added");
            continue;
          }
          const direction = wordChangeDirection(oldLine, newLine);
          if (direction === "removed") {
            renderInlineChange(oldLine, newLine, "removed");
            continue;
          }
          if (direction === "added") {
            renderInlineChange(newLine, oldLine, "added");
            continue;
          }
        }
        if (oldLine !== undefined) renderFullRow(oldLine, "removed");
        if (newLine !== undefined) renderFullRow(newLine, "added");
      }
    }
  }

  private renderFinalAction(container: HTMLElement, group: ConflictGroup, hunks: MultiwayHunk[], resolution: GroupResolution): void {
    const actions = container.createDiv({ cls: "conflict-resolver-final-actions" });
    const apply = actions.createEl("button", { cls: "mod-cta", text: `Save result and move ${group.copies.length} conflict ${group.copies.length === 1 ? "copy" : "copies"} to Trash` });
    apply.onclick = () => {
      const changed = changedSectionCount(hunks, resolution);
      new ResolutionConfirmModal(this.app, group, changed, async () => {
        if (hunks.length) await this.plugin.resolveGroup(group, hunks, resolution.selections, resolution.customTexts);
        else await this.plugin.removeGroupCopies(group);
        new Notice(`Resolution saved. ${group.copies.length} conflict ${group.copies.length === 1 ? "copy was" : "copies were"} moved to the trash.`);
        await this.render();
      }).open();
    };
  }

  private renderHunkColumn(
    container: HTMLElement,
    title: string,
    lines: string[],
    kind: "added" | "removed",
    comparisonLines: string[] | undefined,
    startLine: number,
    selected: boolean,
    onSelect: () => void,
    onEditAsCustom: () => void
  ): HTMLElement {
    const column = container.createDiv({ cls: "conflict-resolver-diff-column" });
    column.addClass("is-selectable");
    column.toggleClass("is-selected", selected);
    column.setAttribute("role", "button");
    column.setAttribute("tabindex", "0");
    column.setAttribute("aria-pressed", String(selected));
    column.setAttribute("aria-label", `Choose ${title}`);
    column.onclick = () => {
      const selection = window.getSelection();
      const selectedTextInsideColumn = Boolean(
        selection && !selection.isCollapsed && selection.anchorNode && selection.focusNode
        && column.contains(selection.anchorNode) && column.contains(selection.focusNode)
      );
      if (!selectedTextInsideColumn) onSelect();
    };
    column.onkeydown = (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onSelect();
    };
    const titleBar = column.createDiv({ cls: "conflict-resolver-diff-title" });
    titleBar.createSpan({ cls: "conflict-resolver-diff-title-label", text: title });
    const edit = titleBar.createEl("button", { cls: "conflict-resolver-diff-title-action" });
    setIcon(edit, "pencil");
    edit.setAttribute("aria-label", "Edit as custom text");
    edit.setAttribute("title", "Edit as custom text");
    edit.onclick = (event) => {
      event.stopPropagation();
      onEditAsCustom();
    };
    const code = column.createEl("pre", { cls: "conflict-resolver-diff-code" });
    if (kind === "added" && comparisonLines !== undefined) {
      this.renderCopyComparison(code, comparisonLines, lines, startLine);
      return column;
    }
    if (!lines.length) code.createDiv({ cls: "conflict-resolver-diff-empty", text: "(no text)" });
    lines.forEach((line, index) => {
      const row = code.createDiv({ cls: "conflict-resolver-diff-line" });
      row.createSpan({ cls: "conflict-resolver-diff-number", text: String(startLine + index) });
      const text = row.createSpan({ cls: "conflict-resolver-diff-text" });
      const otherLine = comparisonLines?.[index];
      const segments: WordDiffSegment[] = comparisonLines === undefined
        ? [{ text: line || " ", kind: "same" }]
        : otherLine === undefined
          ? [{ text: line || " ", kind }]
          : kind === "removed"
            ? diffWords(line, otherLine).original
            : diffWords(otherLine, line).copy;
      this.renderWordSegments(text, segments);
    });
    return column;
  }

  private renderCopyComparison(container: HTMLElement, originalLines: string[], copyLines: string[], startLine: number): void {
    if (!originalLines.length) {
      copyLines.forEach((line, index) => this.renderCopyComparisonRow(container, "+", startLine + index, line, "added"));
      return;
    }
    if (!copyLines.length) {
      originalLines.forEach((line, index) => this.renderCopyComparisonRow(container, "−", startLine + index, line, "removed"));
      return;
    }
    const diff = diffLines(originalLines.join("\n"), copyLines.join("\n"));
    let originalLine = startLine;
    let copyLine = startLine;
    let row = 0;
    while (row < diff.original.length) {
      const oldLine = diff.original[row]!;
      const newLine = diff.copy[row]!;
      if (oldLine.kind === "same" && newLine.kind === "same") {
        this.renderCopyComparisonRow(container, " ", copyLine, newLine.text, "same");
        originalLine++;
        copyLine++;
        row++;
        continue;
      }
      const removed: Array<{ line: string; lineNumber: number }> = [];
      const added: Array<{ line: string; lineNumber: number }> = [];
      while (row < diff.original.length && (diff.original[row]!.kind !== "same" || diff.copy[row]!.kind !== "same")) {
        const changedOriginal = diff.original[row]!;
        const changedCopy = diff.copy[row]!;
        if (changedOriginal.kind === "removed") {
          removed.push({ line: changedOriginal.text, lineNumber: originalLine });
          originalLine++;
        }
        if (changedCopy.kind === "added") {
          added.push({ line: changedCopy.text, lineNumber: copyLine });
          copyLine++;
        }
        row++;
      }
      const rows = Math.max(removed.length, added.length);
      for (let index = 0; index < rows; index++) {
        const original = removed[index];
        const copy = added[index];
        if (original && copy) {
          const whitespace = whitespaceOnlyChange(original.line, copy.line);
          if (whitespace) {
            this.renderWhitespaceChangeRows(container, original.lineNumber, copy.lineNumber, original.line, copy.line);
            continue;
          }
          const direction = wordChangeDirection(original.line, copy.line);
          if (direction === "removed") {
            this.renderCopyInlineChangeRow(container, "−", original.lineNumber, original.line, copy.line, "removed");
            continue;
          }
          if (direction === "added") {
            this.renderCopyInlineChangeRow(container, "+", copy.lineNumber, copy.line, original.line, "added");
            continue;
          }
        }
        if (original) this.renderCopyComparisonRow(container, "−", original.lineNumber, original.line, "removed");
        if (copy) this.renderCopyComparisonRow(container, "+", copy.lineNumber, copy.line, "added");
      }
    }
  }

  private renderCopyComparisonRow(container: HTMLElement, marker: string, lineNumber: number, line: string, kind: "same" | "removed" | "added"): void {
    const row = container.createDiv({ cls: `conflict-resolver-diff-line is-${kind}` });
    row.createSpan({ cls: "conflict-resolver-diff-number", text: `${marker} ${lineNumber}` });
    const text = row.createSpan({ cls: "conflict-resolver-diff-text" });
    const segments: WordDiffSegment[] = [{ text: line || " ", kind }];
    this.renderWordSegments(text, segments, kind !== "same");
  }

  private renderCopyInlineChangeRow(container: HTMLElement, marker: string, lineNumber: number, line: string, comparison: string, kind: "removed" | "added"): void {
    this.renderCopyInlineSegmentsRow(
      container,
      marker,
      lineNumber,
      kind === "removed" ? diffWords(line, comparison).original : diffWords(comparison, line).copy,
      kind
    );
  }

  private renderCopyInlineSegmentsRow(container: HTMLElement, marker: string, lineNumber: number, segments: WordDiffSegment[], kind: "removed" | "added"): void {
    const row = container.createDiv({ cls: `conflict-resolver-diff-line is-inline-change is-${kind}` });
    row.createSpan({ cls: "conflict-resolver-diff-number", text: `${marker} ${lineNumber}` });
    const text = row.createSpan({ cls: "conflict-resolver-diff-text" });
    this.renderWordSegments(text, segments, true);
  }

  private renderWhitespaceChangeRows(container: HTMLElement, originalLineNumber: number, copyLineNumber: number, originalLine: string, copyLine: string): void {
    const removedSegments = whitespaceOnlySegments(originalLine, copyLine, "removed");
    const addedSegments = whitespaceOnlySegments(originalLine, copyLine, "added");
    if (removedSegments) this.renderCopyInlineSegmentsRow(container, "−", originalLineNumber, removedSegments, "removed");
    if (addedSegments) this.renderCopyInlineSegmentsRow(container, "+", copyLineNumber, addedSegments, "added");
  }

  private renderWordSegments(container: HTMLElement, segments: WordDiffSegment[], active = false): void {
    segments.forEach((segment) => {
      container.createSpan({
        cls: segment.kind === "same" ? "" : `conflict-resolver-diff-word is-${segment.kind}${active ? " is-diff-active" : ""}`,
        text: segment.text || " "
      });
    });
  }

}

class ResolutionConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly group: ConflictGroup,
    private readonly changedSections: number,
    private readonly onConfirm: () => Promise<void>
  ) { super(app); }

  onOpen(): void {
    this.titleEl.setText("Confirm saved result");
    this.contentEl.createDiv({ cls: "conflict-resolver-confirm-summary", text: this.changedSections
      ? `${this.changedSections} ${this.changedSections === 1 ? "section will" : "sections will"} be changed in the original file.`
      : "The original file stays exactly as it is; only the duplicate conflict copies will be moved to Trash." });
    const changes = this.contentEl.createDiv({ cls: "conflict-resolver-confirm-list" });
    changes.createDiv({ text: `Save result to: ${this.group.original.path}` });
    this.group.copies.forEach((conflict) => changes.createDiv({ text: `Move to Trash: ${conflict.copy.path}` }));
    const actions = this.contentEl.createDiv({ cls: "conflict-resolver-actions" });
    const cancel = actions.createEl("button", { text: "Cancel" });
    cancel.onclick = () => this.close();
    const confirm = actions.createEl("button", { cls: "mod-warning", text: `Save result & move ${this.group.copies.length} ${this.group.copies.length === 1 ? "copy" : "copies"} to Trash` });
    confirm.onclick = () => void this.perform(confirm, cancel);
  }

  private async perform(confirm: HTMLButtonElement, cancel: HTMLButtonElement): Promise<void> {
    confirm.disabled = true;
    cancel.disabled = true;
    try {
      await this.onConfirm();
      this.close();
    } catch (error) {
      new Notice(`Could not apply resolution: ${error instanceof Error ? error.message : String(error)}`);
      confirm.disabled = false;
      cancel.disabled = false;
    }
  }
}
