import { expect, test, type Page } from '@playwright/test';
import { launchApp, invokeCmd } from './helpers/driver';
import type { AppSettings } from '../../src/shared/app-settings';
import { PLAYBACK_CALIBRATION, playbackCalibrationRecommendation } from '../../src/shared/playback-calibration';
import { DEFAULT_RESOURCE_POLICY } from '../../src/shared/resource-policy';

async function openPerformance(page: Page) {
  await page.locator('.startup-settings-toggle').click();
  await page.getByRole('tab', { name: '性能', exact: true }).click();
  const pane = page.locator('#settings-panel-performance');
  await expect(pane.getByLabel('内存使用目标', { exact: true })).toBeEnabled();
  await expect(pane.getByRole('heading', { name: '资源使用详情', exact: true })).toBeVisible();
  await expect(pane.getByTestId('performance-cache-usage')).toBeVisible();
  await expect(pane.getByRole('heading').first()).toHaveText('此计算机');
  return pane;
}

test('resource preferences are understandable, persistent and independent of decode quality', async ({}, testInfo) => {
  const { app, page } = await launchApp({ locale: 'zh-CN' });
  try {
    const pane = await openPerformance(page);
    const read = () => invokeCmd<AppSettings>(page, 'app_settings_get');
    const memory = pane.getByLabel('内存使用目标', { exact: true });
    await expect(pane.locator('.settings-performance-value .app-number-input:visible')).toHaveCount(2);
    await expect(pane.getByRole('combobox')).toHaveCount(1);
    await expect(pane.getByLabel('并行解码数', { exact: true })).toHaveCount(0);
    const before = (await read()).decode_engine;
    const previewDuringExport = pane.getByRole('checkbox', { name: /导出时预览/ });
    await expect(previewDuringExport).not.toBeChecked();
    await memory.fill('4');
    await expect.poll(async () => (await read()).resource_policy?.memory_mib).toBe(4096);
    await expect(memory).toBeFocused();
    await pane.getByRole('combobox', { name: '处理强度', exact: true }).click();
    await expect(page.getByRole('option')).toHaveText(['低占用', '均衡', '高性能']);
    const triggerBounds = await pane.getByRole('combobox', { name: '处理强度', exact: true }).boundingBox();
    const popupBounds = await page.getByRole('listbox').boundingBox();
    expect(triggerBounds).not.toBeNull();
    expect(popupBounds).not.toBeNull();
    expect(Math.abs(popupBounds!.width - triggerBounds!.width)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('processing-options.png'), animations: 'disabled' });
    await page.getByRole('option', { name: '低占用', exact: true }).click();
    await pane.getByLabel('临时缓存空间', { exact: true }).fill('3');
    // Each box shows the saved value, which lands after the click.
    for (const box of [pane.getByRole('checkbox', { name: /播放时继续后台处理/ }), previewDuringExport]) {
      await box.click();
      await expect(box).toBeChecked();
    }
    await expect.poll(async () => (await read()).resource_policy).toEqual({
      version: 2, memory_mib: 4096, processing: 'low', disk_cache_mib: 3072, background_playback: true, preview_during_export: true,
    });
    await page.screenshot({ path: testInfo.outputPath('resource-settings.png'), animations: 'disabled' });
    expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.reload(); await openPerformance(page);
    await expect(memory).toHaveValue('4');
    await expect(previewDuringExport).toBeChecked();
    await expect(pane.getByRole('combobox', { name: '处理强度', exact: true })).toHaveText('低占用');
    expect((await read()).decode_engine).toBe(before);
    await pane.getByRole('button', { name: '恢复默认值', exact: true }).click();
    await expect.poll(async () => (await read()).resource_policy).toEqual(DEFAULT_RESOURCE_POLICY);
    await expect(previewDuringExport).not.toBeChecked();
    const status = await page.evaluate(() => window.api.resources.status());
    expect(['normal', 'constrained']).toContain(status.pressure);
    await expect.poll(async () => (await page.evaluate(() => window.api.resources.status())).memory_scope).toBe('process-tree');
    expect((await page.evaluate(() => window.api.resources.status())).memory_mib).toBeGreaterThan(0);
  } finally { await app.close(); }
});

