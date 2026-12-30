const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// 直接加载 zoom.ts 编译结果，避免引入额外测试依赖。
async function loadZoom() {
  const { build } = await import('vite');
  const entry = path.resolve(__dirname, '../../src/image-preview/zoom.ts');
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      lib: { entry, name: 'Zoom', formats: ['cjs'] },
    },
  });
  const code = (Array.isArray(result) ? result[0] : result).output.find(item => item.type === 'chunk').code;
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports });
  return mod.exports;
}

test('image preview zoom handles pinch, wheel, pan threshold and pan bounds', async () => {
  const { clampZoom, zoomFromWheelDelta, zoomFromMagnification, shouldPanOnWheel, clampPanOffset } = await loadZoom();
  assert.equal(clampZoom(NaN), 1);
  assert.equal(clampZoom(0.05), 0.25);
  assert.equal(clampZoom(9), 5);
  // macOS 原生 magnification 增量缩放
  assert.ok(zoomFromMagnification(1, 0.1) > 1.09 && zoomFromMagnification(1, 0.1) < 1.11);
  assert.ok(zoomFromMagnification(2, -0.1) < 1.81 && zoomFromMagnification(2, -0.1) > 1.79);
  assert.equal(zoomFromMagnification(1.5, NaN), 1.5);
  assert.equal(zoomFromMagnification(1, 10), 1.5);
  // 负 deltaY 放大、正 deltaY 缩小
  assert.ok(zoomFromWheelDelta(1, -20, true) > 1);
  assert.ok(zoomFromWheelDelta(1, 20, true) < 1);
  assert.ok(zoomFromWheelDelta(1, -20, true) > zoomFromWheelDelta(1, -20, false));
  // 未放大或按住修饰键时始终缩放；放大后双指滑动优先平移
  assert.equal(shouldPanOnWheel(1, false, false, 12, 5), false);
  assert.equal(shouldPanOnWheel(2, true, false, 0, -5), false);
  assert.equal(shouldPanOnWheel(2, false, true, 0, -5), false);
  assert.equal(shouldPanOnWheel(2, false, false, 12, 2), true);
  assert.equal(shouldPanOnWheel(2, false, false, 0, 12), true);
  assert.equal(shouldPanOnWheel(2, false, false, 0, 120), false);
  // 未放大时重置偏移；放大时限制在舞台合理范围内
  const reset = clampPanOffset({ x: 50, y: -40 }, 1, 1000, 700);
  assert.equal(reset.x, 0);
  assert.equal(reset.y, 0);
  const clamped = clampPanOffset({ x: 5000, y: -5000 }, 2, 1000, 700);
  assert.equal(clamped.x, 750);
  assert.equal(clamped.y, -525);
});
