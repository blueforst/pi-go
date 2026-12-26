import { rm } from 'node:fs/promises';

type Cleanup = () => void | Promise<void>;

/** Drain workers before removing their temporary workspaces. Windows can
 * keep a directory busy briefly even after the child's close event. */
export class TestCleanup {
  private readonly tasks: Cleanup[] = [];

  push(...tasks: Cleanup[]) {
    this.tasks.push(...tasks);
  }

  removeDirectories(...directories: string[]) {
    for (const dir of directories) {
      this.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    }
  }

  async run() {
    const failures: unknown[] = [];
    while (this.tasks.length) {
      try {
        await this.tasks.pop()!();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Host test cleanup failed');
  }
}
