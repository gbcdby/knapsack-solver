/* 主页面截图导入界面层：弹窗、切格预览、识别结果编辑、选格补录与导入。
 * 图像识别算法在 scan-core.js，本文件只负责浏览器交互。 */
/** 截图导入：棋盘定位 + 归一化切格 */
/**
 * 流程：截图 → 定位棋盘（OpenCV 自动定位，失败可手动框选）→ 按行列切格。
 * 产出 scanner.result 供「品质识别 / 图标模板匹配」直接消费：
 *   { img(ImageBitmap), rect: {L,T,R,B}(原图坐标), cols, rows, cellSize(归一化边长 px),
 *     cells: canvas[][]（cells[行][列]，每格重采样为 cellSize²，与截图分辨率无关，模板只需一份）,
 *     grid: 整盘归一化预览图 }
 */
const scanner = {
	result: null,
	// 检测在缩放到该宽度的副本上进行，平衡精度与速度
	detectWidth: SCAN_DETECT_WIDTH,
	cv: null, // OpenCV.js 运行时（加载失败保持 null，退化为手动框选）
	img: null, // 当前截图
	rect: null, // 当前棋盘区域（原图坐标）
	picking: false, // 手动框选模式（自动定位失败时自动进入）
	pickStart: null,
	editing: false, // 边界调整模式
	drag: null, // 边界拖拽状态 { zone, x0, y0, k, rect0 }
	// 识别结果（法宝列表）：{ thumb, name, type, quality, count, confidence }
	// 自动识别行另带 cells/anchor/pieces；manual 为 true 的行为手动录入（新增 / 选格补录），
	// 重新识别 / 换图 / 重新切格时整表重建，一并清除
	items: [],
	// 识别出的棋子：{ name, names, type, quality, shape, cells, anchor, confidence, thumb }
	pieces: [],
	// 结果表 hover / 触摸的行号：预览图据此高亮对应棋子覆盖格，-1 表示无
	hoverIdx: -1,
	// 预览图 tooltip 指向的行号与具体棋子（mouse hover / touch 点按），仅高亮该棋子本身
	tipIdx: -1,
	tipPiece: null,
	// 选格补录模式：点选未被识别覆盖的格子组成法宝，实时识别后手动填入结果表
	cellPick: false,
	pickSel: new Set(), // 已选格子 "r,c"
	pickHadSel: false, // 上一次表单刷新时是否有选中格（类型/品质推荐只在新一次点选时填入）
	pickNameAuto: "", // 名称栏上一次自动填入值（用户手改后不再覆盖）
	statusTimer: 0, // 状态条自动隐藏计时器
};

/* SCAN_CELL_SIZE / SCAN_REC / scanDetectBoard / scanSliceCells / 特征与签名 /
 * 候选生成 / packing / 命名 等识别核心已抽到 script/scan-core.js，
 * 与 tools/法宝图标指纹提取工具.html 共用，改动只需维护该文件 */
const scanEls = {
	openBtn: document.querySelector(".scan-open-btn"),
	modal: document.querySelector(".scan-modal"),
	panel: document.querySelector(".scan-panel"),
	closeBtn: document.querySelector(".scan-close-btn"),
	body: document.querySelector(".scan-body"),
	media: document.querySelector(".scan-media"),
	drop: document.querySelector(".scan-drop"),
	file: document.querySelector(".scan-file"),
	stage: document.querySelector(".scan-stage"),
	canvas: document.querySelector(".scan-canvas"),
	reuploadBtn: document.querySelector(".scan-reupload-btn"),
	resultBody: document.querySelector(".scan-result-body"),
	tbody: document.querySelector(".scan-tbody"),
	addBtn: document.querySelector(".scan-add-btn"),
	status: document.querySelector(".scan-status"),
	tip: document.querySelector(".scan-tip"),
	autoBtn: document.querySelector(".scan-auto-btn"),
	manualBtn: document.querySelector(".scan-manual-btn"),
	editBtn: document.querySelector(".scan-edit-btn"),
	recognizeBtn: document.querySelector(".scan-recognize-btn"),
	pickBtn: document.querySelector(".scan-pick-btn"),
	pickBar: document.querySelector(".scan-pick-bar"),
	pickNote: document.querySelector(".scan-pick-note"),
	pickShape: document.querySelector(".scan-pick-shape"),
	pickType: document.querySelector(".scan-pick-type"),
	pickQuality: document.querySelector(".scan-pick-quality"),
	pickName: document.querySelector(".scan-pick-name"),
	pickNameList: document.querySelector(".scan-pick-name-list"),
	pickClearBtn: document.querySelector(".scan-pick-clear-btn"),
	pickConfirmBtn: document.querySelector(".scan-pick-confirm-btn"),
	importBtn: document.querySelector(".scan-import-btn"),
	fsBtn: document.querySelector(".scan-fs-btn"),
	fsToolbar: document.querySelector(".scan-fs-toolbar"),
	fsAuto: document.querySelector(".scan-fs-auto"),
	fsManual: document.querySelector(".scan-fs-manual"),
	fsEdit: document.querySelector(".scan-fs-edit"),
	fsRecognize: document.querySelector(".scan-fs-recognize"),
	fsPick: document.querySelector(".scan-fs-pick"),
	fsUpload: document.querySelector(".scan-fs-upload"),
	fsExit: document.querySelector(".scan-fs-exit"),
	statsCells: document.querySelector(".scan-stats-cells"),
	statsCount: document.querySelector(".scan-stats-count"),
};

/** 状态条：悬浮在预览图底部；ok 类消息 3 秒后自动隐藏 */
function scanStatus(text, cls) {
	clearTimeout(scanner.statusTimer);
	if (!text) {
		scanEls.status.hidden = true;
		return;
	}
	scanEls.status.textContent = text;
	scanEls.status.className = `scan-status${cls ? ` ${cls}` : ""}`;
	scanEls.status.hidden = false;
	if (cls === "ok") {
		scanner.statusTimer = setTimeout(() => {
			scanEls.status.hidden = true;
		}, 3000);
	}
}

/** OpenCV 下载 / 初始化进度提示：首次识别卡在组件加载时让用户知道进度 */
function scanCvProgress({ loaded, total, phase }) {
	if (scanEls.modal.hidden) return;
	if (phase === "init") {
		scanStatus("识别组件初始化中…");
		return;
	}
	const mb = (loaded / 1048576).toFixed(1);
	const pct = Math.min(100, Math.round((loaded / total) * 100));
	scanStatus(`识别组件下载中 ${pct}%（${mb}MB）…`);
}

/** 网格行列数跟随主页棋盘配置 */
function scanGridDims() {
	return {
		cols: Number(els.boardCols.value) || 1,
		rows: Number(els.boardRows.value) || 1,
	};
}

/** 法宝目录下拉选项：名称 -> 是否红色法宝（品质固定五阶） */
const SCAN_BLOCK_NAMES = (() => {
	const map = new Map();
	Object.values(BLOCKS).forEach((blockObj) => {
		Object.keys(blockObj.normal || {}).forEach((name) => map.set(name, false));
		Object.keys(blockObj.red || {}).forEach((name) => map.set(name, true));
	});
	return map;
})();

/** 法宝名称 -> 形状，用于统计占用格数 */
const SCAN_BLOCK_SHAPES = (() => {
	const map = new Map();
	Object.values(BLOCKS).forEach((blockObj) => {
		Object.entries(blockObj.normal || {}).forEach(([name, d]) =>
			map.set(name, d.shape),
		);
		Object.entries(blockObj.red || {}).forEach(([name, d]) =>
			map.set(name, d.shape),
		);
	});
	return map;
})();

/** 法宝名称 -> 导入已选列表所需的完整数据（values 结构与主表 buildLine / addSelectedBlock 完全一致） */
const SCAN_BLOCK_DETAILS = (() => {
	const map = new Map();
	Object.entries(BLOCKS).forEach(([type, blockObj]) => {
		Object.entries(blockObj.normal || {}).forEach(([name, d]) =>
			map.set(name, {
				type,
				shape: d.shape,
				values: d.value,
				bonus: d.bonus,
				fixed: false,
			}),
		);
		Object.entries(blockObj.red || {}).forEach(([name, d]) =>
			map.set(name, {
				type,
				shape: d.shape,
				values: [d.value],
				bonus: d.bonus,
				fixed: true,
			}),
		);
	});
	return map;
})();

// 名称候选推导：按 类型 + 品质（五阶=红法宝组）+ 形状（识别出行带 shapeMat 时）筛选法宝目录；
// 类型未选遍历全类型，形状未知只按类型 + 品质过滤；结果表名称下拉与选格补录的名称推荐共用
function scanNameCandidates(item) {
	const shapeJson = item.pieces?.length
		? JSON.stringify(item.pieces[0].shapeMat)
		: null;
	const red = item.quality === 4;
	const types = item.type ? [item.type] : Object.keys(BLOCKS);
	const seen = new Set();
	types.forEach((t) => {
		const grp = (BLOCKS[t] || {})[red ? "red" : "normal"] || {};
		Object.entries(grp).forEach(([name, d]) => {
			if (shapeJson && JSON.stringify(d.shape) !== shapeJson) return;
			seen.add(name);
		});
	});
	return [...seen];
}