test('native resource admission is shared, rejects excess and releases on renderer reload', async () => {
  const { app, page } = await launchApp({ locale: 'zh-CN' });
  try {
    const settings = await invokeCmd<AppSettings>(page, 'app_settings_get');
    const work = settings.resource_allocation!.work_mib;
    const baseline = await page.evaluate(async () => (await window.api.resources.status()).reserved_mib);
    const rejected = await page.evaluate(async memoryMiB => {
      try { await window.api.resources.acquire({ id: 'too-large', memoryMiB, threads: 0 }); return false; }
      catch { return true; }
    }, work + 1);
    expect(rejected).toBe(true);
    await page.evaluate(() => window.api.resources.acquire({ id: 'reload-owned', memoryMiB: 64, threads: 0 }));
    await expect.poll(async () => (await page.evaluate(() => window.api.resources.status())).reserved_mib).toBe(baseline + 64);
    await page.reload();
    await expect.poll(async () => (await page.evaluate(() => window.api.resources.status())).reserved_mib).toBe(baseline);
  } finally { await app.close(); }
});

test('saving a test is separate from applying, restoring defaults retains it, and clearing is explicit', async ({}, testInfo) => {
  const { app, page } = await launchApp({ locale: 'zh-CN' });
  try {
    const read = () => invokeCmd<AppSettings>(page, 'app_settings_get');
    const before = (await read()).performance;
    const profile = playbackCalibrationRecommendation(PLAYBACK_CALIBRATION.counts.map(count => ({
      count, status: count <= 5 ? 'pass' : 'slow', reasons: [],
    })))!;
    await invokeCmd(page, 'app_settings_set', { patch: { performance_test_recommendation: profile } });
    expect((await read()).performance).toEqual(before);
    const pane = await openPerformance(page);
    await expect(pane.getByTestId('performance-test-record')).toContainText('通过 5 路');
    await pane.getByRole('button', { name: '应用测试配置', exact: true }).click();
    await expect.poll(async () => (await read()).performance_policy?.decode).toBe('tested');
    // Five sessions passed, each at the protocol's frame size.
    expect((await read()).performance?.preview_gpu_sessions).toBe(5);
    expect((await read()).performance?.preview_gpu_pixel_area).toBe(5 * PLAYBACK_CALIBRATION.width * PLAYBACK_CALIBRATION.height);
    const record = (await read()).performance_test_profile;
    await pane.getByRole('button', { name: '恢复默认值', exact: true }).click();
    await expect.poll(async () => (await read()).performance_policy?.decode).toBe('baseline');
    expect((await read()).performance_test_profile).toEqual(record);
    await page.reload();
    await openPerformance(page);
    await expect(pane.getByTestId('performance-test-record')).toContainText('通过 5 路');
    await pane.getByRole('button', { name: '清除测试记录', exact: true }).click();
    await expect.poll(async () => (await read()).performance_test_profile).toBeNull();
    await expect(pane.getByRole('button', { name: '应用测试配置', exact: true })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('performance-test.png'), animations: 'disabled' });
  } finally { await app.close(); }
});

test('legacy cache values do not become an application memory limit', async () => {
  const { app, page } = await launchApp({ locale: 'zh-CN' });
  try {
    const read = () => invokeCmd<AppSettings>(page, 'app_settings_get');
    await invokeCmd(page, 'app_settings_set', { patch: { performance: { frame_ring_mib: 700, preview_gpu_pool_slots: 6 } } });
    const before = (await read()).performance;
    const pane = await openPerformance(page);
    expect((await read()).performance).toEqual(before);
    await pane.getByLabel('内存使用目标', { exact: true }).fill('4');
    await expect.poll(async () => (await read()).resource_policy?.memory_mib).toBe(4096);
    expect((await read()).performance).toEqual(before);
  } finally { await app.close(); }
});

