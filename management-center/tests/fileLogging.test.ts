import { describe, expect, spyOn, test } from 'bun:test';
import { parse as parseYaml } from 'yaml';
import { apiClient } from '../src/services/api/client';
import { configApi } from '../src/services/api/config';
import { runVisualConfig } from './helpers/visualConfig';

describe('file logging configuration', () => {
  test('enables only file logging without sending the entire config or enabling request logs', async () => {
    const put = spyOn(apiClient, 'put').mockResolvedValue({ status: 'ok' });
    try {
      await configApi.updateLoggingToFile(true);
      expect(put).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledWith('/logging-to-file', { value: true });
    } finally {
      put.mockRestore();
    }
  });

  test('uses the v8 values even when false or zero and edits only the intended settings', () => {
    const yaml = `config-version: 8
logging-to-file: true
logs-max-total-size-mb: 500
observability:
  logs:
    logging-to-file: false
    logs-max-total-size-mb: 0
    error-logs-max-files: 3
    request-log: false
  usage:
    usage-statistics-enabled: true
`;
    const { visualValues } = runVisualConfig(yaml);
    expect(visualValues.loggingToFile).toBe(false);
    expect(visualValues.logsMaxTotalSizeMb).toBe('0');
    expect(visualValues.errorLogsMaxFiles).toBe('3');
    const config = runVisualConfig(yaml, [{ loggingToFile: true, logsMaxTotalSizeMb: '80' }]);
    const saved = parseYaml(config.applyVisualChangesToYaml(yaml));
    expect(saved.observability).toEqual({
      logs: {
        'logging-to-file': true,
        'logs-max-total-size-mb': 80,
        'error-logs-max-files': 3,
        'request-log': false,
      },
      usage: { 'usage-statistics-enabled': true },
    });
    expect(saved).not.toHaveProperty('logging-to-file');
    expect(saved).not.toHaveProperty('logs-max-total-size-mb');
  });

  test('reads and disables an existing nested setting without creating a flat key', () => {
    const yaml = 'observability:\n  logs:\n    logging-to-file: true\n';
    expect(runVisualConfig(yaml).visualValues.loggingToFile).toBe(true);
    const config = runVisualConfig(yaml, [{ loggingToFile: false }]);
    expect(parseYaml(config.applyVisualChangesToYaml(yaml))).toEqual({
      observability: { logs: { 'logging-to-file': false } },
    });
  });

  test('keeps comments and unrelated settings when migrating a flat log switch', () => {
    const yaml = 'config-version: 8\nlogging-to-file: false # operator note\nrequest-log: false\n';
    const config = runVisualConfig(yaml, [{ loggingToFile: true }]);
    const saved = config.applyVisualChangesToYaml(yaml);
    expect(saved).toContain('logging-to-file: true # operator note');
    expect(parseYaml(saved)).toEqual({
      'config-version': 8,
      'request-log': false,
      observability: { logs: { 'logging-to-file': true } },
    });
  });

  test('follows the latest document layout, including when the logs block is missing', () => {
    const legacy = 'logging-to-file: false\n';
    const config = runVisualConfig(legacy, [{ loggingToFile: true }]);
    expect(parseYaml(config.applyVisualChangesToYaml(legacy))).toEqual({ 'logging-to-file': true });
    expect(parseYaml(config.applyVisualChangesToYaml('config-version: 8\n'))).toEqual({
      'config-version': 8,
      observability: { logs: { 'logging-to-file': true } },
    });
  });
});
