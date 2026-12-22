/** 主页面入口：各模块由 index.html 按依赖顺序加载，这里只做初始化编排。 */
function init() {
	// 静态数量输入框统一换自定义步进器（动态创建的由各处自行包装）
	document.querySelectorAll(".num-input").forEach(numStepper);
	typeSelectInit();
	[
		[els.blockTableEl, els.blockAttrsToggle, "show-attrs"],
		[els.blockTableEl, els.blockBonusToggle, "show-bonus"],
		[els.blockTableEl, els.blockQuantityToggle, "show-quantity"],
		[els.selectedTableEl, els.selectedAttrsToggle, "show-attrs"],
		[els.selectedTableEl, els.selectedBonusToggle, "show-bonus"],
		[els.selectedTableEl, els.selectedQuantityToggle, "show-quantity"],
	].forEach(([table, toggle, cls]) => {
		// 初始状态同步：勾选（如默认开启的"添加数量"）则显示对应列
		table.classList.toggle(cls, toggle.checked);
		toggle.addEventListener("change", () => {
			table.classList.toggle(cls, toggle.checked);
		});
	});
	renderSelectedBlocks();
	presetInit();
	boardInit();
	calcInit();
	cellTipInit();
	scanInit();

	els.clearBtn.addEventListener("click", clearSelectedBlocks);
}


init();