/** cells（[[r,c],...]）平移归一化到原点后展开为 0/1 矩阵（形状比较用，同 scan-bench 口径） */
function scanCellsToMat(cells) {
	const mr = Math.min(...cells.map(([r]) => r));
	const mc = Math.min(...cells.map(([, c]) => c));
	const hr = Math.max(...cells.map(([r]) => r)) - mr + 1;
	const hc = Math.max(...cells.map(([, c]) => c)) - mc + 1;
	const mat = Array.from({ length: hr }, () => new Array(hc).fill(0));
	cells.forEach(([r, c]) => {
		mat[r - mr][c - mc] = 1;
	});
	return mat;
}

/** 矩阵顺时针旋转 90° */
function scanRotMat(mat) {
	const h = mat.length;
	const w = mat[0].length;
	const out = Array.from({ length: w }, () => new Array(h).fill(0));
	for (let r = 0; r < h; r++) {
		for (let c = 0; c < w; c++) out[c][h - 1 - r] = mat[r][c];
	}
	return out;
}

// 期望名称推导（选格补录用，同 scan-bench scanExpectNames 口径）：BLOCKS[type][红/普通] 中
// shape 与选中格形状一致的条目，含旋转匹配；quality 0-4（4 为红），返回 { names, rotated }
function scanExpectNames(type, quality, cells) {
	const grp = (BLOCKS[type] || {})[quality === 4 ? "red" : "normal"] || {};
	let mat = scanCellsToMat(cells);
	for (let i = 0; i < 4; i++) {
		const json = JSON.stringify(mat);
		const names = Object.entries(grp)
			.filter(([, d]) => JSON.stringify(d.shape) === json)
			.map(([name]) => name);
		if (names.length || i === 3)
			return { names, rotated: i > 0 && names.length > 0 };
		mat = scanRotMat(mat);
	}
	return { names: [], rotated: false };
}

/** 选中格四邻连通性校验（选格补录确认前兜底） */
function scanCellsConnected(cells) {
	const set = new Set(cells.map(([r, c]) => `${r},${c}`));
	const seen = new Set([cells[0].join(",")]);
	const queue = [cells[0]];
	while (queue.length) {
		const [r, c] = queue.pop();
		[
			[r - 1, c],
			[r + 1, c],
			[r, c - 1],
			[r, c + 1],
		].forEach(([nr, nc]) => {
			const k = `${nr},${nc}`;
			if (set.has(k) && !seen.has(k)) {
				seen.add(k);
				queue.push([nr, nc]);
			}
		});
	}
	return seen.size === set.size;
}

/** 件数 + 格数统计：占用格数/总格数，与已选列表同一套配色规则 */
function scanUpdateStats() {
	const count = scanner.items.reduce((s, it) => s + it.count, 0);
	const used = scanner.items.reduce((s, it) => {
		const shape = SCAN_BLOCK_SHAPES.get(it.name);
		if (shape) return s + it.count * SolverCore.engShapeOffsets(shape).area;
		// 名称未匹配但识别出形状的行：按 pieces 的 shapeMat 占位面积估算
		// （取各次出现面积的均值再乘数量，与命名行的 count 口径一致），避免按 0 格统计
		if (it.pieces?.length) {
			const perUnit =
				it.pieces.reduce((a, p) => a + SolverCore.engShapeOffsets(p.shapeMat).area, 0) /
				it.pieces.length;
			return s + it.count * perUnit;
		}
		return s;
	}, 0);
	scanEls.statsCount.textContent = count;
	const { cols, rows } = scanGridDims();
	const total = cols * rows - boardState.disabled.size;
	scanEls.statsCells.textContent = `${used}/${total}`;
	scanEls.statsCells.classList.remove("stats-low", "stats-full", "stats-over");
	const cls =
		used < total ? "stats-low" : used === total ? "stats-full" : "stats-over";
	scanEls.statsCells.classList.add(cls);
}

/** 渲染识别结果表（法宝列表）：编号 / 缩略图 / 名称 / 品质 / 数量可改，置信度只读，行可删；
 * hover / 触摸某行时，左侧预览图高亮该行对应的棋子覆盖格 */
