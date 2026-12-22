/* 主页面资料库层：已选列表、方案本地缓存与回溯、棋盘草稿/应用。 */
/** 已选列表 */
const selectedBlocks = [];

// 条目的当前属性值：红色法宝固定取唯一一档，普通法宝按品质取
const getItemAttrs = (item) =>
	item.fixed ? item.values[0] : item.values[item.quality];

function addSelectedBlock(item) {
	invalidateBest();
	// 同名同品质的视为相同选项，直接合并数量
	const exist = selectedBlocks.find(
		(it) => it.name === item.name && it.quality === item.quality,
	);
	if (exist) {
		exist.nums += item.nums;
	} else {
		selectedBlocks.push(item);
	}
	renderSelectedBlocks();
}

// 修改品质后可能与已有条目变成相同选项，此时合并并移除自身
function mergeSelectedBlock(item) {
	invalidateBest();
	const idx = selectedBlocks.indexOf(item);
	const dupIdx = selectedBlocks.findIndex(
		(it, i) =>
			i !== idx && it.name === item.name && it.quality === item.quality,
	);
	if (dupIdx !== -1) {
		selectedBlocks[dupIdx].nums += item.nums;
		selectedBlocks.splice(idx, 1);
	}
}

function renderSelectedBlocks() {
	els.selectedTable.innerHTML = "";
	const df = document.createDocumentFragment();

	if (!selectedBlocks.length) {
		df.appendChild(buildEmptyRow(8, "暂无数据，请从法宝列表添加"));
	}

	selectedBlocks.forEach((item, idx) => {
		const line = document.createElement("tr");
		const cells = Array.from({ length: 8 }, () => {
			const cell = document.createElement("td");
			line.appendChild(cell);
			return cell;
		});
		// 同 buildLine：移动端卡片字段名；编号 / 名称 / 操作按钮不加标签
		const labels = ["", "", "形状", "基础属性", "加成", "品质", "数量", ""];
		cells.forEach((cell, i) => {
			if (labels[i]) cell.dataset.label = labels[i];
		});

		cells[0].textContent = idx + 1;
		cells[1].textContent = item.name;
		cells[2].appendChild(utils.shape2Html(item.shape, item.quality));
		cells[3].appendChild(utils.formatAttr(getItemAttrs(item)));
		cells[4].appendChild(utils.formatBonus(item.bonus, getItemAttrs(item)[3]));

		// 品质：普通法宝可调整，红色法宝固定五阶
		cells[5].appendChild(
			utils.formatQuality(item.quality, item.values, item.fixed, (qtt) => {
				item.quality = qtt;
				mergeSelectedBlock(item);
				renderSelectedBlocks();
			}),
		);

		const ipt = document.createElement("input");
		ipt.className = "num-input";
		ipt.type = "number";
		ipt.min = 1;
		ipt.value = item.nums;
		ipt.addEventListener("change", () => {
			item.nums = Math.max(1, Number(ipt.value) || 1);
			ipt.value = item.nums;
			invalidateBest();
			updateSelStats();
		});
		cells[6].appendChild(ipt);
		numStepper(ipt);

		const btn = document.createElement("button");
		btn.className = "btn-primary btn-danger";
		btn.textContent = "删除";
		btn.addEventListener("click", () => {
			selectedBlocks.splice(idx, 1);
			invalidateBest();
			renderSelectedBlocks();
		});
		cells[7].appendChild(btn);

		df.appendChild(line);
	});

	els.selectedTable.appendChild(df);
	updateSelStats();
}

// 格数不满蓝色、刚好绿色、超出黄色
function updateSelStats() {
	const count = selectedBlocks.reduce((s, it) => s + it.nums, 0);
	const used = selectedBlocks.reduce(
		(s, it) => s + it.nums * SolverCore.engShapeOffsets(it.shape).area,
		0,
	);
	const total = boardState.cols * boardState.rows - boardState.disabled.size;
	els.statsCount.textContent = count;
	els.statsCells.textContent = `${used}/${total}`;
	els.statsCells.classList.remove("stats-low", "stats-full", "stats-over");
	const cls =
		used < total ? "stats-low" : used === total ? "stats-full" : "stats-over";
	els.statsCells.classList.add(cls);
}

