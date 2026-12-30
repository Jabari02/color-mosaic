# 色序拼图

**抖音热门风格 · 色彩渐变照片拼图**

把手机里的一组照片排成一张从冷到暖的渐变拼图。选好照片就能看到效果，横图竖图都保留完整画面。

**[立即在线体验 → 色序拼图](https://jabari02.github.io/color-mosaic/)** · 无需下载，无需注册。

![色序拼图桌面预览，从冷色到暖色的 71 张合成图排版](https://jabari02.github.io/color-mosaic/preview-desktop.png)

截图使用合成样图。[查看手机预览](https://jabari02.github.io/color-mosaic/preview-mobile.png)

## 怎么用

1. 多选或拖入照片，自动排出由冷到暖的版面。内容完全相同的重复文件只加入一次。
2. 点选缩略图即可调整顺序、互换位置或指定主图，也可以调整间距与柔边。
3. 选择 JPG 或 PNG，下载拼图。

照片和拼图都在当前浏览器里处理，无需注册，也无需上传。刷新或关闭页面后，需要重新选择照片。浏览器支持的格式有所不同，推荐 JPEG、PNG 和 WebP。

## v1.0.0

首个公开版本支持本地批量导入、保留原图比例的自动分行、手动调整顺序与主图，以及桌面和手机布局。导出长边默认 4,096 像素，可选 8,192 像素高画质。常规导出上限为 2,600 万像素，高画质上限为 6,400 万像素。设备无法完成导出时，当前照片和排版会保留，可以降低分辨率重试。

离线使用时，解压发布包并打开 `index.html`。页面无需安装依赖。

## 发布方式

- **GitHub Pages** 提供在线体验。把站点文件和 `.nojekyll` 放在发布分支的根目录，在 **Settings → Pages** 选择 **Deploy from a branch**，指定发布分支和 **/ (root)**，然后将生成的网址填入上方体验入口。
- **GitHub Release** 提供版本说明和离线 ZIP 下载。在 [v1.0.0 Release](https://github.com/Jabari02/color-mosaic/releases/tag/v1.0.0) 下载 `ColorMosaicWeb-v1.0.0.zip`。
