import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export class MetricsStore {
  constructor({ homeDir, metricsDir = '', maxHistory = 200 } = {}) {
    const root = metricsDir
      ? resolve(metricsDir)
      : join(homeDir ?? process.cwd(), 'think-brake');
    this.directory = root;
    this.filePath = join(root, 'metrics.json');
    this.maxHistory = maxHistory;
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return parsed;
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      return null;
    }
  }

  save(data) {
    mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      renameSync(temporary, this.filePath);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch (_) { /* best-effort temp cleanup */ }
      throw error;
    }
    return this.filePath;
  }
}