/** 已选列表：本地方案缓存 */
// 存储结构：索引 key 存元信息列表 [{ key, name, updatedAt }]，具体数据按索引 key 单独存取，可存多组
const PRESET_INDEX_KEY = "fabao-presets:index";
const PRESET_DATA_PREFIX = "fabao-presets:data:";
const PRESET_MAX = 40;

/** 历史最优：回溯 */
// 当前已选列表下的历史最优结果（含日志与棋盘快照）：多次计算只保留最高分。
// 已选列表未入缓存时在内存中维护，随方案保存一并写入本地缓存；
// 已选列表增删改 / 清空、棋盘变更即失效；权重改到与历史最优不一致时也失效
let memBest = null;
// 当前已选列表来源 / 已保存的方案 key：计算出新最优时回写该方案的缓存数据
let activePresetKey = null;

// 当前设置的归一化权重（全 0 按等权 1:1:1，与快照规则一致）
const currentWeights = () => {
	const w = [calcWeights.atk, calcWeights.def, calcWeights.hp];
	return w.every((x) => x === 0) ? [1, 1, 1] : w;
};

// 历史最优的计算权重或目标模式与当前设置不一致（结果对应的是另一个问题）
// 旧缓存没有 fillFirst 字段，按属性优先对待（旧结果本就是在属性优先下算的）
const bestIsStale = () =>
	!!memBest &&
	(String(currentWeights()) !== String(memBest.weights) ||
		!!memBest.fillFirst !== els.fillFirst.checked);

// 无历史最优或计算进行中时禁用（防止回溯内容被实时推送的新最优覆盖）
function updateRecallBtn() {
	els.recallBtn.disabled = !memBest || calcState.running;
}

// 历史最优作废（棋盘 / 权重变更）：已选列表本身没变，
// 与已存方案的关联保留，重新计算后仍回写该方案
function dropBest() {
	memBest = null;
	updateRecallBtn();
}

// 已选列表本身变动（增删改 / 清空）：历史最优作废，
// 同时断开与已存方案的关联（列表已与缓存内容不一致，不再回写）
function invalidateBest() {
	dropBest();
	activePresetKey = null;
}

// 结算时捕获最优结果：result 剔除不可序列化的 ctx，连同日志与棋盘快照一起保存
function captureBest() {
	const logs = [...els.logScroll.querySelectorAll(".log-line")].map((n) => ({
		t: n.textContent,
		c: n.className.replace("log-line", "").trim(),
	}));
	const { ctx, ...result } = engine.best.result;
	return {
		v: 5, // 评分口径版本：5 = 归一化属性分 + 真武神镯×大力丸定制联动分；旧缓存口径不同，不直接比较
		score: engine.best.score,
		weights: engine.snap.weights.slice(), // 判定多次计算的分数是否可比
		fillFirst: !!engine.snap.fillFirst, // 判定目标模式（填满/属性优先）是否一致
		result,
		logs,
		status: els.logStatus.textContent,
		board: {
			cols: boardState.cols,
			rows: boardState.rows,
			disabled: [...boardState.disabled],
		},
	};
}

// 回溯：把历史最优的布局、图例与日志重新展示出来
function recallBest() {
	if (!memBest || calcState.running) return;
	const b = memBest.board;
	renderLayoutSolution(memBest.result, {
		cols: b.cols,
		rows: b.rows,
		disabled: new Set(b.disabled),
	});
	els.logScroll.querySelectorAll(".log-line").forEach((n) => n.remove());
	memBest.logs.forEach((l) => logLine(l.t, l.c));
	// 方案「档案」的计算权重可能与当前设置不一致（权重变更本会让内存最优失效，
	// 但缓存档案不受此限），此时在状态行标注当时的权重，避免误读
	const stale = bestIsStale();
	const wTxt = stale
		? `（计算时权重 攻${fmtNum(memBest.weights[0])}/防${fmtNum(memBest.weights[1])}/血${fmtNum(memBest.weights[2])}）`
		: "";
	logStatus(
		`已回溯历史最优${wTxt}${memBest.status ? `｜${memBest.status}` : ""}`,
	);
	logLine(`已回溯历史最优结果${wTxt}`, "log-sys");
	// 布局面板闪烁一下，让回溯生效有明确反馈
	els.layoutPanel.classList.remove("recall-flash");
	void els.layoutPanel.offsetWidth; // 强制重排，重复点击也能重新触发动画
	els.layoutPanel.classList.add("recall-flash");
}