function scanRenderItems() {
	// 结果表重建后 tooltip 引用的行号可能失效，一并清除（重绘由本函数末尾统一触发）
	scanHideTip(false);
	// 空态与主表一致：无数据时渲染表内占位行
	if (!scanner.items.length) {
		scanEls.tbody.replaceChildren(
			buildEmptyRow(8, "识别结果将在此展示；也可点击右上角「新增」手动录入"),
		);
		scanUpdateStats();
		// 条目清空后同步预览叠加层（无截图时 scanRedraw 内部直接返回）
		scanRedraw();
		return;
	}
	scanEls.tbody.replaceChildren(
		...scanner.items.map((item, idx) => {
			const tr = document.createElement("tr");

			const tdIdx = document.createElement("td");
			tdIdx.textContent = idx + 1;
			tr.appendChild(tdIdx);

			// 缩略图：识别出的格子图；手动新增行为空占位
			const tdThumb = document.createElement("td");
			const thumb = document.createElement("div");
			thumb.className = "scan-thumb";
			if (item.thumb) thumb.appendChild(item.thumb);
			tdThumb.appendChild(thumb);
			tr.appendChild(tdThumb);

			// 类型：识别填入（金木水火土等），可修改；变化联动名称候选筛选
			const tdType = document.createElement("td");
			tdType.dataset.label = "类型"; // 移动端卡片字段名
			const tSel = document.createElement("select");
			tSel.className = "scan-type-select";
			tSel.replaceChildren(
				...["", ...Object.keys(BLOCKS)].map((t) => {
					const opt = document.createElement("option");
					opt.value = t;
					opt.text = t || "未知";
					return opt;
				}),
			);
			tSel.value = item.type || "";
			tSel.addEventListener("change", () => {
				item.type = tSel.value;
				// 类型变化后重筛名称候选：清掉不再匹配的名称，唯一候选直接填入
				refreshNameFilter();
				scanRedraw();
			});
			tdType.appendChild(tSel);
			tr.appendChild(tdType);

			// 名称：可搜索下拉，输入过滤法宝目录；红色法宝品质固定五阶
			const tdName = document.createElement("td");
			const combo = document.createElement("div");
			combo.className = "scan-name-combo";
			const nameIn = document.createElement("input");
			nameIn.className = "scan-name-input";
			nameIn.type = "text";
			nameIn.placeholder = "搜索 / 选择法宝";
			nameIn.autocomplete = "off";
			nameIn.value = item.name || "";
			const nameList = document.createElement("div");
			nameList.className = "scan-name-list";
			nameList.hidden = true;
			combo.append(nameIn, nameList);
			tdName.appendChild(combo);
			tr.appendChild(tdName);

			// 品质：复用品质色样式；普通法宝按 values 档位数裁剪选项（无五阶），
			// 红色法宝品质固定五阶，与已选列表一致显示为彩色文本而非禁用下拉
			const tdQuality = document.createElement("td");
			tdQuality.dataset.label = "品质"; // 移动端卡片字段名
			const qSel = document.createElement("select");
			const qFixed = document.createElement("div");
			const syncQuality = () => {
				const detail = SCAN_BLOCK_DETAILS.get(item.name);
				const fixed = detail?.fixed === true;
				// 品质档位数跟随名称：普通法宝只有 values.length 档（无五阶），
				// 红色法宝固定五阶；名称未知时保留全部档位
				const maxQ = fixed
					? 4
					: detail
						? detail.values.length - 1
						: QUALITY_NAMES.length - 1;
				item.quality = fixed ? 4 : Math.min(item.quality, maxQ);
				// 名称变化时动态裁剪选项（档位数变化才重建，保留选中态）
				if (qSel.options.length !== maxQ + 1) {
					qSel.replaceChildren(
						...QUALITY_NAMES.slice(0, maxQ + 1).map((n, q) => {
							const option = document.createElement("option");
							option.value = q;
							option.text = `${n}阶`;
							return option;
						}),
					);
				}
				qSel.hidden = fixed;
				qFixed.hidden = !fixed;
				qSel.value = item.quality;
				qSel.className = `${utils.getQualityColor(item.quality)} block-quantity-select`;
				qFixed.textContent = utils.getQualityText(item.quality);
				qFixed.className = `${utils.getQualityColor(item.quality)} block-quantity-select disabled`;
			};
			qSel.addEventListener("change", () => {
				item.quality = Number(qSel.value);
				syncQuality();
				// 品质切换影响红 / 普通分组，名称候选随之重筛
				refreshNameFilter();
				// 叠加层按品质着色，品质变化后同步重绘
				scanRedraw();
			});
			tdQuality.append(qSel, qFixed);
			tr.appendChild(tdQuality);

			// 数量：该法宝在棋盘出现的次数（识别填入，可手改）
			const tdCount = document.createElement("td");
			tdCount.dataset.label = "数量"; // 移动端卡片字段名
			const cIn = document.createElement("input");
			cIn.type = "number";
			cIn.className = "num-input";
			cIn.min = 1;
			cIn.value = item.count;
			cIn.addEventListener("change", () => {
				item.count = Math.max(1, Number(cIn.value) || 1);
				cIn.value = item.count;
				scanUpdateStats();
			});
			tdCount.appendChild(cIn);
			numStepper(cIn);
			tr.appendChild(tdCount);

			// 置信度：模板匹配置信度（0~100），只读展示，按分数高低着色（高绿 / 中黄 / 低红）；
			// 手动新增无置信度显示占位
			const tdConf = document.createElement("td");
			tdConf.dataset.label = "置信度"; // 移动端卡片字段名
			if (item.confidence == null) {
				tdConf.textContent = "—";
			} else {
				const conf = document.createElement("span");
				conf.textContent = item.confidence;
				conf.className =
					item.confidence >= 85
						? "scan-conf-high"
						: item.confidence >= 60
							? "scan-conf-mid"
							: "scan-conf-low";
				tdConf.appendChild(conf);
			}
			tr.appendChild(tdConf);

			// 行 hover / 触摸：预览图高亮该行棋子的覆盖格（touch 点按切换，再点取消）；
			// 与预览图 tooltip 高亮互斥，激活时清掉 tooltip
			tr.addEventListener("mouseenter", () => {
				scanHideTip(false);
				scanner.hoverIdx = idx;
				scanRedraw();
			});
			tr.addEventListener("mouseleave", () => {
				if (scanner.hoverIdx === idx) {
					scanner.hoverIdx = -1;
					scanRedraw();
				}
			});
			tr.addEventListener(
				"touchstart",
				() => {
					scanner.hoverIdx = scanner.hoverIdx === idx ? -1 : idx;
					if (scanner.hoverIdx !== -1) scanHideTip(false);
					scanRedraw();
				},
				{ passive: true },
			);

			const tdDel = document.createElement("td");
			const delBtn = document.createElement("button");
			delBtn.className = "btn-primary btn-danger";
			delBtn.textContent = "删除";
			delBtn.addEventListener("click", () => {
				scanner.items.splice(idx, 1);
				scanRenderItems();
			});
			tdDel.appendChild(delBtn);
			tr.appendChild(tdDel);

			// 名称搜索下拉：focus / 输入时按 类型 + 品质 + 形状 过滤候选，点选或失焦时提交，
			// 名称变化联动品质（红色法宝固定五阶）与类型（选中名称即确定类型）
			const commitName = (name) => {
				item.name = name;
				nameIn.value = name;
				const detail = SCAN_BLOCK_DETAILS.get(name);
				if (detail && item.type !== detail.type) {
					item.type = detail.type;
					tSel.value = detail.type;
				}
				syncQuality();
				scanUpdateStats();
				// 名称变化可能钳制品质，叠加层同步重绘
				scanRedraw();
			};
			// 类型 / 品质变化后重筛候选：清掉不再匹配的名称；唯一候选时直接填入
			const refreshNameFilter = () => {
				const cands = scanNameCandidates(item);
				if (item.name && cands.length && !cands.includes(item.name)) {
					item.name = "";
					nameIn.value = "";
				}
				if (!item.name && cands.length === 1) {
					commitName(cands[0]);
					return;
				}
				scanUpdateStats();
			};
			const closeNameList = () => {
				nameList.hidden = true;
			};
			const openNameList = () => {
				const kw = nameIn.value.trim();
				const frag = document.createDocumentFragment();
				let count = 0;
				// 严格候选（类型 + 品质 + 形状）为空时逐级放宽：
				// 先去掉形状约束（识别形状在名录中无匹配时仍可人工选名），再退回全目录
				let cands = scanNameCandidates(item);
				if (!cands.length && item.pieces?.length)
					cands = scanNameCandidates({ type: item.type, quality: item.quality });
				if (!cands.length) cands = [...SCAN_BLOCK_NAMES.keys()];
				cands.forEach((name) => {
					if (kw && !name.includes(kw)) return;
					count++;
					const opt = document.createElement("div");
					opt.className = "scan-name-opt";
					opt.textContent = name;
					// mousedown 先于 blur 触发，阻止输入框失焦导致列表提前收起
					opt.addEventListener("mousedown", (e) => {
						e.preventDefault();
						commitName(name);
						closeNameList();
						// 选择完成后主动失焦（移动端收起键盘），
						// 避免焦点挂在输入框上、点下一个 select 第一次不响应
						nameIn.blur();
					});
					frag.appendChild(opt);
				});
				if (!count) {
					const none = document.createElement("div");
					none.className = "scan-name-opt none";
					none.textContent = "无匹配法宝";
					frag.appendChild(none);
				}
				nameList.replaceChildren(frag);
				// fixed 定位到输入框下方，避免被表格滚动区裁剪
				const r = nameIn.getBoundingClientRect();
				nameList.style.left = `${r.left}px`;
				nameList.style.top = `${r.bottom + 2}px`;
				nameList.style.width = `${Math.max(r.width, 120)}px`;
				nameList.hidden = false;
			};
			nameIn.addEventListener("focus", openNameList);
			nameIn.addEventListener("input", openNameList);
			nameIn.addEventListener("blur", () => {
				closeNameList();
				// 只接受目录中的名称，其余输入回退为原值
				if (SCAN_BLOCK_NAMES.has(nameIn.value)) {
					if (nameIn.value !== item.name) commitName(nameIn.value);
				} else {
					nameIn.value = item.name || "";
				}
			});
			syncQuality();
			return tr;
		}),
	);
	scanUpdateStats();
	// 删除 / 改名 / 改品质后同步预览叠加层（无截图时 scanRedraw 内部直接返回）
	scanRedraw();
}

function scanStopEditing() {
	scanner.editing = false;
	scanner.drag = null;
	scanEls.editBtn.classList.remove("active");
	scanEls.canvas.style.cursor = "";
}

/** OpenCV.js 加载由 script/opencv-loader.js 提供（全局 loadOpenCV，与指纹提取工具共用） */

/** 展示用缩放比：画布宽固定，坐标换算回图像像素 */
function scanDisplayScale() {
	return scanEls.canvas.width / scanner.img.width;
}

// 画布无法用 CSS 变量，统一从 :root 解析一次（新增颜色须先在 root 定义）
const SCAN_CSS = (() => {
	const s = getComputedStyle(document.documentElement);
	const v = (name) => s.getPropertyValue(name).trim();
	return {
		badgeBg: v("--tooltip-bg"), // 编号角标黑底
		badgeText: v("--white"), // 编号角标白字
		hover: v("--white"), // 结果表 hover / 触摸行的棋子高亮色
		accent: v("--accent"), // 选格补录的已选格子高亮色
	};
})();

