import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import type { AppSettings, AppSettingsPatch } from '../../shared/app-settings';
import { MIB } from '../../shared/performance-settings';
import type { PerformanceResourceInfo } from '../../shared/performance-budgets';
import { setAppSettings, useAppSettingsStore } from './appSettingsStore';
import { cacheBudget } from '../render/cacheBudget';
import { ResourceControls } from './ResourceControls';
import { HardwareSection } from './HardwareSection';
import type { PreviewDecodeDevice } from '../render/decoder/session';

type Save = (patch: AppSettingsPatch) => Promise<AppSettings | null>;
const noDecodeDevices = (): PreviewDecodeDevice[] => [];

export function PerformanceSection({ onError, readDecodeDevices = noDecodeDevices }: {
  onError: (message: string) => void; readDecodeDevices?: (() => PreviewDecodeDevice[]) | undefined;
}) {
  const { t } = useTranslation();
  const appSettings = useAppSettingsStore(s => s.settings);
  const loaded = useAppSettingsStore(s => s.loaded);
  const profile = appSettings.performance_test_profile;
  const compatible = appSettings.performance_test_compatible;
  const [resources, setResources] = useState<PerformanceResourceInfo | null>(null);
  const [decodeDevices, setDecodeDevices] = useState(readDecodeDevices);
  const [cacheUsage, setCacheUsage] = useState(() => cacheBudget.snapshot());
  const [resourceFailed, setResourceFailed] = useState(false);
  const [pending, setPending] = useState(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    let alive = true;
    const refresh = async () => {
      if (alive) setCacheUsage(cacheBudget.snapshot());
      if (alive) setDecodeDevices(readDecodeDevices());
      try {
        const info = await window.api.performanceResources.info();
        if (alive) { setResources(info); setResourceFailed(false); }
      } catch { if (alive) setResourceFailed(true); }
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [readDecodeDevices]);
  // Queue writes without disabling or blurring an input while typing. Main
  // merges each partial intent against disk, including other windows' edits.
  const commit: Save = patch => {
    setPending(n => n + 1); onError('');
    const task = queue.current.then(() => setAppSettings(patch));
    queue.current = task.catch(() => {});
    return task.then(after => { onError(''); return after; }, error => { onError(String(error)); return null; })
      .finally(() => setPending(n => n - 1));
  };
  const gpu = resources?.gpu_buffers;
  const refreshHardware = async () => {
    try {
      const info = await window.api.performanceResources.info(true);
      setResources(info); setResourceFailed(false);
    } catch (error) { setResourceFailed(true); throw error; }
  };
  return <>
    <HardwareSection resources={resources} decodeDevices={decodeDevices} stale={resourceFailed} refresh={refreshHardware} />
    <section className="settings-section">
      <h3>{t('performance.budgets_heading')}</h3>
      <ResourceControls settings={appSettings} disabled={!loaded} save={commit} />
      <div className="settings-performance-actions">
        <Button variant="secondary" disabled={!loaded || pending > 0}
          onClick={() => void commit({ resource_policy: null, performance_action: 'restore_defaults' })}>{t('performance.restore_defaults')}</Button>
      </div>
    </section>
    <section className="settings-section">
      <h3>{t('performance.details_heading')}</h3>
      <div>
        <p className="settings-toggle-hint" data-testid="performance-cache-usage">{t('performance.cache_usage', {
          used: (cacheUsage.total / MIB).toFixed(1), limit: (cacheUsage.limit / MIB).toFixed(1),
        })}</p>
        {resourceFailed ? <p className="settings-toggle-hint" role="status">{t('performance.resources_unavailable')}</p>
          : null}
        {!resourceFailed && gpu && resources?.gpu_buffer_transport !== 'copy-back' && <p className="settings-toggle-hint" data-testid="performance-gpu-usage">{t('performance.budget_gpu_usage', {
          used: (gpu.used_bytes / MIB).toFixed(1), limit: (gpu.limit_bytes / MIB).toFixed(0),
        })}</p>}
        <p className="settings-toggle-hint">{t('performance.activation')}</p>
      </div>
    </section>
    {profile && <section className="settings-section">
      <h3>{t('performance.test_heading')}</h3>
      <div>
          <p className="settings-toggle-hint" data-testid="performance-test-record">{t(profile.calibration.conservative
            ? 'performance.test_record_conservative' : 'performance.test_record', {
            date: new Date(profile.saved_at).toLocaleString(), version: profile.app_version || '—',
            count: profile.calibration.maximum.preview_gpu_sessions,
          })}</p>
          <p className="settings-toggle-hint">{t('performance.test_record_budgets', {
            cache: profile.budgets.cache_mib, gpu: profile.budgets.gpu_buffer_mib,
          })}</p>
          {!compatible && <p className="settings-toggle-hint">{t('performance.test_stale')}</p>}
          <div className="settings-performance-actions">
            <Button variant="secondary" disabled={!loaded || pending > 0 || !compatible}
              onClick={() => void commit({ performance_action: 'restore_tested' })}>{t('performance.restore_tested')}</Button>
            <Button variant="ghost" disabled={!loaded || pending > 0}
              onClick={() => void commit({ performance_action: 'clear_test' })}>{t('performance.clear_test')}</Button>
          </div>
      </div>
    </section>}
  </>;
}