function presetReadIndex() {
	try {
		const arr = JSON.parse(localStorage.getItem(PRESET_INDEX_KEY) || "[]");
		return Array.isArray(arr) ? arr : [];
	} catch {
		return [];
	}
}

function presetRefreshSelect() {
	const list = presetReadIndex();
	const df = document.createDocumentFragment();
	const ph = document.createElement("option");
	ph.value = "";
	ph.textContent = list.length ? "选择已存方案…" : "暂无已存方案";
	df.appendChild(ph);
	list.forEach((p) => {
		const opt = document.createElement("option");
		opt.value = p.key;
		opt.textContent = `${p.name}（${new Date(p.updatedAt).toLocaleString()}）`;
		df.appendChild(opt);
	});
	els.presetSelect.replaceChildren(df);
}

function presetSave() {
	if (!selectedBlocks.length) {
		logLine("已选列表为空，没有可保存的数据", "log-sys");
		return;
	}
	const name = (prompt("为当前已选列表起一个名称：") || "").trim();
	if (!name) return;
	try {
		const list = presetReadIndex();
		const exist = list.find((p) => p.name === name);
		if (exist && !confirm(`已存在同名方案「${name}」，要覆盖吗？`)) {
			return;
		}
		if (!exist && list.length >= PRESET_MAX) {
			logLine(
				`方案数量已达上限 ${PRESET_MAX} 组，请先删除一些方案再保存`,
				"log-sys",
			);
			return;
		}
		const key = exist
			? exist.key
			: Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
		// 历史最优（若有）随方案一并缓存，载入后可回溯
		localStorage.setItem(
			PRESET_DATA_PREFIX + key,
			JSON.stringify({ blocks: selectedBlocks, best: memBest }),
		);
		activePresetKey = key;
		if (exist) {
			exist.updatedAt = Date.now();
		} else {
			list.unshift({ key, name, updatedAt: Date.now() });
		}
		localStorage.setItem(PRESET_INDEX_KEY, JSON.stringify(list));
		presetRefreshSelect();
		els.presetSelect.value = key;
		logLine(
			`已保存方案「${name}」，共 ${selectedBlocks.length} 项${memBest ? "（含历史最优结果）" : ""}`,
			"log-sys",
		);
	} catch {
		logLine("保存失败：浏览器本地存储不可用", "log-sys");
	}
}

function presetLoad() {
	const key = els.presetSelect.value;
	if (!key) return;
	try {
		const raw = JSON.parse(
			localStorage.getItem(PRESET_DATA_PREFIX + key) || "null",
		);
		// 兼容旧格式（纯数组，无历史最优）与新格式（{ blocks, best }）
		const data = Array.isArray(raw) ? raw : raw && raw.blocks;
		if (!Array.isArray(data)) throw new Error("bad data");
		data.forEach((it) => {
			if (
				!it ||
				typeof it.name !== "string" ||
				!Array.isArray(it.shape) ||
				typeof it.nums !== "number"
			) {
				throw new Error("bad item");
			}
		});
		selectedBlocks.length = 0;
		data.forEach((it) => selectedBlocks.push(it));
		renderSelectedBlocks();
		// 方案已入缓存：恢复其携带的历史最优，允许直接回溯
		activePresetKey = key;
		// 只恢复当前评分口径（v5）的缓存；旧版结果未计入定制联动，重新计算更可靠。
		memBest =
			!Array.isArray(raw) && raw && raw.best && raw.best.v === 5 && raw.best.result
				? raw.best
				: null;
		updateRecallBtn();
		logLine(
			`已载入方案，共 ${data.length} 项${memBest ? "，可回溯历史最优" : ""}`,
			"log-sys",
		);
	} catch {
		// 数据解析失败（损坏或版本不兼容）：提示用户并清除该方案，避免残留脏数据导致后续操作异常
		const list = presetReadIndex();
		const target = list.find((p) => p.key === key);
		logLine("载入失败：方案数据不存在或已损坏", "log-sys");
		if (
			confirm(
				`方案「${target ? target.name : key}」的数据解析失败，可能已损坏或与当前版本不兼容。\n是否删除该方案？`,
			)
		) {
			localStorage.removeItem(PRESET_DATA_PREFIX + key);
			localStorage.setItem(
				PRESET_INDEX_KEY,
				JSON.stringify(list.filter((p) => p.key !== key)),
			);
			presetRefreshSelect();
			logLine("已删除损坏的方案数据", "log-sys");
		}
	}
}