/** 重绘截图与定位框 / 网格叠加层 */
function scanRedraw() {
	const { img, rect } = scanner;
	if (!img) return;
	const ctx = scanEls.canvas.getContext("2d");
	ctx.drawImage(img, 0, 0, scanEls.canvas.width, scanEls.canvas.height);
	if (!rect) return;
	const s = scanDisplayScale();
	const { cols, rows } = scanGridDims();
	const cw = ((rect.R - rect.L) / cols) * s;
	const ch = ((rect.B - rect.T) / rows) * s;
	// 线宽随画布分辨率取比例，保证不同尺寸截图下都清晰可见
	const L = rect.L * s;
	const T = rect.T * s;
	const R = rect.R * s;
	const B = rect.B * s;
	// 先画网格切分线，再压上外边界，交界处边界色不被盖住
	ctx.lineWidth = Math.max(2, scanEls.canvas.width * 0.005);
	ctx.strokeStyle = "#3fae5a";
	ctx.beginPath();
	for (let i = 1; i < cols; i++) {
		const x = L + cw * i;
		ctx.moveTo(x, T);
		ctx.lineTo(x, B);
	}
	for (let i = 1; i < rows; i++) {
		const y = T + ch * i;
		ctx.moveTo(L, y);
		ctx.lineTo(R, y);
	}
	ctx.stroke();
	ctx.lineWidth = Math.max(3, scanEls.canvas.width * 0.009);
	ctx.strokeStyle = "#e03c31";
	ctx.strokeRect(L, T, R - L, B - T);
	// 自动识别棋子叠加层：位置高亮 + 编号（与结果表行号一致，同一合并行同一编号）；
	// 颜色按品质区分，半透明填充不遮挡截图细节，描边清晰；手动录入行不画
	const SCAN_QUAL_STROKE = [
		"#3fae5a",
		"#3a8fd9",
		"#9b5fd0",
		"#d89a2b",
		"#e03c31",
	];
	scanner.items.forEach((item, idx) => {
		if (!item.pieces) return;
		const color = SCAN_QUAL_STROKE[item.quality] || "#3fae5a";
		item.pieces.forEach((p) => {
			ctx.fillStyle = color;
			ctx.globalAlpha = 0.22;
			p.cells.forEach(([r, c]) => {
				ctx.fillRect(L + cw * c, T + ch * r, cw, ch);
			});
			ctx.globalAlpha = 1;
			// 描边逐格勾勒，形状内部边界也可见
			ctx.strokeStyle = color;
			ctx.lineWidth = Math.max(1.5, scanEls.canvas.width * 0.003);
			p.cells.forEach(([r, c]) => {
				ctx.strokeRect(L + cw * c, T + ch * r, cw, ch);
			});
			// 编号圆点：画在锚点格左上角，黑底白字，数字与结果表行号一致
			const ax = L + cw * p.anchor[1];
			const ay = T + ch * p.anchor[0];
			const rad = Math.max(8, Math.min(cw, ch) * 0.22);
			ctx.beginPath();
			ctx.arc(ax + rad, ay + rad, rad, 0, Math.PI * 2);
			ctx.fillStyle = SCAN_CSS.badgeBg;
			ctx.fill();
			ctx.fillStyle = SCAN_CSS.badgeText;
			ctx.font = `bold ${Math.round(rad * 1.1)}px sans-serif`;
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillText(String(idx + 1), ax + rad, ay + rad);
		});
	});
	// 高亮绘制：加粗描边 + 更强填充压在最上层，与品质色叠加区分开；
	// 结果表 hover / 触摸高亮该行全部棋子，预览图 tooltip 只高亮当前指向的棋子本身
	const drawPieceHi = (p) => {
		ctx.fillStyle = SCAN_CSS.hover;
		ctx.globalAlpha = 0.4;
		p.cells.forEach(([r, c]) => {
			ctx.fillRect(L + cw * c, T + ch * r, cw, ch);
		});
		ctx.globalAlpha = 1;
		ctx.strokeStyle = SCAN_CSS.hover;
		ctx.lineWidth = Math.max(3, scanEls.canvas.width * 0.008);
		p.cells.forEach(([r, c]) => {
			ctx.strokeRect(L + cw * c, T + ch * r, cw, ch);
		});
	};
	const hItem = scanner.items[scanner.hoverIdx];
	if (hItem?.pieces) hItem.pieces.forEach(drawPieceHi);
	if (scanner.tipPiece) drawPieceHi(scanner.tipPiece);
	// 选格补录：已选格子高亮（accent 半透明填充 + 描边），压在普通叠加层之上
	if (scanner.pickSel.size) {
		ctx.fillStyle = SCAN_CSS.accent;
		ctx.globalAlpha = 0.35;
		scanner.pickSel.forEach((key) => {
			const [r, c] = key.split(",").map(Number);
			ctx.fillRect(L + cw * c, T + ch * r, cw, ch);
		});
		ctx.globalAlpha = 1;
		ctx.strokeStyle = SCAN_CSS.accent;
		ctx.lineWidth = Math.max(3, scanEls.canvas.width * 0.008);
		scanner.pickSel.forEach((key) => {
			const [r, c] = key.split(",").map(Number);
			ctx.strokeRect(L + cw * c, T + ch * r, cw, ch);
		});
	}
	// 边界调整模式：画出 8 个拖拽手柄（保持在叠加层之上）
	if (scanner.editing) {
		const hs = Math.max(7, scanEls.canvas.width * 0.014);
		const midX = (L + R) / 2;
		const midY = (T + B) / 2;
		ctx.fillStyle = "#fff";
		ctx.strokeStyle = "#e03c31";
		ctx.lineWidth = Math.max(1.5, scanEls.canvas.width * 0.003);
		for (const [hx, hy] of [
			[L, T],
			[midX, T],
			[R, T],
			[L, midY],
			[R, midY],
			[L, B],
			[midX, B],
			[R, B],
		]) {
			ctx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
			ctx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
		}
	}
	// 状态变化大多会触发重绘，顺带同步全屏操作栏按钮状态
	scanSyncFs();
}

/** 自动定位：缩放到检测宽度后跑检测，成功则换算回原图坐标并自动切分 */
async function scanAutoDetect() {
	if (!scanner.img) return;
	scanStatus("自动定位中…");
	try {
		// OpenCV 未就绪时等待下载，进度经 scanCvProgress 实时显示
		scanner.cv = await loadOpenCV(scanCvProgress);
		scanStatus("自动定位中…");
	} catch {
		scanEnterPicking("自动定位组件加载失败，请在截图上拖出棋盘区域");
		return;
	}
	const { cols, rows } = scanGridDims();
	// 检测图：1:1 取像素后走共享双线性重采样（与 node bench 逐字节一致）
	const { imgData, scale } = scanMakeDetectImage(scanner.img, scanner.detectWidth);
	const rect = scanDetectBoard(scanner.cv, imgData, cols, rows);
	if (!rect) {
		scanEnterPicking("自动定位失败，请在截图上拖出棋盘区域");
		return;
	}
	scanner.rect = {
		L: rect.L / scale,
		T: rect.T / scale,
		R: rect.R / scale,
		B: rect.B / scale,
	};
	scanRedraw();
	scanSlice();
}

/** 进入手动框选模式：十字光标，在图上拖出棋盘区域后自动切分 */
function scanEnterPicking(hint) {
	scanSetPick(false);
	scanHideTip(false);
	scanner.picking = true;
	scanner.pickStart = null;
	scanEls.recognizeBtn.disabled = true;
	scanEls.canvas.classList.add("picking");
	scanStatus(hint, "err");
}

/** 归一化切格：每格重采样为 SCAN_CELL_SIZE²，产出 scanner.result；
 * 切格完成即拿到棋盘位置信息，自动执行一次棋子识别（等同点击「开始识别」） */
function scanSlice() {
	const { img, rect } = scanner;
	if (!img || !rect) return;
	const { cols, rows } = scanGridDims();
	const { cells, grid } = scanSliceCells(img, rect, rows, cols);
	scanner.result = {
		img,
		rect: { ...rect },
		cols,
		rows,
		cellSize: SCAN_CELL_SIZE,
		cells,
		grid,
	};
	// 切格变化后旧识别坐标失效：清空棋子与结果表（手动录入行随后由自动识别整表重建）
	scanner.pieces = [];
	scanner.items = [];
	scanClearPickSel();
	scanRenderItems();
	scanEls.recognizeBtn.disabled = false;
	scanEls.pickBtn.disabled = false;
	// 拿到棋盘位置信息后自动识别一次棋子；识别结束的状态会覆盖此提示
	scanStatus(`定位完成：${rows}×${cols} 网格，正在自动识别棋子…`, "ok");
	scanRecognize();
}

/** 棋子识别核心 */
// 流程：scanner.result.cells(64×64) 逐格提取特征（品质底色 / 左上锚点 / 右下数字徽标）
// → 每个锚点枚举候选形状 → 回溯 + MRV + 位掩码全局 packing → 按 类型+形状+品质 查目录命名；
// 采样阈值与各步实现见 script/scan-core.js（与指纹提取工具共用）
/** 开始识别：特征 → 候选 → packing → 命名，结果填入 scanner.pieces 与 scanner.items */
function scanRecognize() {
	const res = scanner.result;
	if (!res) return;
	const { cells, rows, cols } = res;
	const feat = cells.map((row) =>
		row.map((cv) =>
			scanCellFeat(
				cv.getContext("2d").getImageData(0, 0, SCAN_CELL_SIZE, SCAN_CELL_SIZE)
					.data,
			),
		),
	);
	const { anchors, candMap } = scanGenCandidates(feat, rows, cols);
	const packed = scanPack(anchors, candMap, feat, rows, cols);
	// 组装棋子（scanner.pieces 供预览叠加层高亮 / 确认导入使用）
	scanner.pieces = [];
	packed.assign.forEach((cand) => {
		if (!cand) return;
		const named = scanNamePiece(cand, feat);
		const piece = {
			...named,
			quality: cand.quality,
			shape: cand.shape.key,
			shapeMat: cand.shape.mat,
			cells: cand.cells,
			anchor: cand.anchor,
			origin: cand.origin,
			score: cand.score,
			confidence: Math.max(
				5,
				Math.min(99, Math.round(100 * cand.score * named.nameFactor)),
			),
		};
		piece.thumb = scanPieceThumb(piece, cells);
		scanner.pieces.push(piece);
	});
	console.debug(
		"棋子识别",
		scanner.pieces.map(
			(p) =>
				`${p.anchor} ${p.name || p.names.join("/") || "?"} ${p.shape} q${p.quality}`,
		),
	);
	// 填入结果表：整表重建（手动录入行一并清除，由用户重新补录）；同名同品质合并数量
	scanner.items = [];
	const merged = new Map();
	scanner.pieces.forEach((p) => {
		const key = p.name ? `${p.name}|${p.quality}` : `?|${p.anchor}`;
		const old = merged.get(key);
		if (old) {
			old.count++;
			old.confidence = Math.min(old.confidence, p.confidence);
			old.pieces.push(p);
			return;
		}
		merged.set(key, {
			thumb: p.thumb,
			name: p.name,
			type: p.type || "",
			quality: p.quality,
			count: 1,
			confidence: p.confidence,
			cells: p.cells,
			anchor: p.anchor,
			pieces: [p],
			manual: false,
		});
	});
	merged.forEach((it) => scanner.items.push(it));
	scanRenderItems();
	const unnamed = scanner.pieces.filter((p) => !p.name).length;
	// 搜索超预算截断时结果不可靠，前缀提示人工核对
	const truncTip = packed.truncated
		? "搜索超预算，结果被截断，需人工核对；"
		: "";
	if (packed.cov < packed.total) {
		scanStatus(
			`${truncTip}部分识别：${scanner.pieces.length} 件，覆盖 ${packed.cov}/${packed.total} 格，有格子未能匹配，请人工核对`,
			"err",
		);
	} else if (packed.ambiguous || unnamed || packed.truncated) {
		scanStatus(
			`${truncTip}识别完成：${scanner.pieces.length} 件，覆盖 ${packed.cov}/${packed.total} 格；` +
				`${packed.ambiguous ? "存在近似歧义布局" : ""}${unnamed ? `${unnamed} 件名称待人工确认` : ""}`,
			"err",
		);
	} else {
		scanStatus(
			`识别完成：${scanner.pieces.length} 件法宝，覆盖 ${packed.cov}/${packed.total} 格`,
			"ok",
		);
	}
}

