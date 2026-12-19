// 模板分页的页面尺寸。阅读宽高（CSS 像素）决定换行和分页，倍率只决定输出像素：倍率 = 输出宽 ÷ 阅读宽。
// 只提供竖版：从上往下阅读的回复放入横版页面时卡片几乎都要拆开；需要横版时请导出长图。
// 手机按 450 宽排版，360 宽时并排的小卡片会挤成一两个字一行。
// [名称, 比例, 阅读宽, 阅读高, 两档倍率]
export const ratios = [
    ['手机', '9:16', 450, 800, [2.4, 3.2]],
    ['长屏手机', '9:20', 450, 1000, [2.4, 3.2]],
    ['平板', '3:4', 768, 1024, [1, 2]],
];

// [名称, 输出宽, 输出高, 比例, 阅读宽]
export const formats = ratios.flatMap(([name, ratio, width, height, scales]) =>
    scales.map((scale) => [name, Math.round(width * scale), Math.round(height * scale), ratio, width]));

export function pageScale(format) {
    return format[1] / format[4];
}