function presetDelete() {
	const key = els.presetSelect.value;
	if (!key) return;
	const list = presetReadIndex();
	const target = list.find((p) => p.key === key);
	if (target && !confirm(`确定删除方案「${target.name}」吗？`)) return;
	localStorage.removeItem(PRESET_DATA_PREFIX + key);
	localStorage.setItem(
		PRESET_INDEX_KEY,
		JSON.stringify(list.filter((p) => p.key !== key)),
	);
	// 删除的是当前载入方案时断开回写关联；已选列表和历史最优仍保留在当前内存会话中，
	// 但之后计算不会再往已删除的 key 写孤儿缓存。
	if (activePresetKey === key) activePresetKey = null;
	presetRefreshSelect();
}

function presetInit() {
	els.presetSaveBtn.addEventListener("click", presetSave);
	els.presetDelBtn.addEventListener("click", presetDelete);
	els.presetSelect.addEventListener("change", () => {
		if (!els.presetSelect.value) return;
		if (
			selectedBlocks.length &&
			!confirm("载入将替换当前已选列表中的数据，是否继续？")
		) {
			els.presetSelect.value = "";
			return;
		}
		presetLoad();
	});
	presetRefreshSelect();
}

/** 棋盘 */
// 已应用的棋盘配置：长(cols) * 宽(rows)，disabled 存放禁用点（"行,列"）
const boardState = {
	cols: 7,
	rows: 6,
	disabled: new Set(),
};

// 编辑草稿：棋盘设置面板的改动实时作用于草稿，点击「应用到布局」才同步到 boardState
const boardDraft = {
	cols: 7,
	rows: 6,
	disabled: new Set(),
};

const BOARD_SIZE_LIMIT = { min: 1, max: 20 };

function renderBoard() {
	const { cols, rows, disabled } = boardDraft;
	const df = document.createDocumentFragment();

	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const key = `${r},${c}`;
			const cell = document.createElement("div");
			cell.className = disabled.has(key) ? "board-cell disabled" : "board-cell";
			cell.addEventListener("click", () => {
				if (disabled.has(key)) {
					disabled.delete(key);
				} else {
					disabled.add(key);
				}
				cell.classList.toggle("disabled");
			});
			df.appendChild(cell);
		}
	}

	els.boardGrid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
	els.boardGrid.replaceChildren(df);
}

// 实时布局的棋盘：只读展示已应用配置，渲染 boardState（空棋盘）
function renderLayoutBoard() {
	drawLayoutCanvas(null);
}

function applyBoardDraft() {
	boardState.cols = boardDraft.cols;
	boardState.rows = boardDraft.rows;
	boardState.disabled = new Set(boardDraft.disabled);
	renderLayoutBoard();
	updateSelStats();
	els.layoutLegend.replaceChildren();
	dropBest();
}

function boardInit() {
	const bindSizeInput = (ipt, key) => {
		ipt.addEventListener("change", () => {
			const { min, max } = BOARD_SIZE_LIMIT;
			const val = Math.min(max, Math.max(min, Number(ipt.value) || min));
			ipt.value = val;
			boardDraft[key] = val;
			renderBoard();
		});
	};
	bindSizeInput(els.boardCols, "cols");
	bindSizeInput(els.boardRows, "rows");
	els.applyBoardBtn.addEventListener("click", applyBoardDraft);
	renderBoard();
	renderLayoutBoard();
}

/** 清空已选列表：与已选列表「清空」按钮完全一致的行为（识别导入前复用） */
function clearSelectedBlocks() {
	selectedBlocks.length = 0;
	invalidateBest();
	renderSelectedBlocks();
	// 实时布局与计算日志一并清空
	layoutShown = null;
	hideCellTip();
	renderLayoutBoard();
	els.layoutLegend.replaceChildren();
	els.logScroll.querySelectorAll(".log-line").forEach((n) => n.remove());
	logStatus("未在计算");
}