/** 格子是否已被某行结果（自动识别 / 选格补录）的棋子覆盖 */
function scanCellOccupied(r, c) {
	return scanner.items.some((it) =>
		it.pieces?.some((p) => p.cells.some(([pr, pc]) => pr === r && pc === c)),
	);
}

/** 格子 -> 覆盖该格的 { 行号, 棋子 }（无则 null），预览图 tooltip 命中检测用 */
function scanCellPieceHit(r, c) {
	for (let idx = 0; idx < scanner.items.length; idx++) {
		const piece = scanner.items[idx].pieces?.find((p) =>
			p.cells.some(([pr, pc]) => pr === r && pc === c),
		);
		if (piece) return { idx, piece };
	}
	return null;
}

/** 隐藏预览图法宝 tooltip 并清除对应高亮（redraw 为 false 时只隐浮层，由调用方负责重绘） */
function scanHideTip(redraw = true) {
	scanEls.tip.hidden = true;
	if (!scanner.tipPiece) return;
	scanner.tipIdx = -1;
	scanner.tipPiece = null;
	if (redraw) scanRedraw();
}

// 显示预览图法宝 tooltip：内容为 名称（类型）-品质（品质带颜色），同时高亮标注当前指向的棋子本身
// （同一合并行的其他同名棋子不高亮）；x / y 为指针 client 坐标，浮层跟随并做视口边缘收拢
function scanShowTip(idx, piece, x, y) {
	const item = scanner.items[idx];
	if (!item) {
		scanHideTip();
		return;
	}
	const tip = scanEls.tip;
	tip.replaceChildren();
	const name = document.createElement("span");
	name.textContent = item.name || "未命名";
	tip.appendChild(name);
	if (item.type) {
		const type = document.createElement("span");
		type.textContent = `（${item.type}）`;
		tip.appendChild(type);
	}
	const sep = document.createElement("span");
	sep.textContent = "-";
	tip.appendChild(sep);
	const quality = document.createElement("span");
	quality.textContent = utils.getQualityText(item.quality);
	quality.className = utils.getQualityColor(item.quality);
	tip.appendChild(quality);
	tip.hidden = false;
	// 浮层跟随指针右下方，超出视口右 / 下边缘时翻转到另一侧
	const m = 12;
	const tw = tip.offsetWidth;
	const th = tip.offsetHeight;
	tip.style.left = `${Math.max(4, x + m + tw > innerWidth ? x - m - tw : x + m)}px`;
	tip.style.top = `${Math.max(4, y + m + th > innerHeight ? y - m - th : y + m)}px`;
	if (scanner.tipPiece !== piece) {
		// 与结果表行高亮互斥：预览 tooltip 出现时清掉表格侧高亮
		scanner.hoverIdx = -1;
		scanner.tipIdx = idx;
		scanner.tipPiece = piece;
		scanRedraw();
	}
}

/** 选格补录模式开关：与框选 / 边界调整互斥，开启时显示补录条 */
function scanSetPick(on) {
	scanner.cellPick = on;
	if (on) scanHideTip(false);
	scanEls.pickBtn.classList.toggle("active", on);
	scanEls.pickBar.hidden = !on;
	if (!on) scanClearPickSel();
	else scanPickUpdate();
	scanEls.canvas.style.cursor = on ? "pointer" : "";
	// picking 类：移动端隐藏结果表放大预览、全屏时让补录条浮到预览层底部
	scanEls.panel.classList.toggle("picking", on);
	scanSyncFsPick();
	scanSyncFs();
	scanRedraw();
}

// 全屏 + 补录模式：把预览层底边抬到补录条上方，避免表单遮挡格子；
// ResizeObserver 跟随补录条高度变化（表单换行 / 下拉展开收起）
const scanFsPickRO = new ResizeObserver(() => scanSyncFsPickOffset());

function scanSyncFsPickOffset() {
	const inFsPick =
		scanEls.media.classList.contains("fs-mode") && scanner.cellPick;
	scanEls.media.style.bottom = inFsPick
		? `${scanEls.pickBar.offsetHeight}px`
		: "";
}

function scanSyncFsPick() {
	scanFsPickRO.disconnect();
	if (scanEls.media.classList.contains("fs-mode") && scanner.cellPick) {
		scanFsPickRO.observe(scanEls.pickBar);
	}
	scanSyncFsPickOffset();
}

/** 清空已选格子并刷新补录表单（不改变模式开关） */
function scanClearPickSel() {
	scanner.pickSel.clear();
	scanner.pickHadSel = false;
	scanner.pickNameAuto = "";
	scanEls.pickName.value = "";
	scanPickUpdate();
}

/** 选格补录：点选 / 取消一个格子（已被识别覆盖的格子不可选） */
function scanPickToggle(r, c) {
	const key = `${r},${c}`;
	if (scanCellOccupied(r, c)) {
		scanStatus("该格已被识别棋子占用，不可选", "err");
		return;
	}
	if (scanner.pickSel.has(key)) scanner.pickSel.delete(key);
	else scanner.pickSel.add(key);
	scanPickUpdate();
	scanRedraw();
}

// 补录表单联动（同指纹提取工具做法）：形状匹配 / 类型识别（元素徽标）/ 品质推荐（多数投票）/
// 名称候选推导；识别结果均可手动修改
function scanPickUpdate() {
	const sel = [...scanner.pickSel].map((k) => k.split(",").map(Number));
	const has = sel.length > 0;
	const notes = [];
	// 形状：先算出矩阵与规范名，图形化网格延后到品质投票之后渲染（颜色取最终品质值）
	let mat = null;
	let shapeKey = null;
	if (has) {
		mat = scanCellsToMat(sel);
		shapeKey = SHAPES[JSON.stringify(mat)] || null;
	}
	// 逐格特征：品质投票 + 元素徽标类型 + 空格预警
	if (has && scanner.result) {
		const tally = [0, 0, 0, 0, 0];
		let emptyCnt = 0;
		const dotTypes = [];
		sel.forEach(([r, c]) => {
			const data = scanner.result.cells[r][c]
				.getContext("2d")
				.getImageData(0, 0, SCAN_CELL_SIZE, SCAN_CELL_SIZE).data;
			const q = scanCellQualityVote(data);
			if (q < 0) emptyCnt++;
			else tally[q]++;
			const feat = scanCellFeat(data);
			if (feat.dot && feat.dotType) dotTypes.push(feat.dotType);
		});
		// 类型 / 品质推荐只在新一次点选（从空到非空）时填入，之后不覆盖用户手改
		if (!scanner.pickHadSel) {
			let mq = 0;
			tally.forEach((n, q) => {
				if (n > tally[mq]) mq = q;
			});
			if (tally[mq]) scanEls.pickQuality.value = mq;
			const uniq = [...new Set(dotTypes)];
			if (uniq.length === 1) scanEls.pickType.value = uniq[0];
			else if (uniq.length > 1) notes.push(`徽标识别冲突：${uniq.join(" / ")}，请手动确认类型`);
		}
		if (emptyCnt) notes.push(`注意：${emptyCnt} 个选中格像空格，请检查是否点错`);
	}
	scanner.pickHadSel = has;
	// 形状：图形化网格（复用主表 utils.shape2Html，颜色跟随最终品质值）+ 规范名文本，
	// SHAPES 双映射查不到规范名时文本标红提示
	scanEls.pickShape.className = `scan-pick-shape${has && !shapeKey ? " unknown" : ""}`;
	scanEls.pickShape.replaceChildren();
	if (has && mat) {
		scanEls.pickShape.appendChild(
			utils.shape2Html(mat, Number(scanEls.pickQuality.value) || 0),
		);
		const label = document.createElement("span");
		label.textContent = shapeKey || `未知形状（${sel.length} 格）`;
		scanEls.pickShape.appendChild(label);
	} else {
		scanEls.pickShape.textContent = "—";
	}
	// 名称候选：类型 + 品质 + 形状推导（含旋转匹配）；唯一候选自动填入，
	// 用户手改过（与上次自动值不同）则不覆盖；候选变为歧义 / 无匹配时清掉此前的自动填入值
	const type = scanEls.pickType.value;
	const quality = Number(scanEls.pickQuality.value);
	let expect = { names: [], rotated: false };
	if (has && type) expect = scanExpectNames(type, quality, sel);
	if (has && type) {
		notes.push(
			expect.names.length
				? `候选名称：${expect.names.join(" / ")}${expect.rotated ? "（旋转后匹配）" : ""}`
				: "名录无匹配，请检查类型 / 品质 / 选格",
		);
	}
	if (expect.names.length === 1) {
		if (
			!scanEls.pickName.value ||
			scanEls.pickName.value === scanner.pickNameAuto
		) {
			scanEls.pickName.value = expect.names[0];
			scanner.pickNameAuto = expect.names[0];
		}
	} else if (
		scanner.pickNameAuto &&
		scanEls.pickName.value === scanner.pickNameAuto
	) {
		scanEls.pickName.value = "";
		scanner.pickNameAuto = "";
	}
	scanEls.pickNote.textContent = has
		? notes.join("；")
		: "点选预览图中未被识别的格子组成法宝，识别结果会实时显示在下方";
	scanEls.pickConfirmBtn.disabled = !has;
}

/** 预览全屏开关（纯 CSS 全视口层，iPhone Safari 无 Fullscreen API） */
function scanSetFs(on) {
	scanEls.media.classList.toggle("fs-mode", on);
	// fs 类：配合 picking 类让补录条浮到全屏预览层底部
	scanEls.panel.classList.toggle("fs", on);
	scanEls.fsToolbar.hidden = !on;
	// 进入全屏时结果表不可见、浮层坐标也随布局变化失效：
	// 清掉表格点选残留的棋子高亮与预览 tooltip，避免高亮卡死无法取消
	if (on) {
		scanner.hoverIdx = -1;
		scanHideTip(false);
		scanRedraw();
	}
	scanSyncFsPick();
	scanSyncFs();
}

/** 全屏操作栏按钮状态与底部控制栏保持同步（禁用态 / 模式高亮） */
function scanSyncFs() {
	if (scanEls.fsToolbar.hidden) return;
	[
		[scanEls.fsAuto, scanEls.autoBtn],
		[scanEls.fsManual, scanEls.manualBtn],
		[scanEls.fsEdit, scanEls.editBtn],
		[scanEls.fsRecognize, scanEls.recognizeBtn],
		[scanEls.fsPick, scanEls.pickBtn],
	].forEach(([f, s]) => {
		f.disabled = s.disabled;
		f.classList.toggle("active", s.classList.contains("active"));
	});
}

function scanSetImage(bitmap) {
	scanner.img = bitmap;
	scanner.rect = null;
	scanner.result = null;
	scanner.picking = false;
	scanner.pickStart = null;
	// 换图后旧识别坐标失效：清空棋子与结果表（含手动录入行）
	scanner.pieces = [];
	scanner.items = [];
	scanSetPick(false);
	scanRenderItems();
	scanStopEditing();
	scanEls.canvas.classList.remove("picking");
	scanEls.drop.hidden = true;
	scanEls.stage.hidden = false;
	scanEls.reuploadBtn.hidden = false;
	scanEls.fsBtn.hidden = false;
	scanEls.autoBtn.disabled = false;
	scanEls.manualBtn.disabled = false;
	scanEls.editBtn.disabled = false;
	scanEls.recognizeBtn.disabled = true;
	scanEls.pickBtn.disabled = true;
	// 展示宽度上限 860px，超大图按比例缩小；显示尺寸由 CSS 按容器 contain
	const w = Math.min(860, bitmap.width);
	scanEls.canvas.width = w;
	scanEls.canvas.height = Math.round((bitmap.height * w) / bitmap.width);
	// 画面框宽高比（纯 CSS contain 用），随图片更新一次即可
	scanEls.media.style.setProperty(
		"--scan-ar",
		String(bitmap.width / bitmap.height),
	);
	scanRedraw();
	scanAutoDetect();
}

function scanLoadFile(file) {
	if (!file || !file.type.startsWith("image/")) return;
	// colorSpaceConversion:"none"：禁用 ICC 转换取原值，与 node bench 校准口径对齐
	// （P3 截图转 sRGB 会偏移饱和色 hue，水11 事故，详见 fp-worker.js fpwDecode 注释）
	createImageBitmap(file, { colorSpaceConversion: "none" }).then(scanSetImage, () => {
		scanStatus("图片读取失败", "err");
	});
}

// 用 requestAnimationFrame 节流高频事件（resize / scroll / pointermove）：同一帧内多次触发只保留最后一次，下一帧统一执行
const rafThrottle = (fn) => {
	let queued = false;
	let lastArgs = null;
	return (...args) => {
		lastArgs = args;
		if (queued) return;
		queued = true;
		requestAnimationFrame(() => {
			queued = false;
			fn(...lastArgs);
		});
	};
};

/** 弹窗开关：打开期间锁定底层页面滚动（html + body），关闭时恢复并还原滚动位置 */
let scanSavedScrollY = 0;
/** 弹窗打开时（及每次重切格后）记录的棋盘行列，用于用户取消重切格时恢复输入框原值 */
let scanModalDims = null;

function scanOpenModal() {
	scanSavedScrollY = window.scrollY;
	scanEls.modal.hidden = false;
	document.documentElement.style.overflow = "hidden";
	document.body.style.overflow = "hidden";
	scanModalDims = scanGridDims();
	// 首次打开即渲染空态占位行，与主表空态表现一致
	scanRenderItems();
}

function scanCloseModal() {
	scanSetFs(false);
	scanHideTip(false);
	scanEls.modal.hidden = true;
	document.documentElement.style.overflow = "";
	document.body.style.overflow = "";
	window.scrollTo(0, scanSavedScrollY);
}

function scanInit() {
	scanEls.openBtn.addEventListener("click", () => {
		scanOpenModal();
		// 提前加载 OpenCV，缩短首次定位等待；下载进度显示在预览区状态条
		loadOpenCV(scanCvProgress)
			.then((cv) => {
				scanner.cv = cv;
				// 尚未上传截图时给一句就绪反馈（自动隐藏），有图时由定位流程覆盖状态
				if (!scanner.img) scanStatus("识别组件已就绪", "ok");
			})
			.catch(() => {
				if (!scanner.img)
					scanStatus("识别组件加载失败，上传截图后可手动框选", "err");
			});
	});
	scanEls.closeBtn.addEventListener("click", scanCloseModal);

	scanEls.drop.addEventListener("click", () => scanEls.file.click());
	scanEls.file.addEventListener("change", () => {
		scanLoadFile(scanEls.file.files[0]);
		scanEls.file.value = "";
	});
	// 拖拽在整个预览区生效，已有预览图时也可以直接拖入新截图
	["dragover", "dragleave", "drop"].forEach((type) =>
		scanEls.media.addEventListener(type, (e) => {
			e.preventDefault();
			scanEls.media.classList.toggle("dragover", type === "dragover");
			if (type === "drop") scanLoadFile(e.dataTransfer.files[0]);
		}),
	);
	scanEls.reuploadBtn.addEventListener("click", () => scanEls.file.click());
	// 弹窗打开期间支持直接粘贴剪贴板截图
	document.addEventListener("paste", (e) => {
		if (scanEls.modal.hidden) return;
		const item = [...(e.clipboardData?.items || [])].find((it) =>
			it.type.startsWith("image/"),
		);
		if (item) scanLoadFile(item.getAsFile());
	});

	scanEls.autoBtn.addEventListener("click", scanAutoDetect);
	scanEls.manualBtn.addEventListener("click", () => {
		if (!scanner.img) return;
		scanStopEditing();
		scanSetPick(false);
		scanEnterPicking("手动框选：在截图上拖出棋盘区域");
	});
	// 调整边界：拖动边缘 / 角点缩放识别外边界，按住中间整体移动
	scanEls.editBtn.addEventListener("click", () => {
		if (!scanner.img) return;
		if (scanner.editing) {
			scanStopEditing();
			scanRedraw();
			return;
		}
		if (!scanner.rect) {
			scanStatus("请先自动定位或手动框选棋盘，再调整边界", "err");
			return;
		}
		scanSetPick(false);
		scanner.editing = true;
		scanner.picking = false;
		scanner.pickStart = null;
		scanHideTip(false);
		scanEls.canvas.classList.remove("picking");
		scanEls.editBtn.classList.add("active");
		scanStatus("调整边界：拖动边缘 / 角点缩放，按住中间移动；再次点击按钮退出");
		scanRedraw();
	});
	// 选格补录：与框选 / 边界调整互斥；开启后在预览图上点选未识别的格子
	scanEls.pickBtn.addEventListener("click", () => {
		if (scanner.cellPick) {
			scanSetPick(false);
			return;
		}
		if (!scanner.result) return;
		scanStopEditing();
		scanner.picking = false;
		scanner.pickStart = null;
		scanEls.canvas.classList.remove("picking");
		scanSetPick(true);
		scanStatus("选格补录：点选未被识别的格子组成法宝，确认后填入结果表");
	});
	// 补录条：类型 / 品质修改后重推名称候选；清除选择；确认填入结果表
	scanEls.pickType.replaceChildren(
		...["", ...Object.keys(BLOCKS)].map((t) => {
			const opt = document.createElement("option");
			opt.value = t;
			opt.text = t || "未知";
			return opt;
		}),
	);
	scanEls.pickQuality.replaceChildren(
		...QUALITY_NAMES.map((n, q) => {
			const opt = document.createElement("option");
			opt.value = q;
			opt.text = `${n}阶`;
			return opt;
		}),
	);
	scanEls.pickQuality.value = 3;
	scanEls.pickType.addEventListener("change", scanPickUpdate);
	scanEls.pickQuality.addEventListener("change", scanPickUpdate);
	scanEls.pickClearBtn.addEventListener("click", () => {
		scanClearPickSel();
		scanRedraw();
	});
	// 名称可搜索下拉：候选跟随 类型 + 品质 + 形状（同结果表筛选口径）
	const pickCommitName = (name) => {
		scanEls.pickName.value = name;
		scanner.pickNameAuto = "";
	};
	const pickOpenList = () => {
		const kw = scanEls.pickName.value.trim();
		const sel = [...scanner.pickSel].map((k) => k.split(",").map(Number));
		let cands = sel.length
			? scanNameCandidates({
					type: scanEls.pickType.value,
					quality: Number(scanEls.pickQuality.value),
					pieces: [{ shapeMat: scanCellsToMat(sel) }],
				})
			: [];
		// 严格候选为空时放宽形状约束（形状未匹配名录时仍可人工选名）
		if (sel.length && !cands.length)
			cands = scanNameCandidates({
				type: scanEls.pickType.value,
				quality: Number(scanEls.pickQuality.value),
			});
		const frag = document.createDocumentFragment();
		let count = 0;
		cands.forEach((name) => {
			if (kw && !name.includes(kw)) return;
			count++;
			const opt = document.createElement("div");
			opt.className = "scan-name-opt";
			opt.textContent = name;
			opt.addEventListener("mousedown", (e) => {
				e.preventDefault();
				pickCommitName(name);
				scanEls.pickNameList.hidden = true;
				// 选择完成后主动失焦（同结果表名称框），避免焦点残留影响下一个控件
				scanEls.pickName.blur();
			});
			frag.appendChild(opt);
		});
		if (!count) {
			const none = document.createElement("div");
			none.className = "scan-name-opt none";
			none.textContent = sel.length ? "无匹配法宝" : "请先点选格子";
			frag.appendChild(none);
		}
		scanEls.pickNameList.replaceChildren(frag);
		const r = scanEls.pickName.getBoundingClientRect();
		scanEls.pickNameList.style.left = `${r.left}px`;
		scanEls.pickNameList.style.top = `${r.bottom + 2}px`;
		scanEls.pickNameList.style.width = `${Math.max(r.width, 120)}px`;
		scanEls.pickNameList.hidden = false;
	};
	scanEls.pickName.addEventListener("focus", pickOpenList);
	scanEls.pickName.addEventListener("input", pickOpenList);
	scanEls.pickName.addEventListener("blur", () => {
		scanEls.pickNameList.hidden = true;
		if (!SCAN_BLOCK_NAMES.has(scanEls.pickName.value)) {
			scanEls.pickName.value =
				scanner.pickNameAuto || "";
		}
	});
	// 确认填入：校验连通 / 类型 / 名称后作为手动录入行加入结果表（重新识别时整表重建）
	scanEls.pickConfirmBtn.addEventListener("click", () => {
		const sel = [...scanner.pickSel].map((k) => k.split(",").map(Number));
		if (!sel.length) {
			scanStatus("请先点选棋子占用的格子", "err");
			return;
		}
		if (!scanCellsConnected(sel)) {
			scanStatus("选中格不连通，请检查选格", "err");
			return;
		}
		const type = scanEls.pickType.value;
		const quality = Number(scanEls.pickQuality.value);
		const name = scanEls.pickName.value.trim();
		if (!type) {
			scanStatus("请选择法宝类型", "err");
			return;
		}
		// 名称歧义（候选两个及以上）时必须先选择其一
		const expect = scanExpectNames(type, quality, sel);
		if (expect.names.length > 1 && !expect.names.includes(name)) {
			scanStatus(
				`名称有歧义：${expect.names.join(" / ")}，请选择其一`,
				"err",
			);
			return;
		}
		if (!name || !SCAN_BLOCK_NAMES.has(name)) {
			scanStatus("请从候选中选择法宝名称", "err");
			return;
		}
		const mat = scanCellsToMat(sel);
		const anchor = [...sel].sort((a, b) => a[0] - b[0] || a[1] - b[1])[0];
		const piece = {
			cells: sel,
			anchor,
			// 缩略图按形状包围盒拼接，origin 取包围盒左上角（锚点是其首格，未必最左）
			origin: [
				Math.min(...sel.map(([r]) => r)),
				Math.min(...sel.map(([, c]) => c)),
			],
			shapeMat: mat,
			shape: SHAPES[JSON.stringify(mat)] || "",
		};
		piece.thumb = scanPieceThumb(piece, scanner.result.cells);
		scanner.items.push({
			thumb: piece.thumb,
			name,
			type,
			quality,
			count: 1,
			confidence: null,
			manual: true,
			cells: sel,
			anchor,
			pieces: [piece],
		});
		scanClearPickSel();
		scanRenderItems();
		scanStatus(`已填入「${name}」到识别结果`, "ok");
	});
	// 预览全屏：操作栏按钮统一代理底部控制栏，逻辑单一出处
	scanEls.fsBtn.addEventListener("click", () => scanSetFs(true));
	scanEls.fsExit.addEventListener("click", () => scanSetFs(false));
	scanEls.fsAuto.addEventListener("click", () => scanEls.autoBtn.click());
	scanEls.fsManual.addEventListener("click", () => scanEls.manualBtn.click());
	scanEls.fsEdit.addEventListener("click", () => scanEls.editBtn.click());
	scanEls.fsRecognize.addEventListener("click", () =>
		scanEls.recognizeBtn.click(),
	);
	scanEls.fsPick.addEventListener("click", () => scanEls.pickBtn.click());
	scanEls.fsUpload.addEventListener("click", () => scanEls.file.click());
	// 开始识别：对已定位的棋盘运行识别核心（特征 → 候选 → packing → 命名）；
	// 已有结果（含手动录入行）时先确认，整表重建会丢弃用户对名称 / 品质 / 数量的修改与补录行
	scanEls.recognizeBtn.addEventListener("click", () => {
		if (!scanner.result) return;
		if (
			scanner.items.length &&
			!confirm("重新识别将清空当前识别结果及手动录入行，是否继续？")
		)
			return;
		scanRecognize();
	});
	// 新增一行识别结果（手动录入，重新识别 / 换图时清除）
	scanEls.addBtn.addEventListener("click", () => {
		scanner.items.push({
			thumb: null,
			name: "",
			type: "",
			quality: 3,
			count: 1,
			confidence: null,
			manual: true,
		});
		scanRenderItems();
	});
	// 确认导入：先清空当前已选列表（与「清空」按钮同一行为），再将有效行导入
	// （复用 addSelectedBlock 的同名同品质合并逻辑）；有未识别完整的行（无效 / 空名称）
	// 时先弹确认框，取消可返回修改，确定才丢弃这些行并导入其余行
	scanEls.importBtn.addEventListener("click", () => {
		const valid = [];
		let skipped = 0;
		scanner.items.forEach((item) => {
			const detail = SCAN_BLOCK_DETAILS.get(item.name);
			if (!detail || item.count < 1) {
				skipped++;
				return;
			}
			valid.push({ item, detail });
		});
		if (!valid.length) {
			scanStatus(
				skipped
					? `已丢弃 ${skipped} 行未识别完整的数据，没有可导入的数据`
					: "没有可导入的数据",
				"err",
			);
			return;
		}
		// 有未填写完整的行时先确认：取消可返回修改，确定才丢弃并导入其余行
		if (
			skipped &&
			!confirm(
				`有 ${skipped} 行法宝信息未填写完整（无效 / 空名称），导入时将被丢弃。\n` +
					`「确定」导入其余 ${valid.length} 行，「取消」返回修改。`,
			)
		) {
			scanStatus("已取消导入，可修正未填写完整的行后重新导入", "err");
			return;
		}
		clearSelectedBlocks();
		let imported = 0;
		valid.forEach(({ item, detail }) => {
			// 品质 clamp 兜底：普通法宝 values 只有 4 档，红色法宝固定五阶
			const quality = detail.fixed
				? 4
				: Math.min(item.quality, detail.values.length - 1);
			addSelectedBlock({
				name: item.name,
				type: detail.type,
				shape: detail.shape,
				bonus: detail.bonus,
				values: detail.values,
				fixed: detail.fixed,
				quality,
				nums: item.count,
			});
			imported += item.count;
		});
		scanner.items = [];
		scanRenderItems();
		scanStatus(`已导入 ${imported} 件到已选列表`, "ok");
		scanCloseModal();
	});

	// 画布坐标换算：返回相对画布的显示像素坐标及 图像px/显示px 比例
	const viewPos = (e) => {
		const b = scanEls.canvas.getBoundingClientRect();
		return {
			x: e.clientX - b.left,
			y: e.clientY - b.top,
			k: scanner.img.width / b.width,
		};
	};
	const pickPos = (e) => {
		const p = viewPos(e);
		return { x: p.x * p.k, y: p.y * p.k };
	};
	// 边界调整：命中检测（显示像素坐标），返回拖拽区域
	const SCAN_HIT_T = 12;
	const SCAN_CURSORS = {
		nw: "nwse-resize",
		se: "nwse-resize",
		ne: "nesw-resize",
		sw: "nesw-resize",
		n: "ns-resize",
		s: "ns-resize",
		e: "ew-resize",
		w: "ew-resize",
		move: "move",
	};
	const scanHitZone = (x, y) => {
		const r = scanner.rect;
		if (!r) return null;
		const b = scanEls.canvas.getBoundingClientRect();
		const k = scanner.img.width / b.width;
		const L = r.L / k;
		const T = r.T / k;
		const R = r.R / k;
		const B = r.B / k;
		const t = SCAN_HIT_T;
		const onL = Math.abs(x - L) <= t;
		const onR = Math.abs(x - R) <= t;
		const onT = Math.abs(y - T) <= t;
		const onB = Math.abs(y - B) <= t;
		const inX = x >= L - t && x <= R + t;
		const inY = y >= T - t && y <= B + t;
		if (onL && onT) return "nw";
		if (onR && onT) return "ne";
		if (onL && onB) return "sw";
		if (onR && onB) return "se";
		if (onL && inY) return "w";
		if (onR && inY) return "e";
		if (onT && inX) return "n";
		if (onB && inX) return "s";
		if (x > L + t && x < R - t && y > T + t && y < B - t) return "move";
		return null;
	};

	scanEls.canvas.addEventListener("pointerdown", (e) => {
		// 触摸点按棋子：切换 tooltip 显示（再点同一棋子或空白处取消）；各编辑模式下不启用
		if (
			e.pointerType === "touch" &&
			!scanner.cellPick &&
			!scanner.picking &&
			!scanner.editing &&
			scanner.img &&
			scanner.rect
		) {
			const p = pickPos(e);
			const { cols, rows } = scanGridDims();
			const cw = (scanner.rect.R - scanner.rect.L) / cols;
			const ch = (scanner.rect.B - scanner.rect.T) / rows;
			const c = Math.floor((p.x - scanner.rect.L) / cw);
			const r = Math.floor((p.y - scanner.rect.T) / ch);
			const hit =
				r < 0 || c < 0 || r >= rows || c >= cols
					? null
					: scanCellPieceHit(r, c);
			if (!hit || scanner.tipPiece === hit.piece) scanHideTip();
			else scanShowTip(hit.idx, hit.piece, e.clientX, e.clientY);
			return;
		}
		// 选格补录：点击切换格子选中态（仅棋盘区域内、未被识别覆盖的格子）
		if (scanner.cellPick) {
			if (!scanner.rect) return;
			const p = pickPos(e);
			const { cols, rows } = scanGridDims();
			const cw = (scanner.rect.R - scanner.rect.L) / cols;
			const ch = (scanner.rect.B - scanner.rect.T) / rows;
			const c = Math.floor((p.x - scanner.rect.L) / cw);
			const r = Math.floor((p.y - scanner.rect.T) / ch);
			if (r < 0 || c < 0 || r >= rows || c >= cols) return;
			scanPickToggle(r, c);
			return;
		}
		if (scanner.picking) {
			scanner.pickStart = pickPos(e);
			scanEls.canvas.setPointerCapture(e.pointerId);
			return;
		}
		// 调整边界模式：命中边缘 / 角点缩放，中间整体移动
		if (!scanner.editing || !scanner.rect) return;
		const p = viewPos(e);
		const zone = scanHitZone(p.x, p.y);
		if (!zone) return;
		scanner.drag = {
			zone,
			x0: p.x,
			y0: p.y,
			k: p.k,
			rect0: { ...scanner.rect },
		};
		scanEls.canvas.setPointerCapture(e.pointerId);
	});
	scanEls.canvas.addEventListener(
		"pointermove",
		rafThrottle((e) => {
			if (scanner.picking && scanner.pickStart) {
				const p = pickPos(e);
				scanner.rect = {
					L: Math.min(scanner.pickStart.x, p.x),
					T: Math.min(scanner.pickStart.y, p.y),
					R: Math.max(scanner.pickStart.x, p.x),
					B: Math.max(scanner.pickStart.y, p.y),
				};
				scanRedraw();
				return;
			}
			if (!scanner.editing || !scanner.rect) return;
			const p = viewPos(e);
			if (!scanner.drag) {
				const zone = scanHitZone(p.x, p.y);
				scanEls.canvas.style.cursor = zone ? SCAN_CURSORS[zone] : "default";
				return;
			}
			const d = scanner.drag;
			const dx = (p.x - d.x0) * d.k;
			const dy = (p.y - d.y0) * d.k;
			const r0 = d.rect0;
			const { width: iw, height: ih } = scanner.img;
			const MIN = 20; // 最小棋盘边长（原图像素）
			let { L, T, R, B } = r0;
			if (d.zone === "move") {
				const rw = r0.R - r0.L;
				const rh = r0.B - r0.T;
				L = Math.min(Math.max(r0.L + dx, 0), iw - rw);
				T = Math.min(Math.max(r0.T + dy, 0), ih - rh);
				R = L + rw;
				B = T + rh;
			} else {
				if (d.zone.includes("w")) L = Math.min(Math.max(r0.L + dx, 0), R - MIN);
				if (d.zone.includes("e"))
					R = Math.max(Math.min(r0.R + dx, iw), L + MIN);
				if (d.zone.includes("n")) T = Math.min(Math.max(r0.T + dy, 0), B - MIN);
				if (d.zone.includes("s"))
					B = Math.max(Math.min(r0.B + dy, ih), T + MIN);
			}
			scanner.rect = { L, T, R, B };
			scanRedraw();
		}),
	);
	scanEls.canvas.addEventListener("pointerup", () => {
		if (scanner.picking) {
			scanner.picking = false;
			scanner.pickStart = null;
			scanEls.canvas.classList.remove("picking");
			if (scanner.rect && scanner.rect.R - scanner.rect.L > 20) {
				scanSlice();
			} else {
				scanner.rect = null;
				scanRedraw();
				scanEnterPicking("框选区域过小，请重新拖出棋盘区域");
			}
			return;
		}
		if (scanner.drag) {
			scanner.drag = null;
			scanSlice();
		}
	});

	// 预览图法宝 tooltip：mouse hover 实时跟随；框选 / 边界调整 / 选格补录模式下不启用
	scanEls.canvas.addEventListener(
		"pointermove",
		rafThrottle((e) => {
			if (e.pointerType !== "mouse") return;
			if (scanner.picking || scanner.editing || scanner.cellPick) {
				scanHideTip();
				return;
			}
			if (!scanner.img || !scanner.rect) return;
			const p = pickPos(e);
			const { cols, rows } = scanGridDims();
			const cw = (scanner.rect.R - scanner.rect.L) / cols;
			const ch = (scanner.rect.B - scanner.rect.T) / rows;
			const c = Math.floor((p.x - scanner.rect.L) / cw);
			const r = Math.floor((p.y - scanner.rect.T) / ch);
			const hit =
				r < 0 || c < 0 || r >= rows || c >= cols
					? null
					: scanCellPieceHit(r, c);
			if (!hit) scanHideTip();
			else scanShowTip(hit.idx, hit.piece, e.clientX, e.clientY);
		}),
	);
	// 触摸松手后浏览器也会补发 pointerleave，只有鼠标真正离开画布才隐藏 tooltip
	scanEls.canvas.addEventListener("pointerleave", (e) => {
		if (e.pointerType === "mouse") scanHideTip();
	});

	// 棋盘行列配置变化时重绘网格叠加层并重新切分；
	// 已有自动识别行时先确认，取消则恢复输入框原行列值，不触发重切格
	[els.boardCols, els.boardRows].forEach((ipt) =>
		ipt.addEventListener("change", () => {
			if (scanEls.modal.hidden || !scanner.img) return;
			const dims = scanGridDims();
			const prev = scanModalDims || dims;
			if (
				scanner.rect &&
				(dims.cols !== prev.cols || dims.rows !== prev.rows) &&
				scanner.items.some((it) => !it.manual) &&
				!confirm("行列变化将重新切格并覆盖当前自动识别结果及修改，是否继续？")
			) {
				els.boardCols.value = prev.cols;
				els.boardRows.value = prev.rows;
				scanRedraw();
				return;
			}
			scanModalDims = dims;
			scanRedraw();
			if (scanner.rect) scanSlice();
		}),
	);
	// 窗口尺寸变化时收起名称下拉，避免 fixed 定位与输入框错位（布局本身由纯 CSS 自适应）
	window.addEventListener(
		"resize",
		rafThrottle(() => {
			document
				.querySelectorAll(".scan-name-list")
				.forEach((l) => (l.hidden = true));
		}),
	);
	// 表格滚动时收起所有名称下拉，避免 fixed 定位与输入框错位
	scanEls.resultBody.addEventListener(
		"scroll",
		rafThrottle(() => {
			document
				.querySelectorAll(".scan-name-list")
				.forEach((l) => (l.hidden = true));
		}),
	);
	/*
	 * 移动端修复：名称下拉开着时是 fixed 浮层，会盖住下方的类型 / 品质等控件；
	 * 若等输入框 blur 才收起，这次点按先被浮层吞掉，select 要点第二次才能展开。
	 * 在 pointerdown 捕获阶段（click 派发与命中测试之前）就收起浮层，让这次点按直达目标控件
	 */
	document.addEventListener(
		"pointerdown",
		(e) => {
			document
				.querySelectorAll(".scan-name-list:not([hidden])")
				.forEach((l) => {
					// 点在下拉自身组合框内（输入框 / 选项）时保持打开
					if (!l.parentElement.contains(e.target)) l.hidden = true;
				});
		},
		true,
	);
}
